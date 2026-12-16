import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AppError } from './errors.js';
import type { CompiledManifest, ResolvedItemVersionRecord } from './compiler.js';
import { sha256Hex } from './compiler.js';
import type { PreImageStore } from './preimages.js';
import type { TargetResolver } from './targets.js';
import { TargetUnavailableError } from './targets.js';
import type { MetadataDatabase } from './storage/database.js';

export type MaterializerFaultStage =
  | 'afterIntent'
  | 'afterStageFile'
  | 'beforeCommitPoint'
  | 'afterCommitPoint'
  | 'afterEnsureDir'
  | 'afterBackupMove'
  | 'afterStageRename'
  | 'afterFileMode'
  | 'afterStaleMove'
  | 'afterStaleRemove'
  | 'afterConverge'
  | 'afterVerify'
  | 'beforeJournalClear'
  | 'afterJournalClear'
  | 'afterCleanup';

export interface MaterializerOptions {
  faultInjector?: (stage: MaterializerFaultStage, info?: { path?: string }) => void;
}

export class SimulatedCrash extends Error {
  constructor(readonly stage: MaterializerFaultStage) {
    super(`Simulated crash at ${stage}`);
    this.name = 'SimulatedCrash';
  }
}

export class RecoveryRequiredError extends AppError {
  constructor(message = 'Project requires recovery before applying changes', diagnosis?: string) {
    super('recovery_required', message, 409, diagnosis ? { diagnosis } : undefined);
  }
}

export interface MaterializeOptions {
  takeoverConfig?: boolean;
  idempotencyKey?: string;
}

export interface ManagedEntry {
  path: string;
  kind: 'file' | 'dir';
  contentHash: string | null;
  mode: number;
  secretBearing: boolean;
}

interface JournalFile {
  path: string;
  contentHash: string;
  mode: number;
  secretBearing: boolean;
  binary: boolean;
}

interface JournalDirectory {
  path: string;
  mode: number;
  secretBearing: boolean;
}

interface JournalManifest {
  projectId: string;
  files: JournalFile[];
  directories: JournalDirectory[];
  resolvedItemVersions: ResolvedItemVersionRecord[];
  configWillWrite: boolean;
  configManagedNext: boolean;
}

interface JournalRow {
  project_id: string;
  journal_id: string;
  idempotency_key: string | null;
  desired_manifest_json: string;
  next_managed_json: string;
  stale_managed_json: string;
  staging_dir: string;
  backup_dir: string;
  takeover_config: number;
  baseline_preimage_id: string | null;
  committed_at: string | null;
  status: string;
  error_text: string | null;
  created_at: string;
  updated_at: string;
}

export interface MaterializationResult {
  projectId: string;
  journalId: string;
  filesWritten: number;
  directories: number;
  removedStale: number;
  managedEntries: ManagedEntry[];
  resolvedItemVersions: ResolvedItemVersionRecord[];
  configManagedNext: boolean;
  preimageIds: string[];
}

export interface RecoveryResult {
  projectId: string;
  recovered: boolean;
  action?: 'rolled_forward' | 'discarded';
  required?: boolean;
  diagnosis?: string;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function fsyncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch {
    // Directory fsync can be unavailable on some filesystems; best effort.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function removeTreeSafe(target: string): void {
  const st = lstatOrNull(target);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    unlinkSync(target);
    return;
  }
  for (const name of readdirSync(target)) {
    removeTreeSafe(join(target, name));
  }
  rmdirSync(target);
}

function assertSafeRelative(relativePath: string): void {
  if (
    !relativePath ||
    relativePath.includes('\0') ||
    relativePath.includes('\\') ||
    relativePath.startsWith('/') ||
    relativePath.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new AppError('validation_failed', 'Unsafe managed path', 400, { path: relativePath });
  }
}

function safeJoin(root: string, relativePath: string): string {
  assertSafeRelative(relativePath);
  const absolute = resolve(root, ...relativePath.split('/'));
  const rootResolved = resolve(root);
  if (absolute !== rootResolved && !absolute.startsWith(rootResolved + '/')) {
    throw new AppError('validation_failed', 'Managed path escapes target root', 400, { path: relativePath });
  }
  return absolute;
}

function journalManifestFromCompiled(manifest: CompiledManifest): JournalManifest {
  return {
    projectId: manifest.projectId,
    files: manifest.files.map((file) => ({
      path: file.path,
      contentHash: file.contentHash,
      mode: file.mode,
      secretBearing: file.secretBearing,
      binary: file.binary,
    })),
    directories: manifest.directories.map((dir) => ({ path: dir.path, mode: dir.mode, secretBearing: dir.secretBearing })),
    resolvedItemVersions: manifest.resolvedItemVersions,
    configWillWrite: manifest.configWillWrite,
    configManagedNext: manifest.configManagedNext,
  };
}

/**
 * Journaled target materializer. File mutations happen inside the mounted
 * target using owner-only staging/backup directories, with a durable SQLite
 * commit point and idempotent roll-forward recovery.
 */
export class Materializer {
  private readonly faultInjector?: MaterializerOptions['faultInjector'];
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly database: MetadataDatabase,
    private readonly resolver: TargetResolver,
    private readonly preImages: PreImageStore,
    options: MaterializerOptions = {},
  ) {
    this.faultInjector = options.faultInjector;
  }

  private fault(stage: MaterializerFaultStage, info?: { path?: string }): void {
    this.faultInjector?.(stage, info);
  }

  private async withLock<T>(projectId: string, fn: () => Promise<T> | T): Promise<T> {
    const previous = this.locks.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const chained = previous.then(() => current).catch(() => current);
    this.locks.set(projectId, chained);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(projectId) === chained) this.locks.delete(projectId);
    }
  }

  runExclusive<T>(projectId: string, fn: () => Promise<T> | T): Promise<T> {
    return this.withLock(projectId, fn);
  }

  managedEntries(projectId: string): ManagedEntry[] {
    const rows = this.database.db
      .prepare('SELECT path, kind, content_hash, mode, secret_bearing FROM managed_entries WHERE project_id = ? ORDER BY path')
      .all(projectId) as Array<{
      path: string;
      kind: 'file' | 'dir';
      content_hash: string | null;
      mode: number;
      secret_bearing: number;
    }>;
    return rows.map((row) => ({
      path: row.path,
      kind: row.kind,
      contentHash: row.content_hash,
      mode: row.mode,
      secretBearing: Boolean(row.secret_bearing),
    }));
  }

  managedFileHashes(projectId: string): Array<{ path: string; contentHash: string }> {
    return this.managedEntries(projectId)
      .filter((entry): entry is ManagedEntry & { contentHash: string } => entry.kind === 'file' && entry.contentHash !== null)
      .map((entry) => ({ path: entry.path, contentHash: entry.contentHash }));
  }

  isConfigManaged(projectId: string): boolean {
    const row = this.database.db
      .prepare("SELECT 1 AS ok FROM managed_entries WHERE project_id = ? AND path = 'opencode.json' AND kind = 'file'")
      .get(projectId) as { ok: number } | undefined;
    return Boolean(row);
  }

  activeJournal(projectId: string): JournalRow | null {
    return (this.database.db.prepare('SELECT * FROM apply_journals WHERE project_id = ?').get(projectId) as JournalRow | undefined) ?? null;
  }

  recoveryRequired(projectId: string): { required: boolean; diagnosis?: string } {
    const row = this.activeJournal(projectId);
    if (row && row.status === 'recovery_required') {
      return { required: true, diagnosis: row.error_text ?? 'Unrecoverable apply journal' };
    }
    return { required: false };
  }

  private assertNoSymlinkInChain(targetRoot: string, relativePath: string): void {
    const parts = relativePath.split('/');
    let cursor = targetRoot;
    for (const part of parts) {
      cursor = join(cursor, part);
      const st = lstatOrNull(cursor);
      if (!st) return;
      if (st.isSymbolicLink()) {
        throw new TargetUnavailableError('Symbolic link is refused in target path', { path: relativePath });
      }
    }
  }

  private allTreePathsManaged(dirAbs: string, targetRoot: string, managedPaths: Set<string>): boolean {
    const walk = (current: string): boolean => {
      for (const name of readdirSync(current)) {
        const abs = join(current, name);
        const rel = abs.slice(targetRoot.length + 1).split('\\').join('/');
        if (!managedPaths.has(rel)) return false;
        const st = lstatOrNull(abs);
        if (st?.isSymbolicLink()) return false;
        if (st?.isDirectory() && !walk(abs)) return false;
      }
      return true;
    };
    return walk(dirAbs);
  }

  /** Non-mutating ownership/target preflight for profile apply and UI checks. */
  preflightManifest(projectId: string, manifest: CompiledManifest, options: MaterializeOptions = {}): { takeoverRequired: boolean } {
    if (this.recoveryRequired(projectId).required) {
      throw new RecoveryRequiredError();
    }
    if (this.activeJournal(projectId)) {
      throw new RecoveryRequiredError('Project has an unfinished apply journal that must be recovered first');
    }
    const resolution = this.resolver.requireAvailable(projectId);
    const targetRoot = resolution.targetRoot;
    const journal = journalManifestFromCompiled(manifest);
    const managedExisting = new Map(this.managedEntries(projectId).map((entry) => [entry.path, entry]));
    const managedPathSet = new Set(managedExisting.keys());
    const desiredPaths = new Set([...journal.files.map((f) => f.path), ...journal.directories.map((d) => d.path)]);
    let takeoverRequired = false;
    for (const file of journal.files) {
      const liveAbs = safeJoin(targetRoot, file.path);
      this.assertNoSymlinkInChain(targetRoot, file.path);
      const st = lstatOrNull(liveAbs);
      if (!st) continue;
      if (st.isSymbolicLink()) throw new TargetUnavailableError('Symbolic link is refused at managed path', { path: file.path });
      if (managedExisting.has(file.path)) {
        if (st.isDirectory() && !this.allTreePathsManaged(liveAbs, targetRoot, managedPathSet)) {
          throw new AppError('unmanaged_collision', `Managed directory contains unmanaged entries: ${file.path}`, 409, { path: file.path });
        }
        continue;
      }
      if (file.path === 'opencode.json' && st.isFile() && options.takeoverConfig) {
        takeoverRequired = true;
        continue;
      }
      throw new AppError('unmanaged_collision', `Unmanaged path blocks apply: ${file.path}`, 409, {
        path: file.path,
        ...(file.path === 'opencode.json' ? { requiresTakeover: true } : {}),
      });
    }
    for (const dir of journal.directories) {
      const liveAbs = safeJoin(targetRoot, dir.path);
      this.assertNoSymlinkInChain(targetRoot, dir.path);
      const st = lstatOrNull(liveAbs);
      if (!st) continue;
      if (st.isSymbolicLink()) throw new TargetUnavailableError('Symbolic link is refused at managed path', { path: dir.path });
      if (!st.isDirectory() && !managedExisting.has(dir.path)) {
        throw new AppError('unmanaged_collision', `Unmanaged path blocks apply: ${dir.path}`, 409, { path: dir.path });
      }
    }
    for (const entry of managedExisting.values()) {
      if (desiredPaths.has(entry.path)) continue;
      this.assertNoSymlinkInChain(targetRoot, entry.path);
      const st = lstatOrNull(safeJoin(targetRoot, entry.path));
      if (st?.isSymbolicLink()) throw new TargetUnavailableError('Symbolic link is refused at managed path', { path: entry.path });
    }
    return { takeoverRequired };
  }

  async apply(projectId: string, manifest: CompiledManifest, options: MaterializeOptions = {}): Promise<MaterializationResult> {
    return this.withLock(projectId, () => this.applyLocked(projectId, manifest, options));
  }

  private async applyLocked(
    projectId: string,
    manifest: CompiledManifest,
    options: MaterializeOptions,
  ): Promise<MaterializationResult> {
    if (manifest.projectId !== projectId) {
      throw new AppError('validation_failed', 'Manifest project does not match apply project');
    }
    const recovery = this.recoveryRequired(projectId);
    if (recovery.required) throw new RecoveryRequiredError(undefined, recovery.diagnosis);
    if (this.activeJournal(projectId)) {
      await this.recoverProjectLocked(projectId);
    }
    const resolution = this.resolver.requireAvailable(projectId);
    const targetRoot = resolution.targetRoot;

    const journal = journalManifestFromCompiled(manifest);
    const managedExisting = new Map(this.managedEntries(projectId).map((entry) => [entry.path, entry]));
    const managedPathSet = new Set(managedExisting.keys());
    const desiredFilePaths = new Set(journal.files.map((f) => f.path));
    const desiredDirPaths = new Set(journal.directories.map((d) => d.path));
    const desiredPaths = new Set([...desiredFilePaths, ...desiredDirPaths]);

    // Ownership and collision checks before any target writes.
    let takeoverBaselineData: Buffer | null = null;
    for (const file of journal.files) {
      const liveAbs = safeJoin(targetRoot, file.path);
      this.assertNoSymlinkInChain(targetRoot, file.path);
      const st = lstatOrNull(liveAbs);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        throw new TargetUnavailableError('Symbolic link is refused at managed path', { path: file.path });
      }
      const managed = managedExisting.get(file.path);
      if (managed) {
        if (st.isDirectory()) {
          if (!this.allTreePathsManaged(liveAbs, targetRoot, managedPathSet)) {
            throw new AppError('unmanaged_collision', `Managed directory contains unmanaged entries: ${file.path}`, 409, {
              path: file.path,
            });
          }
        }
        continue;
      }
      if (file.path === 'opencode.json' && st.isFile() && options.takeoverConfig) {
        takeoverBaselineData = readFileSync(liveAbs);
        continue;
      }
      throw new AppError(
        'unmanaged_collision',
        `Unmanaged path blocks apply: ${file.path}`,
        409,
        { path: file.path, ...(file.path === 'opencode.json' ? { requiresTakeover: true } : {}) },
      );
    }
    for (const dir of journal.directories) {
      const liveAbs = safeJoin(targetRoot, dir.path);
      this.assertNoSymlinkInChain(targetRoot, dir.path);
      const st = lstatOrNull(liveAbs);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        throw new TargetUnavailableError('Symbolic link is refused at managed path', { path: dir.path });
      }
      if (st.isDirectory()) continue;
      if (!managedExisting.has(dir.path)) {
        throw new AppError('unmanaged_collision', `Unmanaged path blocks apply: ${dir.path}`, 409, { path: dir.path });
      }
    }
    for (const entry of managedExisting.values()) {
      if (desiredPaths.has(entry.path)) continue;
      this.assertNoSymlinkInChain(targetRoot, entry.path);
      const liveAbs = safeJoin(targetRoot, entry.path);
      const st = lstatOrNull(liveAbs);
      if (st?.isSymbolicLink()) {
        throw new TargetUnavailableError('Symbolic link is refused at managed path', { path: entry.path });
      }
    }

    let baselinePreimageId: string | null = null;
    if (takeoverBaselineData) {
      baselinePreimageId = this.preImages.capture(projectId, 'opencode.json', takeoverBaselineData, 'baseline').id;
    }

    const nextManaged: ManagedEntry[] = [];
    for (const file of journal.files) {
      nextManaged.push({
        path: file.path,
        kind: 'file',
        contentHash: file.contentHash,
        mode: file.mode,
        secretBearing: file.secretBearing,
      });
    }
    for (const dir of journal.directories) {
      const liveAbs = safeJoin(targetRoot, dir.path);
      const st = lstatOrNull(liveAbs);
      const wasManaged = managedExisting.has(dir.path);
      if (wasManaged || !st) {
        nextManaged.push({
          path: dir.path,
          kind: 'dir',
          contentHash: null,
          mode: dir.mode,
          secretBearing: dir.secretBearing,
        });
      }
    }
    nextManaged.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const staleManaged = this.managedEntries(projectId).filter((entry) => !desiredPaths.has(entry.path));

    const journalId = randomUUID();
    const stagingDirName = `.changent-staging-${journalId}`;
    const backupDirName = `.changent-backup-${journalId}`;
    const now = new Date().toISOString();
    this.database.db
      .prepare(
        `INSERT INTO apply_journals
          (project_id, journal_id, idempotency_key, desired_manifest_json, next_managed_json, stale_managed_json,
           staging_dir, backup_dir, takeover_config, baseline_preimage_id, committed_at, status, error_text, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'active', NULL, ?, ?)`,
      )
      .run(
        projectId,
        journalId,
        options.idempotencyKey ?? null,
        JSON.stringify(journal),
        JSON.stringify(nextManaged),
        JSON.stringify(staleManaged),
        stagingDirName,
        backupDirName,
        options.takeoverConfig ? 1 : 0,
        baselinePreimageId,
        now,
        now,
      );
    this.fault('afterIntent');

    const stagingDirAbs = safeJoin(targetRoot, stagingDirName);
    const backupDirAbs = safeJoin(targetRoot, backupDirName);
    try {
      mkdirSync(stagingDirAbs, { mode: 0o700 });
      chmodSync(stagingDirAbs, 0o700);
      mkdirSync(join(stagingDirAbs, 'files'), { mode: 0o700 });
      chmodSync(join(stagingDirAbs, 'files'), 0o700);
      for (const file of manifest.files) {
        const stagePath = join(stagingDirAbs, 'files', ...file.path.split('/'));
        mkdirSync(dirname(stagePath), { recursive: true, mode: 0o700 });
        const fd = openSync(stagePath, 'wx', 0o600);
        try {
          writeSync(fd, file.data);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        chmodSync(stagePath, 0o600);
        this.fault('afterStageFile', { path: file.path });
      }
      // Fsync staged directories so commit point can rely on staged bytes.
      const fsyncTree = (dir: string): void => {
        for (const name of readdirSync(dir)) {
          const abs = join(dir, name);
          const st = lstatOrNull(abs);
          if (st?.isDirectory() && !st.isSymbolicLink()) fsyncTree(abs);
        }
        fsyncDirectory(dir);
      };
      fsyncTree(stagingDirAbs);
      fsyncDirectory(targetRoot);
      this.fault('beforeCommitPoint');
    } catch (error) {
      if (error instanceof SimulatedCrash) throw error;
      this.discardUncommittedJournal(projectId, stagingDirAbs, backupDirAbs);
      throw error;
    }

    // Durable commit point. Before this point live files were never touched.
    this.database.db
      .prepare("UPDATE apply_journals SET committed_at = ?, updated_at = ? WHERE project_id = ?")
      .run(new Date().toISOString(), new Date().toISOString(), projectId);
    this.fault('afterCommitPoint');

    const row = this.activeJournal(projectId)!;
    const result = this.rollForward(row, targetRoot);
    return {
      projectId,
      journalId,
      filesWritten: journal.files.length,
      directories: journal.directories.length,
      managedEntries: nextManaged,
      resolvedItemVersions: journal.resolvedItemVersions,
      configManagedNext: journal.configManagedNext,
      preimageIds: baselinePreimageId ? [baselinePreimageId] : [],
      ...result,
    };
  }

  private discardUncommittedJournal(projectId: string, stagingDirAbs: string, backupDirAbs: string): void {
    try {
      removeTreeSafe(stagingDirAbs);
    } catch {
      // ignore cleanup error; reconciliation will remove leftovers
    }
    try {
      removeTreeSafe(backupDirAbs);
    } catch {
      // ignore
    }
    this.database.db.prepare("DELETE FROM apply_journals WHERE project_id = ? AND committed_at IS NULL").run(projectId);
  }

  private backupPath(backupDirAbs: string, relativePath: string): string {
    return join(backupDirAbs, sha256Hex(relativePath));
  }

  private moveToBackup(liveAbs: string, relativePath: string, backupDirAbs: string): void {
    mkdirSync(backupDirAbs, { recursive: true, mode: 0o700 });
    chmodSync(backupDirAbs, 0o700);
    const backup = this.backupPath(backupDirAbs, relativePath);
    if (lstatOrNull(backup)) removeTreeSafe(backup);
    renameSync(liveAbs, backup);
    fsyncDirectory(dirname(liveAbs));
    fsyncDirectory(backupDirAbs);
  }

  private rollForward(row: JournalRow, targetRoot: string): { removedStale: number } {
    const manifest = JSON.parse(row.desired_manifest_json) as JournalManifest;
    const nextManaged = JSON.parse(row.next_managed_json) as ManagedEntry[];
    const staleManaged = JSON.parse(row.stale_managed_json) as ManagedEntry[];
    const stagingDirAbs = safeJoin(targetRoot, row.staging_dir);
    const backupDirAbs = safeJoin(targetRoot, row.backup_dir);
    const nextDirPaths = new Set(nextManaged.filter((e) => e.kind === 'dir').map((e) => e.path));

    // 1. Ensure desired directories exist with safe modes.
    for (const dir of [...manifest.directories].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
      const liveAbs = safeJoin(targetRoot, dir.path);
      let st = lstatOrNull(liveAbs);
      if (st?.isSymbolicLink()) {
        throw new TargetUnavailableError('Symbolic link is refused at managed path', { path: dir.path });
      }
      if (st && !st.isDirectory()) {
        this.moveToBackup(liveAbs, dir.path, backupDirAbs);
        st = null;
      }
      if (!st) {
        mkdirSync(liveAbs, { mode: dir.mode });
        chmodSync(liveAbs, dir.mode);
      } else if (nextDirPaths.has(dir.path)) {
        chmodSync(liveAbs, dir.mode);
      }
      fsyncDirectory(dirname(liveAbs));
      this.fault('afterEnsureDir', { path: dir.path });
    }

    // 2. Place staged files, preserving previous live entries in backup when replacing.
    for (const file of manifest.files) {
      const liveAbs = safeJoin(targetRoot, file.path);
      const stagedAbs = join(stagingDirAbs, 'files', ...file.path.split('/'));
      const stagedSt = lstatOrNull(stagedAbs);
      const liveSt = lstatOrNull(liveAbs);
      if (liveSt?.isSymbolicLink()) {
        throw new TargetUnavailableError('Symbolic link is refused at managed path', { path: file.path });
      }
      if (stagedSt) {
        if (liveSt) {
          this.moveToBackup(liveAbs, file.path, backupDirAbs);
          this.fault('afterBackupMove', { path: file.path });
        }
        mkdirSync(dirname(liveAbs), { recursive: true, mode: 0o700 });
        renameSync(stagedAbs, liveAbs);
        fsyncDirectory(dirname(liveAbs));
        chmodSync(liveAbs, file.mode);
        fsyncDirectory(dirname(liveAbs));
        this.fault('afterStageRename', { path: file.path });
      } else {
        // Already moved in a previous attempt, or recovery lost the staged file.
        if (!liveSt || !liveSt.isFile()) {
          throw new Error('Staged file is missing during recovery');
        }
        const actual = sha256Hex(readFileSync(liveAbs));
        if (actual !== file.contentHash) {
          throw new Error('Live file hash does not match desired manifest during recovery');
        }
        chmodSync(liveAbs, file.mode);
        fsyncDirectory(dirname(liveAbs));
        this.fault('afterFileMode', { path: file.path });
      }
    }

    // 3. Remove stale managed files into backup (never touching unmanaged paths).
    let removedStale = 0;
    for (const entry of staleManaged.filter((e) => e.kind === 'file')) {
      const liveAbs = safeJoin(targetRoot, entry.path);
      const st = lstatOrNull(liveAbs);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        throw new TargetUnavailableError('Symbolic link is refused at managed path', { path: entry.path });
      }
      this.moveToBackup(liveAbs, entry.path, backupDirAbs);
      this.fault('afterStaleMove', { path: entry.path });
      removedStale += 1;
    }

    // 4. Remove stale managed directories deepest-first only when empty.
    const staleDirs = staleManaged
      .filter((e) => e.kind === 'dir')
      .sort((a, b) => {
        const depthDiff = b.path.split('/').length - a.path.split('/').length;
        if (depthDiff !== 0) return depthDiff;
        return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
      });
    for (const entry of staleDirs) {
      const liveAbs = safeJoin(targetRoot, entry.path);
      const st = lstatOrNull(liveAbs);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        throw new TargetUnavailableError('Symbolic link is refused at managed path', { path: entry.path });
      }
      if (!st.isDirectory()) continue;
      try {
        rmdirSync(liveAbs);
        fsyncDirectory(dirname(liveAbs));
        this.fault('afterStaleRemove', { path: entry.path });
        removedStale += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOTEMPTY' || (error as NodeJS.ErrnoException).code === 'EEXIST') {
          // Unmanaged entries keep the directory; leave them untouched.
          continue;
        }
        throw error;
      }
    }
    this.fault('afterConverge');

    // 5. Verify the live managed tree matches the desired manifest before success.
    for (const file of manifest.files) {
      const liveAbs = safeJoin(targetRoot, file.path);
      const st = lstatOrNull(liveAbs);
      if (!st || !st.isFile() || st.isSymbolicLink()) {
        throw new Error('Verification failed: desired file is missing or not regular');
      }
      if (sha256Hex(readFileSync(liveAbs)) !== file.contentHash) {
        throw new Error('Verification failed: desired file content hash mismatch');
      }
      if ((statSync(liveAbs).mode & 0o777) !== file.mode) {
        throw new Error('Verification failed: desired file mode mismatch');
      }
      if ((file.mode & 0o022) !== 0) {
        throw new Error('Verification failed: unsafe write mode');
      }
    }
    for (const dir of manifest.directories) {
      const liveAbs = safeJoin(targetRoot, dir.path);
      const st = lstatOrNull(liveAbs);
      if (st?.isSymbolicLink()) throw new Error('Verification failed: directory symlink');
      if (!st && nextDirPaths.has(dir.path)) throw new Error('Verification failed: desired directory missing');
      if (st && nextDirPaths.has(dir.path) && (st.mode & 0o777) !== dir.mode) {
        throw new Error('Verification failed: desired directory mode mismatch');
      }
    }
    for (const entry of staleManaged.filter((e) => e.kind === 'file')) {
      if (lstatOrNull(safeJoin(targetRoot, entry.path))) {
        throw new Error('Verification failed: stale managed file still present');
      }
    }
    this.fault('afterVerify');

    this.database.transaction(() => {
      this.database.db.prepare('DELETE FROM managed_entries WHERE project_id = ?').run(row.project_id);
      const insert = this.database.db.prepare(
        `INSERT INTO managed_entries (project_id, path, kind, content_hash, mode, secret_bearing)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const entry of nextManaged) {
        insert.run(row.project_id, entry.path, entry.kind, entry.contentHash, entry.mode, entry.secretBearing ? 1 : 0);
      }
    });
    this.fault('beforeJournalClear');
    this.database.db.prepare('DELETE FROM apply_journals WHERE project_id = ?').run(row.project_id);
    this.fault('afterJournalClear');
    try {
      removeTreeSafe(stagingDirAbs);
      removeTreeSafe(backupDirAbs);
      fsyncDirectory(targetRoot);
    } catch {
      // Reconciliation cleans any leftover staging/backup directories.
    }
    this.fault('afterCleanup');
    return { removedStale };
  }

  async recoverProject(projectId: string): Promise<RecoveryResult> {
    return this.withLock(projectId, () => this.recoverProjectLocked(projectId));
  }

  private async recoverProjectLocked(projectId: string): Promise<RecoveryResult> {
    const row = this.activeJournal(projectId);
    if (!row) {
      this.cleanupStaleStaging(projectId);
      return { projectId, recovered: false };
    }
    if (row.status === 'recovery_required') {
      return { projectId, recovered: false, required: true, diagnosis: row.error_text ?? undefined };
    }
    const resolution = this.resolver.resolveProject(projectId);
    if (!resolution.available) {
      this.markRecoveryRequired(projectId, 'Target is unavailable during recovery');
      return { projectId, recovered: false, required: true, diagnosis: 'Target is unavailable during recovery' };
    }
    const targetRoot = resolution.targetRoot;
    const stagingDirAbs = safeJoin(targetRoot, row.staging_dir);
    const backupDirAbs = safeJoin(targetRoot, row.backup_dir);
    if (!row.committed_at) {
      // Pre-commit crash: live state was never modified; discard staging leftovers.
      this.discardUncommittedJournal(projectId, stagingDirAbs, backupDirAbs);
      return { projectId, recovered: true, action: 'discarded' };
    }
    try {
      this.rollForward(row, targetRoot);
      this.cleanupStaleStaging(projectId);
      return { projectId, recovered: true, action: 'rolled_forward' };
    } catch (error) {
      if (error instanceof SimulatedCrash) throw error;
      const diagnosis =
        error instanceof TargetUnavailableError
          ? 'Target is unavailable during recovery'
          : 'Apply journal could not be recovered automatically';
      this.markRecoveryRequired(projectId, diagnosis);
      return { projectId, recovered: false, required: true, diagnosis };
    }
  }

  private markRecoveryRequired(projectId: string, diagnosis: string): void {
    this.database.db
      .prepare("UPDATE apply_journals SET status = 'recovery_required', error_text = ?, updated_at = ? WHERE project_id = ?")
      .run(diagnosis, new Date().toISOString(), projectId);
  }

  cleanupStaleStaging(projectId: string): string[] {
    const resolution = this.resolver.resolveProject(projectId);
    if (!resolution.available) return [];
    const root = resolution.targetRoot;
    const rows = this.database.db
      .prepare('SELECT staging_dir, backup_dir FROM apply_journals WHERE project_id = ?')
      .all(projectId) as Array<{ staging_dir: string; backup_dir: string }>;
    const active = new Set<string>();
    for (const row of rows) {
      active.add(row.staging_dir);
      active.add(row.backup_dir);
    }
    const removed: string[] = [];
    for (const name of readdirSync(root)) {
      if (!name.startsWith('.changent-staging-') && !name.startsWith('.changent-backup-')) continue;
      if (active.has(name)) continue;
      const absolute = join(root, name);
      try {
        removeTreeSafe(absolute);
        removed.push(name);
      } catch {
        // leave for next reconciliation
      }
    }
    return removed;
  }

  async recoverAll(): Promise<RecoveryResult[]> {
    const results: RecoveryResult[] = [];
    const projects = this.resolver.listProjects();
    const journalRows = this.database.db.prepare('SELECT project_id FROM apply_journals').all() as Array<{ project_id: string }>;
    const ids = new Set<string>([...projects.map((p) => p.id), ...journalRows.map((r) => r.project_id)]);
    for (const projectId of [...ids].sort()) {
      if (!projects.some((p) => p.id === projectId)) continue;
      try {
        results.push(await this.recoverProject(projectId));
      } catch (error) {
        if (error instanceof SimulatedCrash) throw error;
        results.push({ projectId, recovered: false, required: true, diagnosis: 'Recovery failed' });
      }
    }
    return results;
  }
}

