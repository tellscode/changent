import { randomUUID } from 'node:crypto';
import {
  ApplyOperationSchema,
  ApplyResultSchema,
  ApplySnapshotSchema,
  ApplyStatusSchema,
  type ApplyOperation,
  type ApplyResult,
  type ApplySnapshot,
  type ApplyStatus,
  type ApplyTrigger,
  type SnapshotFile,
} from '@changent/shared';
import type { ApplyTriggerEvent } from './apply-events.js';
import type { CompiledManifest } from './compiler.js';
import type { CompilerService } from './compiler-service.js';
import { AppError } from './errors.js';
import { RecoveryRequiredError, type Materializer } from './materializer.js';
import type { ProjectService } from './projects.js';
import type { RevisionService } from './revisions.js';
import type { BlobStore } from './storage/blobs.js';
import type { MetadataDatabase } from './storage/database.js';
import type { TargetResolver } from './targets.js';

export interface ApplyEngineOptions {
  database: MetadataDatabase;
  projects: ProjectService;
  compiler: CompilerService;
  materializer: Materializer;
  revisions: RevisionService;
  blobs: BlobStore;
  resolver: TargetResolver;
}

interface SnapshotRow {
  id: string;
  project_id: string;
  current_seq: number;
  trigger: string;
  source_profile_id: string | null;
  created_at: string;
  resolved_item_versions_json: string;
  files_json: string;
  directories_json: string;
  preimage_ids_json: string;
  config_managed_next: number;
}

interface OperationRow {
  id: string;
  project_id: string;
  kind: string;
  trigger: string | null;
  status: string;
  idempotency_key: string | null;
  snapshot_id: string | null;
  revision_seq: number | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  duration_ms: number;
}

const BLOCKING_CODES = new Set([
  'config_conflict',
  'secret_missing',
  'vault_unavailable',
  'validation_failed',
  'unmanaged_collision',
  'target_unavailable',
  'drift_detected',
  'recovery_required',
]);

function snapshotFromRow(row: SnapshotRow): ApplySnapshot {
  return ApplySnapshotSchema.parse({
    id: row.id,
    projectId: row.project_id,
    currentSeq: row.current_seq,
    trigger: row.trigger,
    sourceProfileId: row.source_profile_id,
    createdAt: row.created_at,
    resolvedItemVersions: JSON.parse(row.resolved_item_versions_json) as unknown,
    files: JSON.parse(row.files_json) as unknown,
    directories: JSON.parse(row.directories_json) as unknown,
    preimageIds: JSON.parse(row.preimage_ids_json) as unknown,
    configManagedNext: Boolean(row.config_managed_next),
  });
}

function operationFromRow(row: OperationRow): ApplyOperation {
  return ApplyOperationSchema.parse({
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    trigger: row.trigger,
    status: row.status,
    idempotencyKey: row.idempotency_key,
    snapshotId: row.snapshot_id,
    revisionSeq: row.revision_seq,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    durationMs: row.duration_ms,
  });
}

function parseCurrentSeq(token: string): number {
  const match = /^rev:(\d+)$/.exec(token);
  return match ? Number(match[1]) : 0;
}

/**
 * Apply orchestration: explicit/profile applies, snapshots, operation log,
 * idempotency, per-project serialization, and coalesced auto-apply queue.
 */
export class ApplyEngine {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly autoPending = new Map<string, boolean>();

  constructor(private readonly options: ApplyEngineOptions) {}

  private get db(): MetadataDatabase['db'] {
    return this.options.database.db;
  }

  handleEvent(event: ApplyTriggerEvent): void {
    try {
      if (event.type === 'item.versioned') {
        for (const affected of this.options.projects.affectedByItemChange(event.itemId)) {
          if (affected.autoApply) this.enqueueAuto(affected.projectId);
        }
      } else if (event.type === 'credential.changed') {
        for (const affected of this.options.projects.affectedByCredentialChange(event.name)) {
          if (affected.autoApply) this.enqueueAuto(affected.projectId);
        }
      } else if (event.type === 'current.changed') {
        const state = this.options.projects.getState(event.projectId);
        if (state.autoApply) this.enqueueAuto(event.projectId);
      } else if (event.type === 'auto_apply_enabled') {
        if (this.hasPendingWork(event.projectId)) this.enqueueAuto(event.projectId);
      }
    } catch {
      // Project-level routing failures must not crash mutation handlers.
    }
  }

  private scheduleProject<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(projectId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    this.chains.set(projectId, next);
    const cleanup = next.then(
      () => {
        if (this.chains.get(projectId) === next) this.chains.delete(projectId);
      },
      () => {
        if (this.chains.get(projectId) === next) this.chains.delete(projectId);
      },
    );
    void cleanup;
    return next;
  }

  private enqueueAuto(projectId: string): void {
    if (this.autoPending.get(projectId)) return;
    this.autoPending.set(projectId, true);
    const task = this.scheduleProject(projectId, async () => {
      while (this.autoPending.get(projectId)) {
        this.autoPending.set(projectId, false);
        let state;
        try {
          state = this.options.projects.getState(projectId);
        } catch {
          continue;
        }
        if (!state.autoApply) continue;
        if (this.options.materializer.recoveryRequired(projectId).required) continue;
        try {
          const started = Date.now();
          await this.executeApplyLocked(projectId, 'auto', {
            started,
            idempotencyKey: `auto-${randomUUID()}`,
            sourceProfileId: null,
          });
        } catch {
          // Auto-apply failures are recorded in the operation log and never affect other projects.
        }
      }
    });
    void task.catch(() => undefined);
  }

  async waitForIdle(): Promise<void> {
    for (let guard = 0; guard < 20; guard += 1) {
      const tasks = [...this.chains.values()];
      if (tasks.length === 0) return;
      await Promise.allSettled(tasks);
      if (this.chains.size === 0) return;
    }
  }

  async waitForProject(projectId: string): Promise<void> {
    for (let guard = 0; guard < 20; guard += 1) {
      const chain = this.chains.get(projectId);
      if (!chain) return;
      await chain.catch(() => undefined);
      if (!this.chains.has(projectId)) return;
    }
  }

  async applyProject(
    projectId: string,
    options: { idempotencyKey?: string; takeoverConfig?: boolean } = {},
  ): Promise<ApplyResult> {
    return this.scheduleProject(projectId, async () => {
      const idempotencyKey = options.idempotencyKey ?? `apply-${randomUUID()}`;
      const existing = this.findOperationByKey(projectId, idempotencyKey);
      if (existing) return this.replayOperation(existing);
      const started = Date.now();
      try {
        // Ensure project exists in the runtime manifest before recording failures.
        this.options.projects.getState(projectId);
        const state = this.options.projects.getState(projectId);
        const manifest = this.options.compiler.compileProject(projectId);
        return await this.performMaterializeAndRecord({
          projectId,
          manifest,
          trigger: 'manual',
          sourceProfileId: null,
          currentSeq: parseCurrentSeq(state.token),
          idempotencyKey,
          started,
          takeoverConfig: options.takeoverConfig ?? false,
          kind: 'apply',
        });
      } catch (error) {
        this.recordFailure({
          projectId,
          kind: 'apply',
          trigger: 'manual',
          idempotencyKey,
          started,
          error,
        });
        throw error;
      }
    });
  }

  async applyProfile(
    projectId: string,
    profileId: string,
    options: { idempotencyKey?: string; confirmReplace?: boolean; takeoverConfig?: boolean } = {},
  ): Promise<ApplyResult> {
    return this.scheduleProject(projectId, async () => {
      const idempotencyKey = options.idempotencyKey ?? `profile-${randomUUID()}`;
      const existing = this.findOperationByKey(projectId, idempotencyKey);
      if (existing) return this.replayOperation(existing);
      const started = Date.now();
      try {
        this.options.projects.getState(projectId);
        const preview = this.options.projects.prepareProfileApply(projectId, profileId);
        if (preview.requiresConfirmation && !options.confirmReplace) {
          throw new AppError('validation_failed', 'Confirmation is required to replace the project Current selection', 409, {
            requiresConfirmation: true,
            preview,
          });
        }
        const refs = [
          ...(preview.desiredEnabled.config ?? []),
          ...(preview.desiredEnabled.context ?? []),
          ...(preview.desiredEnabled.skill ?? []),
          ...(preview.desiredEnabled.agent ?? []),
        ].map((itemId) => ({ itemId, versionId: null }));
        const manifest = this.options.compiler.compileRefs(projectId, refs);
        this.options.materializer.preflightManifest(projectId, manifest, {
          takeoverConfig: options.takeoverConfig,
        });
        // Preflight passed: replace Current with latest refs, then apply regardless of auto-apply setting.
        this.options.projects.replaceCurrentWithProfile(projectId, profileId);
        const updatedState = this.options.projects.getState(projectId);
        return await this.performMaterializeAndRecord({
          projectId,
          manifest,
          trigger: 'profile',
          sourceProfileId: profileId,
          currentSeq: parseCurrentSeq(updatedState.token),
          idempotencyKey,
          started,
          takeoverConfig: options.takeoverConfig ?? false,
          kind: 'apply-profile',
        });
      } catch (error) {
        this.recordFailure({
          projectId,
          kind: 'apply-profile',
          trigger: 'profile',
          idempotencyKey,
          started,
          error,
        });
        throw error;
      }
    });
  }

  private async executeApplyLocked(
    projectId: string,
    trigger: ApplyTrigger,
    context: { started: number; idempotencyKey: string; sourceProfileId: string | null },
  ): Promise<ApplyResult> {
    try {
      if (this.options.materializer.recoveryRequired(projectId).required) {
        throw new RecoveryRequiredError();
      }
      const state = this.options.projects.getState(projectId);
      const manifest = this.options.compiler.compileProject(projectId);
      return await this.performMaterializeAndRecord({
        projectId,
        manifest,
        trigger,
        sourceProfileId: context.sourceProfileId,
        currentSeq: parseCurrentSeq(state.token),
        idempotencyKey: context.idempotencyKey,
        started: context.started,
        takeoverConfig: false,
        kind: 'auto-apply',
      });
    } catch (error) {
      this.recordFailure({
        projectId,
        kind: 'auto-apply',
        trigger,
        idempotencyKey: context.idempotencyKey,
        started: context.started,
        error,
      });
      throw error;
    }
  }

  private async performMaterializeAndRecord(input: {
    projectId: string;
    manifest: CompiledManifest;
    trigger: ApplyTrigger;
    sourceProfileId: string | null;
    currentSeq: number;
    idempotencyKey: string;
    started: number;
    takeoverConfig: boolean;
    kind: string;
  }): Promise<ApplyResult> {
    const result = await this.options.materializer.apply(input.projectId, input.manifest, {
      takeoverConfig: input.takeoverConfig,
      idempotencyKey: input.idempotencyKey,
    });
    const snapshot = this.recordSnapshot({
      projectId: input.projectId,
      manifest: input.manifest,
      trigger: input.trigger,
      sourceProfileId: input.sourceProfileId,
      currentSeq: input.currentSeq,
      preimageIds: result.preimageIds,
    });
    const revision = this.options.revisions.append({
      kind: 'apply.succeeded',
      projectId: input.projectId,
      payload: {
        snapshotId: snapshot.id,
        trigger: input.trigger,
        sourceProfileId: input.sourceProfileId,
        currentSeq: input.currentSeq,
        resolvedItemVersions: snapshot.resolvedItemVersions.map((v) => ({
          category: v.category,
          itemId: v.itemId,
          versionId: v.versionId,
          versionNumber: v.versionNumber,
          slug: v.slug,
        })),
        files: snapshot.files.map((file) => ({
          path: file.path,
          contentHash: file.contentHash,
          mode: file.mode,
          secretBearing: file.secretBearing,
        })),
        preimageIds: snapshot.preimageIds,
      },
    });
    this.options.projects.recordAppliedVersions(
      input.projectId,
      Object.fromEntries(input.manifest.resolvedItemVersions.map((v) => [v.itemId, v.versionId])),
    );
    const operation = this.recordOperation({
      projectId: input.projectId,
      kind: input.kind,
      trigger: input.trigger,
      status: 'succeeded',
      idempotencyKey: input.idempotencyKey,
      snapshotId: snapshot.id,
      revisionSeq: revision.seq,
      errorCode: null,
      errorMessage: null,
      started: input.started,
    });
    return ApplyResultSchema.parse({
      snapshot,
      operation,
      revisionId: revision.id,
      revisionSeq: revision.seq,
      replayed: false,
    });
  }

  private recordSnapshot(input: {
    projectId: string;
    manifest: CompiledManifest;
    trigger: ApplyTrigger;
    sourceProfileId: string | null;
    currentSeq: number;
    preimageIds: string[];
  }): ApplySnapshot {
    const id = `snap_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const files: SnapshotFile[] = input.manifest.files.map((file) => {
      let templateBlobHash: string | undefined;
      if (file.logicalTemplate !== undefined) {
        templateBlobHash = this.options.blobs.put(file.logicalTemplate).hash;
      }
      return {
        path: file.path,
        contentHash: file.contentHash,
        logicalHash: file.logicalHash,
        ...(templateBlobHash ? { templateBlobHash } : {}),
        mode: file.mode,
        secretBearing: file.secretBearing,
        binary: file.binary,
      };
    });
    this.db
      .prepare(
        `INSERT INTO apply_snapshots
          (id, project_id, current_seq, trigger, source_profile_id, created_at,
           resolved_item_versions_json, files_json, directories_json, preimage_ids_json, config_managed_next)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.currentSeq,
        input.trigger,
        input.sourceProfileId,
        createdAt,
        JSON.stringify(input.manifest.resolvedItemVersions),
        JSON.stringify(files),
        JSON.stringify(input.manifest.directories),
        JSON.stringify(input.preimageIds),
        input.manifest.configManagedNext ? 1 : 0,
      );
    return snapshotFromRow(this.db.prepare('SELECT * FROM apply_snapshots WHERE id = ?').get(id) as SnapshotRow);
  }

  private recordOperation(input: {
    projectId: string;
    kind: string;
    trigger: ApplyTrigger | null;
    status: 'succeeded' | 'failed' | 'blocked';
    idempotencyKey: string | null;
    snapshotId: string | null;
    revisionSeq: number | null;
    errorCode: string | null;
    errorMessage: string | null;
    started: number;
  }): ApplyOperation {
    const id = `op_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.now() - input.started);
    this.db
      .prepare(
        `INSERT INTO apply_operations
          (id, project_id, kind, trigger, status, idempotency_key, snapshot_id, revision_seq,
           error_code, error_message, created_at, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.kind,
        input.trigger,
        input.status,
        input.idempotencyKey,
        input.snapshotId,
        input.revisionSeq,
        input.errorCode,
        input.errorMessage,
        createdAt,
        durationMs,
      );
    return operationFromRow(this.db.prepare('SELECT * FROM apply_operations WHERE id = ?').get(id) as OperationRow);
  }

  private recordFailure(input: {
    projectId: string;
    kind: string;
    trigger: ApplyTrigger;
    idempotencyKey: string;
    started: number;
    error: unknown;
  }): void {
    const code = input.error instanceof AppError ? input.error.code : 'internal_error';
    const status: 'failed' | 'blocked' = BLOCKING_CODES.has(code) ? 'blocked' : 'failed';
    const message =
      input.error instanceof AppError
        ? input.error.message
        : input.error instanceof Error && input.error.name === 'SimulatedCrash'
          ? 'Apply interrupted before completion'
          : 'Apply failed';
    // Avoid duplicate operations for the same idempotency key.
    if (this.findOperationByKey(input.projectId, input.idempotencyKey)) return;
    try {
      this.recordOperation({
        projectId: input.projectId,
        kind: input.kind,
        trigger: input.trigger,
        status,
        idempotencyKey: input.idempotencyKey,
        snapshotId: null,
        revisionSeq: null,
        errorCode: code,
        errorMessage: message,
        started: input.started,
      });
    } catch {
      // Operation log failure must not mask the original apply error.
    }
  }

  private findOperationByKey(projectId: string, idempotencyKey: string): OperationRow | null {
    const row = this.db
      .prepare('SELECT * FROM apply_operations WHERE project_id = ? AND idempotency_key = ?')
      .get(projectId, idempotencyKey) as OperationRow | undefined;
    return row ?? null;
  }

  private replayOperation(row: OperationRow): ApplyResult {
    if (row.status !== 'succeeded' || !row.snapshot_id || !row.revision_seq) {
      throw new AppError(row.error_code ?? 'internal_error', row.error_message ?? 'Apply failed', 409, {
        replayed: true,
        operationId: row.id,
      });
    }
    const snapshotRow = this.db.prepare('SELECT * FROM apply_snapshots WHERE id = ?').get(row.snapshot_id) as SnapshotRow | undefined;
    if (!snapshotRow) throw new AppError('internal_error', 'Apply snapshot is missing', 500);
    const revision = this.options.revisions.getBySeq(row.revision_seq);
    return ApplyResultSchema.parse({
      snapshot: snapshotFromRow(snapshotRow),
      operation: operationFromRow(row),
      revisionId: revision.id,
      revisionSeq: revision.seq,
      replayed: true,
    });
  }

  getSnapshot(snapshotId: string): ApplySnapshot | null {
    const row = this.db.prepare('SELECT * FROM apply_snapshots WHERE id = ?').get(snapshotId) as SnapshotRow | undefined;
    return row ? snapshotFromRow(row) : null;
  }

  listSnapshots(projectId: string, query: { limit?: number; offset?: number } = {}): {
    snapshots: ApplySnapshot[];
    total: number;
    limit: number;
    offset: number;
    nextOffset: number | null;
  } {
    this.options.projects.getState(projectId);
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new AppError('validation_failed', 'Invalid limit');
    if (!Number.isInteger(offset) || offset < 0) throw new AppError('validation_failed', 'Invalid offset');
    const totalRow = this.db
      .prepare('SELECT COUNT(*) AS n FROM apply_snapshots WHERE project_id = ?')
      .get(projectId) as { n: number };
    const rows = this.db
      .prepare('SELECT * FROM apply_snapshots WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?')
      .all(projectId, limit, offset) as SnapshotRow[];
    return {
      snapshots: rows.map(snapshotFromRow),
      total: totalRow.n,
      limit,
      offset,
      nextOffset: offset + limit < totalRow.n ? offset + limit : null,
    };
  }

  listOperations(projectId: string, query: { limit?: number; offset?: number } = {}): {
    operations: ApplyOperation[];
    total: number;
    limit: number;
    offset: number;
    nextOffset: number | null;
  } {
    this.options.projects.getState(projectId);
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new AppError('validation_failed', 'Invalid limit');
    if (!Number.isInteger(offset) || offset < 0) throw new AppError('validation_failed', 'Invalid offset');
    const totalRow = this.db
      .prepare('SELECT COUNT(*) AS n FROM apply_operations WHERE project_id = ?')
      .get(projectId) as { n: number };
    const rows = this.db
      .prepare('SELECT * FROM apply_operations WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?')
      .all(projectId, limit, offset) as OperationRow[];
    return {
      operations: rows.map(operationFromRow),
      total: totalRow.n,
      limit,
      offset,
      nextOffset: offset + limit < totalRow.n ? offset + limit : null,
    };
  }

  getStatus(projectId: string): ApplyStatus {
    this.options.projects.getState(projectId);
    const lastRow = this.db
      .prepare('SELECT * FROM apply_snapshots WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT 1')
      .get(projectId) as SnapshotRow | undefined;
    const lastSnapshot = lastRow ? snapshotFromRow(lastRow) : null;
    const base = {
      projectId,
      lastSnapshotId: lastSnapshot?.id ?? null,
      lastAppliedAt: lastSnapshot?.createdAt ?? null,
    };
    const recovery = this.options.materializer.recoveryRequired(projectId);
    if (recovery.required) {
      return ApplyStatusSchema.parse({
        ...base,
        state: 'recovery_required',
        code: 'recovery_required',
        message: recovery.diagnosis ?? 'Project requires recovery',
        pendingChanges: true,
      });
    }
    const target = this.options.resolver.resolveProject(projectId);
    if (!target.available) {
      return ApplyStatusSchema.parse({
        ...base,
        state: 'target_unavailable',
        code: 'target_unavailable',
        message: target.reason ?? 'Project target is unavailable',
        pendingChanges: true,
      });
    }
    let manifest: CompiledManifest;
    try {
      manifest = this.options.compiler.compileProject(projectId);
    } catch (error) {
      const appError = error instanceof AppError ? error : null;
      return ApplyStatusSchema.parse({
        ...base,
        state: 'blocked',
        code: appError?.code ?? 'internal_error',
        message: appError?.message ?? 'Compilation failed',
        ...(appError?.details !== undefined ? { details: appError.details } : {}),
        pendingChanges: true,
      });
    }
    if (!lastSnapshot) {
      return ApplyStatusSchema.parse({
        ...base,
        state: 'pending',
        code: null,
        message: 'Changes have not been applied yet',
        pendingChanges: true,
      });
    }
    const previousFiles = new Map(lastSnapshot.files.map((f) => [f.path, f]));
    const sameFiles =
      previousFiles.size === manifest.files.length &&
      manifest.files.every((file) => {
        const prev = previousFiles.get(file.path);
        return prev && prev.contentHash === file.contentHash && prev.mode === file.mode;
      });
    const filesMatch = sameFiles && lastSnapshot.configManagedNext === manifest.configManagedNext;
    return ApplyStatusSchema.parse({
      ...base,
      state: filesMatch ? 'applied' : 'pending',
      code: null,
      message: filesMatch ? 'Applied — up to date' : 'Changes pending',
      pendingChanges: !filesMatch,
    });
  }

  hasPendingWork(projectId: string): boolean {
    let state;
    try {
      state = this.options.projects.getState(projectId);
    } catch {
      return false;
    }
    const lastRow = this.db
      .prepare('SELECT id FROM apply_snapshots WHERE project_id = ? LIMIT 1')
      .get(projectId);
    if (state.current.refs.length === 0 && !lastRow) return false;
    const status = this.getStatus(projectId);
    return status.state !== 'applied';
  }
}
