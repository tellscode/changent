import { randomUUID } from 'node:crypto';
import {
  ApplyOperationSchema,
  ApplyResultSchema,
  ApplySnapshotSchema,
  ApplyStatusSchema,
  DriftResolutionResultSchema,
  DriftResolveRequestSchema,
  type ApplyOperation,
  type ApplyResult,
  type ApplySnapshot,
  type ApplyStatus,
  ProjectHistoryResponseSchema,
  RestoreResultSchema,
  SnapshotDetailSchema,
  type ApplyTrigger,
  type DriftAction,
  type ProjectHistoryEntry,
  type RestoreResult,
  type SnapshotDetail,
  type DriftEntry,
  type DriftReport,
  type DriftResolutionResult,
  type SnapshotFile,
} from '@changent/shared';
import type { Stats } from 'node:fs';
import {
  lstatSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ApplyTriggerEvent } from './apply-events.js';
import type { CompiledManifest } from './compiler.js';
import { sha256Hex } from './compiler.js';
import type { CompilerService } from './compiler-service.js';
import { AppError } from './errors.js';
import { RecoveryRequiredError, type Materializer } from './materializer.js';
import type { PreImageStore } from './preimages.js';
import type { SecretResolver } from './resolver.js';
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
  preImages: PreImageStore;
  secretResolver: SecretResolver;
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
    options: { idempotencyKey?: string; takeoverConfig?: boolean; allowDriftResolution?: boolean; operationKind?: string; extraPreimageIds?: string[] } = {},
  ): Promise<ApplyResult> {
    return this.scheduleProject(projectId, async () => {
      const idempotencyKey = options.idempotencyKey ?? `apply-${randomUUID()}`;
      const existing = this.findOperationByKey(projectId, idempotencyKey);
      if (existing) return this.replayOperation(existing);
      const started = Date.now();
      try {
        // Ensure project exists in the runtime manifest before recording failures.
        this.options.projects.getState(projectId);
        if (options.allowDriftResolution !== true) {
          const drift = this.detectDrift(projectId);
          if (drift.drifted) {
            throw new AppError('drift_detected', 'External changes detected; resolve drift before applying', 409, {
              paths: drift.paths,
              entries: drift.entries,
            });
          }
        }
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
          kind: options.operationKind ?? 'apply',
          extraPreimageIds: options.extraPreimageIds ?? [],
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
        const profileDrift = this.detectDrift(projectId);
        if (profileDrift.drifted) {
          throw new AppError('drift_detected', 'External changes detected; resolve drift before applying', 409, {
            paths: profileDrift.paths,
            entries: profileDrift.entries,
          });
        }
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
      const drift = this.detectDrift(projectId);
      if (drift.drifted) {
        throw new AppError('drift_detected', 'External changes detected; resolve drift before applying', 409, {
          paths: drift.paths,
          entries: drift.entries,
        });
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
    extraPreimageIds?: string[];
    restoredFrom?: string;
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
      preimageIds: [...(input.extraPreimageIds ?? []), ...result.preimageIds],
    });
    const revision = this.options.revisions.append({
      kind: 'apply.succeeded',
      projectId: input.projectId,
      ...(input.restoredFrom ? { restoredFrom: input.restoredFrom } : {}),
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
      } else if (file.binary) {
        templateBlobHash = this.options.blobs.put(file.data).hash;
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
    status: 'succeeded' | 'failed' | 'blocked' | 'cancelled';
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

  detectDrift(projectId: string): DriftReport {
    const target = this.options.resolver.resolveProject(projectId);
    if (!target.available) {
      return {
        projectId,
        available: false,
        drifted: false,
        reason: target.reason ?? 'target unavailable',
        paths: [],
        entries: [],
      };
    }
    const managed = this.options.materializer.managedEntries(projectId);
    if (managed.length === 0) {
      return { projectId, available: true, drifted: false, paths: [], entries: [] };
    }
    const byPath = new Map(managed.map((entry) => [entry.path, entry]));
    const entries: DriftEntry[] = [];
    const addEntry = (entry: DriftEntry) => {
      entries.push(entry);
    };
    for (const entry of managed) {
      const liveAbs = join(target.targetRoot, ...entry.path.split('/'));
      const st = lstatOrNull(liveAbs);
      if (!st) {
        addEntry({
          path: entry.path,
          kind: 'missing',
          managedKind: entry.kind,
          expectedMode: entry.mode,
          hasPreimage: false,
          note: 'Deleted externally; no pre-image exists',
        });
        continue;
      }
      if (st.isSymbolicLink()) {
        addEntry({
          path: entry.path,
          kind: 'symlink',
          managedKind: entry.kind,
          hasPreimage: false,
          note: 'Symbolic link is refused and will not be followed',
        });
        continue;
      }
      if (entry.kind === 'file') {
        if (!st.isFile()) {
          addEntry({
            path: entry.path,
            kind: 'type_changed',
            managedKind: 'file',
            expectedMode: entry.mode,
            actualMode: st.mode & 0o777,
            hasPreimage: st.isDirectory() && dirHasRegularFile(liveAbs),
          });
          continue;
        }
        const mode = st.mode & 0o777;
        const hash = sha256Hex(readFileSync(liveAbs));
        if (hash !== entry.contentHash) {
          addEntry({
            path: entry.path,
            kind: 'modified',
            managedKind: 'file',
            expectedMode: entry.mode,
            actualMode: mode,
            hasPreimage: true,
          });
        } else if (mode !== entry.mode) {
          addEntry({
            path: entry.path,
            kind: 'mode_changed',
            managedKind: 'file',
            expectedMode: entry.mode,
            actualMode: mode,
            hasPreimage: true,
          });
        }
        continue;
      }
      // Managed directory: mode drift and added entries inside managed skill trees.
      if (!st.isDirectory()) {
        addEntry({
          path: entry.path,
          kind: 'type_changed',
          managedKind: 'dir',
          expectedMode: entry.mode,
          actualMode: st.mode & 0o777,
          hasPreimage: st.isFile(),
        });
        continue;
      }
      const mode = st.mode & 0o777;
      if (mode !== entry.mode) {
        addEntry({
          path: entry.path,
          kind: 'mode_changed',
          managedKind: 'dir',
          expectedMode: entry.mode,
          actualMode: mode,
          hasPreimage: false,
        });
      }
      // The skill bundle root and nested directories are owned as whole trees.
      if (isManagedSkillTreeDir(entry.path)) {
        const walk = (dirAbs: string, relPrefix: string) => {
          let names: string[];
          try {
            names = readdirSync(dirAbs).sort();
          } catch {
            return;
          }
          for (const name of names) {
            const childAbs = join(dirAbs, name);
            const childRel = `${relPrefix}/${name}`;
            const childSt = lstatOrNull(childAbs);
            if (!childSt) continue;
            if (byPath.has(childRel)) {
              if (childSt.isDirectory() && !childSt.isSymbolicLink()) walk(childAbs, childRel);
              continue;
            }
            if (childSt.isSymbolicLink()) {
              addEntry({
                path: childRel,
                kind: 'symlink',
                managedKind: 'none',
                hasPreimage: false,
                note: 'Symbolic link is refused and will not be followed',
              });
            } else if (childSt.isDirectory()) {
              addEntry({ path: childRel, kind: 'added', managedKind: 'none', hasPreimage: false });
              walk(childAbs, childRel);
            } else {
              addEntry({ path: childRel, kind: 'added', managedKind: 'none', hasPreimage: true });
            }
          }
        };
        walk(liveAbs, entry.path);
      }
    }
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.kind < b.kind ? -1 : 1));
    const paths = [...new Set(entries.map((e) => e.path))].sort();
    return { projectId, available: true, drifted: entries.length > 0, paths, entries };
  }

  /**
   * Capture encrypted pre-images of externally changed regular files, then
   * remove added/symlink/type-changed obstructions without following symlinks.
   * Capture happens before any target removal so key failure leaves the target untouched.
   */
  private captureAndCleanDrift(
    projectId: string,
    entries: DriftEntry[],
    targetRoot: string,
  ): { ids: string[]; metas: Array<{ id: string; path: string; kind: 'drift' }> } {
    const capturedPaths = new Set<string>();
    const ids: string[] = [];
    const metas: Array<{ id: string; path: string; kind: 'drift' }> = [];
    const captureRegular = (relPath: string, abs: string) => {
      if (capturedPaths.has(relPath)) return;
      const st = lstatOrNull(abs);
      if (!st || st.isSymbolicLink() || !st.isFile()) return;
      const data = readFileSync(abs);
      const meta = this.options.preImages.capture(projectId, relPath, data, 'drift');
      capturedPaths.add(relPath);
      ids.push(meta.id);
      metas.push({ id: meta.id, path: meta.path, kind: 'drift' });
    };
    for (const entry of entries) {
      if (entry.kind === 'missing' || entry.kind === 'symlink') continue;
      const abs = join(targetRoot, ...entry.path.split('/'));
      const st = lstatOrNull(abs);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isFile()) captureRegular(entry.path, abs);
      else if (st.isDirectory() && (entry.kind === 'type_changed' || entry.kind === 'modified')) {
        const walk = (dirAbs: string, relPrefix: string) => {
          for (const name of readdirSync(dirAbs)) {
            const childAbs = join(dirAbs, name);
            const childSt = lstatOrNull(childAbs);
            if (!childSt || childSt.isSymbolicLink()) continue;
            if (childSt.isDirectory()) walk(childAbs, `${relPrefix}/${name}`);
            else captureRegular(`${relPrefix}/${name}`, childAbs);
          }
        };
        walk(abs, entry.path);
      }
    }
    // Phase B: remove obstructions that the materializer refuses or that are added drift.
    const removePaths = new Set<string>();
    for (const entry of entries) {
      if (entry.kind === 'symlink') removePaths.add(entry.path);
      if (entry.kind === 'added') removePaths.add(entry.path);
      if (entry.kind === 'type_changed' && entry.managedKind === 'file') {
        const abs = join(targetRoot, ...entry.path.split('/'));
        const st = lstatOrNull(abs);
        if (st && !st.isSymbolicLink() && st.isDirectory()) removePaths.add(entry.path);
      }
    }
    const ordered = [...removePaths].sort((a, b) => {
      const depth = b.split('/').length - a.split('/').length;
      return depth !== 0 ? depth : a < b ? -1 : 1;
    });
    for (const rel of ordered) {
      const abs = join(targetRoot, ...rel.split('/'));
      const st = lstatOrNull(abs);
      if (!st) continue;
      removeTreeNoFollow(abs);
    }
    return { ids, metas };
  }

  private buildManifestFromLastSnapshot(projectId: string): CompiledManifest {
    const row = this.db
      .prepare('SELECT * FROM apply_snapshots WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT 1')
      .get(projectId) as SnapshotRow | undefined;
    if (!row) throw new AppError('validation_failed', 'No previous applied snapshot exists to restore');
    const snapshot = snapshotFromRow(row);
    const files: Array<{
      path: string;
      data: Buffer;
      contentHash: string;
      logicalHash: string;
      logicalTemplate?: string;
      binary: boolean;
      mode: number;
      secretBearing: boolean;
    }> = [];
    const missing = new Set<string>();
    let vaultUnavailable = false;
    let malformed = false;
    for (const snapshotFile of snapshot.files) {
      if (!snapshotFile.templateBlobHash) {
        throw new AppError('validation_failed', `Snapshot template is missing for ${snapshotFile.path}`);
      }
      const blob = this.options.blobs.get(snapshotFile.templateBlobHash);
      if (!blob) throw new AppError('validation_failed', `Snapshot template blob is missing for ${snapshotFile.path}`);
      if (snapshotFile.binary) {
        const data = blob;
        files.push({
          path: snapshotFile.path,
          data,
          contentHash: sha256Hex(data),
          logicalHash: snapshotFile.logicalHash,
          binary: true,
          mode: snapshotFile.mode,
          secretBearing: false,
        });
        continue;
      }
      const template = blob.toString('utf8');
      const resolution = this.options.secretResolver.resolveText(template, projectId);
      for (const problem of resolution.problems) {
        if (problem.kind === 'missing' && problem.name) missing.add(problem.name);
        else if (problem.kind === 'vault_unavailable') vaultUnavailable = true;
        else malformed = true;
      }
      if (resolution.text === null) continue;
      const data = Buffer.from(resolution.text, 'utf8');
      const secretBearing = resolution.secretBearing;
      files.push({
        path: snapshotFile.path,
        data,
        contentHash: sha256Hex(data),
        logicalHash: snapshotFile.logicalHash,
        logicalTemplate: template,
        binary: false,
        mode: secretBearing ? 0o600 : snapshotFile.mode,
        secretBearing,
      });
    }
    if (vaultUnavailable) {
      throw new AppError('vault_unavailable', 'Credential vault is unavailable', 503);
    }
    if (missing.size > 0) {
      const names = [...missing].sort();
      throw new AppError('secret_missing', `Missing credential${names.length === 1 ? '' : 's'}: ${names.join(', ')}`, 409, {
        missing: names,
      });
    }
    if (malformed) throw new AppError('validation_failed', 'Snapshot template contains malformed placeholders');
    const resolvedItemVersions = snapshot.resolvedItemVersions.map((v) => ({
      category: v.category as CompiledManifest['resolvedItemVersions'][number]['category'],
      itemId: v.itemId,
      versionId: v.versionId,
      versionNumber: v.versionNumber,
      versionContentHash: v.versionContentHash,
      slug: v.slug,
    }));
    return {
      projectId,
      files: files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      directories: snapshot.directories.map((d) => ({ path: d.path, mode: d.mode, secretBearing: d.secretBearing })),
      resolvedItemVersions,
      configWillWrite: snapshot.files.some((f) => f.path === 'opencode.json'),
      configManagedNext: snapshot.configManagedNext,
    };
  }

  async resolveDriftProject(projectId: string, rawInput: unknown): Promise<DriftResolutionResult> {
    return this.scheduleProject(projectId, async () => {
      const input = DriftResolveRequestSchema.parse(rawInput);
      const idempotencyKey = input.idempotencyKey ?? `drift-${randomUUID()}`;
      const existing = this.findOperationByKey(projectId, idempotencyKey);
      if (existing) return this.replayDriftResolution(projectId, existing);
      const started = Date.now();
      try {
        const state = this.options.projects.getState(projectId);
        const drift = this.detectDrift(projectId);
        if (input.action === 'cancel' || input.action === 'edit') {
          const operation = this.recordOperation({
            projectId,
            kind: input.action === 'edit' ? 'drift-edit' : 'drift-cancel',
            trigger: 'manual',
            status: 'cancelled',
            idempotencyKey,
            snapshotId: null,
            revisionSeq: null,
            errorCode: null,
            errorMessage: input.action === 'edit' ? 'Editing Current; target left unchanged' : 'Drift resolution cancelled',
            started,
          });
          return DriftResolutionResultSchema.parse({
            projectId,
            action: input.action,
            paths: drift.paths,
            preimages: [],
            operationId: operation.id,
            snapshotId: null,
            revisionId: null,
            revisionSeq: null,
            drift,
          });
        }
        if (!drift.available) throw new AppError('target_unavailable', drift.reason ?? 'Project target is unavailable', 409);
        if (!drift.drifted) throw new AppError('validation_failed', 'No external changes detected to resolve');
        const expectedPaths = [...input.paths].sort();
        const actualPaths = [...drift.paths].sort();
        if (expectedPaths.length !== actualPaths.length || expectedPaths.some((p, i) => p !== actualPaths[i])) {
          throw new AppError('drift_detected', 'Drift paths changed; refresh and confirm the current paths', 409, {
            paths: drift.paths,
          });
        }
        if (this.options.materializer.recoveryRequired(projectId).required) {
          throw new RecoveryRequiredError();
        }
        let manifest: CompiledManifest;
        if (input.action === 'overwrite') {
          manifest = this.options.compiler.compileProject(projectId);
        } else {
          manifest = this.buildManifestFromLastSnapshot(projectId);
        }
        const target = this.options.resolver.resolveProject(projectId);
        if (!target.available) throw new AppError('target_unavailable', 'Project target is unavailable', 409);
        const preimages = this.captureAndCleanDrift(projectId, drift.entries, target.targetRoot);
        const materialized = await this.options.materializer.apply(projectId, manifest, { idempotencyKey });
        const preimageIds = [...preimages.ids, ...materialized.preimageIds];
        const snapshot = this.recordSnapshot({
          projectId,
          manifest,
          trigger: 'manual',
          sourceProfileId: null,
          currentSeq: parseCurrentSeq(state.token),
          preimageIds,
        });
        const revision = this.options.revisions.append({
          kind: 'drift.resolved',
          projectId,
          payload: {
            action: input.action,
            paths: drift.paths,
            snapshotId: snapshot.id,
            preimageIds: snapshot.preimageIds,
            currentSeq: parseCurrentSeq(state.token),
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
          },
        });
        if (input.action === 'overwrite') {
          this.options.projects.recordAppliedVersions(
            projectId,
            Object.fromEntries(manifest.resolvedItemVersions.map((v) => [v.itemId, v.versionId])),
          );
        }
        const operation = this.recordOperation({
          projectId,
          kind: 'drift-resolve',
          trigger: 'manual',
          status: 'succeeded',
          idempotencyKey,
          snapshotId: snapshot.id,
          revisionSeq: revision.seq,
          errorCode: null,
          errorMessage: null,
          started,
        });
        const after = this.detectDrift(projectId);
        return DriftResolutionResultSchema.parse({
          projectId,
          action: input.action,
          paths: drift.paths,
          preimages: preimages.metas,
          operationId: operation.id,
          snapshotId: snapshot.id,
          revisionId: revision.id,
          revisionSeq: revision.seq,
          drift: after,
        });
      } catch (error) {
        if (input.action !== 'cancel' && input.action !== 'edit') {
          this.recordFailure({
            projectId,
            kind: 'drift-resolve',
            trigger: 'manual',
            idempotencyKey,
            started,
            error,
          });
        }
        throw error;
      }
    });
  }

  private replayDriftResolution(projectId: string, row: OperationRow): DriftResolutionResult {
    if (row.status !== 'succeeded' || !row.snapshot_id || !row.revision_seq) {
      throw new AppError(row.error_code ?? 'internal_error', row.error_message ?? 'Drift resolution failed', 409, {
        replayed: true,
        operationId: row.id,
      });
    }
    const snapshot = this.getSnapshot(row.snapshot_id);
    if (!snapshot) throw new AppError('internal_error', 'Resolution snapshot is missing', 500);
    const revision = this.options.revisions.getBySeq(row.revision_seq);
    const action = (revision.payload.action as DriftAction | undefined) ?? 'overwrite';
    const paths = (revision.payload.paths as string[] | undefined) ?? this.detectDrift(projectId).paths;
    const preimages = snapshot.preimageIds
      .map((id) => this.options.preImages.getMetadata(id))
      .filter((meta): meta is NonNullable<typeof meta> => meta?.kind === 'drift')
      .map((meta) => ({ id: meta.id, path: meta.path, kind: 'drift' as const }));
    return DriftResolutionResultSchema.parse({
      projectId,
      action,
      paths,
      preimages,
      operationId: row.id,
      snapshotId: snapshot.id,
      revisionId: revision.id,
      revisionSeq: revision.seq,
      drift: this.detectDrift(projectId),
    });
  }

  private resolveSourceRevisionId(projectId: string, snapshotId: string): string {
    const rows = this.db
      .prepare(
        "SELECT id, payload_json FROM revisions WHERE project_id = ? AND kind IN ('apply.succeeded', 'drift.resolved') ORDER BY seq DESC",
      )
      .all(projectId) as Array<{ id: string; payload_json: string }>;
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json) as { snapshotId?: string };
        if (payload.snapshotId === snapshotId) return row.id;
      } catch {
        // ignore malformed historical row
      }
    }
    return snapshotId;
  }

  private logicalFilesForSnapshot(snapshot: ApplySnapshot): SnapshotDetail['logicalFiles'] {
    return snapshot.files
      .map((file) => {
        let logicalTemplate: string | undefined;
        if (file.templateBlobHash && !file.binary) {
          const blob = this.options.blobs.get(file.templateBlobHash);
          if (blob) logicalTemplate = blob.toString('utf8');
        }
        return {
          path: file.path,
          mode: file.mode,
          secretBearing: file.secretBearing,
          binary: file.binary,
          logicalHash: file.logicalHash,
          ...(logicalTemplate !== undefined ? { logicalTemplate } : {}),
          ...(file.secretBearing || file.binary ? {} : { contentHash: file.contentHash }),
        };
      })
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  private previousSnapshot(projectId: string, snapshot: ApplySnapshot): ApplySnapshot | null {
    const row = this.db
      .prepare(
        `SELECT * FROM apply_snapshots
         WHERE project_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get(projectId, snapshot.createdAt, snapshot.createdAt, snapshot.id) as SnapshotRow | undefined;
    return row ? snapshotFromRow(row) : null;
  }

  private diffLogicalFiles(
    before: SnapshotDetail['logicalFiles'],
    after: SnapshotDetail['logicalFiles'],
  ): SnapshotDetail['logicalDiff'] {
    const beforeMap = new Map(before.map((f) => [f.path, f]));
    const afterMap = new Map(after.map((f) => [f.path, f]));
    const added = [];
    const removed = [];
    const changed = [];
    for (const [path, afterFile] of afterMap) {
      const beforeFile = beforeMap.get(path);
      if (!beforeFile) {
        added.push(afterFile);
        continue;
      }
      const logicalChanged = afterFile.logicalHash !== beforeFile.logicalHash;
      const binaryChanged =
        (afterFile.binary || beforeFile.binary) &&
        (afterFile.contentHash !== beforeFile.contentHash || afterFile.logicalHash !== beforeFile.logicalHash);
      const modeChanged = afterFile.mode !== beforeFile.mode;
      if (logicalChanged || binaryChanged || modeChanged) {
        changed.push({ path, before: beforeFile, after: afterFile });
      }
    }
    for (const [path, beforeFile] of beforeMap) {
      if (!afterMap.has(path)) removed.push(beforeFile);
    }
    const sortFn = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    added.sort(sortFn);
    removed.sort(sortFn);
    changed.sort(sortFn);
    return { added, removed, changed };
  }

  getSnapshotDetail(projectId: string, snapshotId: string): SnapshotDetail {
    const row = this.db.prepare('SELECT * FROM apply_snapshots WHERE id = ?').get(snapshotId) as SnapshotRow | undefined;
    if (!row || row.project_id !== projectId) throw new AppError('not_found', 'Snapshot not found', 404);
    const snapshot = snapshotFromRow(row);
    const logicalFiles = this.logicalFilesForSnapshot(snapshot);
    const previous = this.previousSnapshot(projectId, snapshot);
    const logicalDiff = this.diffLogicalFiles(
      previous ? this.logicalFilesForSnapshot(previous) : [],
      logicalFiles,
    );
    return SnapshotDetailSchema.parse({ ...snapshot, logicalFiles, logicalDiff });
  }

  private findProjectRestoredRevision(projectId: string, snapshotId: string, maxSeq?: number): { id: string; seq: number } | null {
    const rows = this.db
      .prepare("SELECT seq, id, payload_json FROM revisions WHERE project_id = ? AND kind = 'project.restored' ORDER BY seq DESC")
      .all(projectId) as Array<{ seq: number; id: string; payload_json: string }>;
    for (const row of rows) {
      if (maxSeq !== undefined && row.seq > maxSeq) continue;
      try {
        const payload = JSON.parse(row.payload_json) as { snapshotId?: string };
        if (payload.snapshotId === snapshotId) return { id: row.id, seq: row.seq };
      } catch {
        // ignore
      }
    }
    return null;
  }

  async restoreProject(
    projectId: string,
    snapshotId: string,
    options: { idempotencyKey?: string; takeoverConfig?: boolean } = {},
  ): Promise<RestoreResult> {
    return this.scheduleProject(projectId, async () => {
      const idempotencyKey = options.idempotencyKey ?? `restore-${randomUUID()}`;
      const existing = this.findOperationByKey(projectId, idempotencyKey);
      if (existing) return this.replayRestore(existing);
      const started = Date.now();
      try {
        this.options.projects.getState(projectId);
        if (this.options.materializer.recoveryRequired(projectId).required) {
          throw new RecoveryRequiredError();
        }
        const drift = this.detectDrift(projectId);
        if (drift.drifted) {
          throw new AppError('drift_detected', 'External changes detected; resolve drift before restoring', 409, {
            paths: drift.paths,
            entries: drift.entries,
          });
        }
        const target = this.options.resolver.resolveProject(projectId);
        if (!target.available) throw new AppError('target_unavailable', 'Project target is unavailable', 409);
        const snapshotRow = this.db
          .prepare('SELECT * FROM apply_snapshots WHERE id = ? AND project_id = ?')
          .get(snapshotId, projectId) as SnapshotRow | undefined;
        if (!snapshotRow) throw new AppError('not_found', 'Apply snapshot not found for this project', 404);
        const snapshot = snapshotFromRow(snapshotRow);
        const refs = snapshot.resolvedItemVersions.map((v) => ({ itemId: v.itemId, versionId: v.versionId }));
        // Preflight validates restored composition, credentials, and ownership before touching Current/files.
        const manifest = this.options.compiler.compileRefs(projectId, refs, {
          configPathManaged: snapshot.configManagedNext,
        });
        this.options.materializer.preflightManifest(projectId, manifest, {
          ...(options.takeoverConfig ? { takeoverConfig: true } : {}),
        });
        const sourceRevisionId = this.resolveSourceRevisionId(projectId, snapshotId);
        const baseline = Object.fromEntries(refs.map((ref) => [ref.itemId, ref.versionId]));
        const projectRestoredRevision = this.options.database.transaction(() => {
          const rev = this.options.revisions.append({
            kind: 'project.restored',
            projectId,
            restoredFrom: sourceRevisionId,
            payload: {
              snapshotId,
              restoredFrom: sourceRevisionId,
              current: { refs },
            },
          });
          this.db
            .prepare(
              'UPDATE project_states SET current_json = ?, baseline_json = ?, updated_at = ?, current_seq = ? WHERE project_id = ?',
            )
            .run(JSON.stringify({ refs }), JSON.stringify(baseline), new Date().toISOString(), rev.seq, projectId);
          return rev;
        });
        const applyResult = await this.performMaterializeAndRecord({
          projectId,
          manifest,
          trigger: 'restore',
          sourceProfileId: null,
          currentSeq: projectRestoredRevision.seq,
          idempotencyKey,
          started,
          takeoverConfig: options.takeoverConfig ?? false,
          kind: 'restore',
          restoredFrom: sourceRevisionId,
        });
        return RestoreResultSchema.parse({
          ...applyResult,
          restoredFrom: sourceRevisionId,
          currentRevisionId: projectRestoredRevision.id,
          currentRevisionSeq: projectRestoredRevision.seq,
          pinnedRefs: refs.map((ref) => ({ itemId: ref.itemId, versionId: ref.versionId! })),
        });
      } catch (error) {
        this.recordFailure({
          projectId,
          kind: 'restore',
          trigger: 'restore',
          idempotencyKey,
          started,
          error,
        });
        throw error;
      }
    });
  }

  private replayRestore(row: OperationRow): RestoreResult {
    if (row.status !== 'succeeded' || !row.snapshot_id || !row.revision_seq) {
      throw new AppError(row.error_code ?? 'internal_error', row.error_message ?? 'Restore failed', 409, {
        replayed: true,
        operationId: row.id,
      });
    }
    const snapshotRow = this.db.prepare('SELECT * FROM apply_snapshots WHERE id = ?').get(row.snapshot_id) as SnapshotRow | undefined;
    if (!snapshotRow) throw new AppError('internal_error', 'Restore snapshot is missing', 500);
    const snapshot = snapshotFromRow(snapshotRow);
    const revision = this.options.revisions.getBySeq(row.revision_seq);
    const restoredRevRow = this.db
      .prepare(
        "SELECT seq, id FROM revisions WHERE project_id = ? AND kind = 'project.restored' AND seq <= ? ORDER BY seq DESC LIMIT 1",
      )
      .get(row.project_id, row.revision_seq) as { seq: number; id: string } | undefined;
    if (!restoredRevRow) throw new AppError('internal_error', 'Restore current revision is missing', 500);
    const restoredRev = restoredRevRow;
    return RestoreResultSchema.parse({
      snapshot,
      operation: operationFromRow(row),
      revisionId: revision.id,
      revisionSeq: revision.seq,
      replayed: true,
      restoredFrom: revision.restoredFrom ?? row.snapshot_id,
      currentRevisionId: restoredRev.id,
      currentRevisionSeq: restoredRev.seq,
      pinnedRefs: snapshot.resolvedItemVersions.map((v) => ({ itemId: v.itemId, versionId: v.versionId })),
    });
  }

  listHistory(projectId: string, query: { limit?: number; offset?: number } = {}): {
    entries: ProjectHistoryEntry[];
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
      .prepare('SELECT COUNT(*) AS n FROM revisions WHERE project_id = ?')
      .get(projectId) as { n: number };
    const revisionRows = this.db
      .prepare('SELECT * FROM revisions WHERE project_id = ? ORDER BY seq DESC LIMIT ? OFFSET ?')
      .all(projectId, limit, offset) as Array<{
      seq: number;
      id: string;
      timestamp: string;
      kind: string;
      restored_from: string | null;
      payload_json: string;
    }>;
    const entries: ProjectHistoryEntry[] = revisionRows.map((row) => {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      const snapshotId = typeof payload.snapshotId === 'string' ? payload.snapshotId : null;
      let resolvedItemVersions: ProjectHistoryEntry['resolvedItemVersions'] = [];
      let managedPaths: string[] = [];
      let logicalDiff: ProjectHistoryEntry['logicalDiff'];
      if (snapshotId) {
        const snapshot = this.getSnapshot(snapshotId);
        if (snapshot) {
          resolvedItemVersions = snapshot.resolvedItemVersions;
          managedPaths = snapshot.files.map((f) => f.path);
          try {
            logicalDiff = this.getSnapshotDetail(projectId, snapshotId).logicalDiff;
          } catch {
            logicalDiff = undefined;
          }
        }
      }
      const trigger = typeof payload.trigger === 'string' ? payload.trigger : null;
      const summary =
        row.kind === 'apply.succeeded'
          ? `Applied ${managedPaths.length} managed path${managedPaths.length === 1 ? '' : 's'} (${trigger ?? 'manual'})`
          : row.kind === 'project.restored'
            ? `Restored project from snapshot${snapshotId ? ` ${snapshotId}` : ''}`
            : row.kind === 'drift.resolved'
              ? `Resolved external drift (${String(payload.action ?? 'resolve')})`
              : row.kind === 'current.updated'
                ? `Current selection changed (${String(payload.action ?? 'update')})`
                : row.kind === 'current.auto_apply_changed'
                  ? `Auto-apply ${payload.autoApply ? 'enabled' : 'disabled'}`
                  : row.kind;
      const entry: ProjectHistoryEntry = {
        id: row.id,
        seq: row.seq,
        timestamp: row.timestamp,
        kind: row.kind,
        summary,
        snapshotId,
        restoredFrom: row.restored_from,
        trigger,
        resolvedItemVersions,
        managedPaths,
        ...(logicalDiff ? { logicalDiff } : {}),
      };
      return entry;
    });
    return ProjectHistoryResponseSchema.parse({
      entries,
      total: totalRow.n,
      limit,
      offset,
      nextOffset: offset + limit < totalRow.n ? offset + limit : null,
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
    const drift = this.detectDrift(projectId);
    if (drift.drifted) {
      return ApplyStatusSchema.parse({
        ...base,
        state: 'drifted',
        code: 'drift_detected',
        message: 'External changes detected',
        details: { paths: drift.paths, entries: drift.entries },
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
      const hasWork = manifest.files.length > 0 || manifest.configManagedNext;
      return ApplyStatusSchema.parse({
        ...base,
        state: 'pending',
        code: null,
        message: hasWork ? 'Changes have not been applied yet' : 'No changes to apply',
        pendingChanges: hasWork,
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
    return status.pendingChanges;
  }
}


function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
    throw error;
  }
}

function isManagedSkillTreeDir(relPath: string): boolean {
  const parts = relPath.split('/');
  return parts.length >= 2 && parts[0] === 'skills';
}

function dirHasRegularFile(dirAbs: string): boolean {
  let names: string[];
  try {
    names = readdirSync(dirAbs);
  } catch {
    return false;
  }
  for (const name of names) {
    const child = join(dirAbs, name);
    const st = lstatOrNull(child);
    if (!st || st.isSymbolicLink()) continue;
    if (st.isFile()) return true;
    if (st.isDirectory() && dirHasRegularFile(child)) return true;
  }
  return false;
}

function removeTreeNoFollow(target: string): void {
  const st = lstatOrNull(target);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    unlinkSync(target);
    return;
  }
  for (const name of readdirSync(target)) {
    removeTreeNoFollow(join(target, name));
  }
  rmdirSync(target);
}
