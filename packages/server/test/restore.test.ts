import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerConfig } from '../src/config.js';
import { createServices, type AppServices } from '../src/services.js';
import { Materializer, SimulatedCrash } from '../src/materializer.js';
import { ApplyEngine } from '../src/apply-engine.js';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const SECRET_SENTINEL = 'SENTINEL-RESTORE-SECRET-VALUE';
const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function setup(ids: string[] = [P1, P2]) {
  const dir = mkdtempSync(join(tmpdir(), 'changent-restore-'));
  temps.push(dir);
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const targetsRoot = join(dir, 'targets');
  for (const id of ids) mkdirSync(join(targetsRoot, id, '.opencode'), { recursive: true });
  const manifestPath = join(dir, 'access.json');
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schemaVersion: 1,
      projects: ids.map((id, i) => ({
        id,
        name: i === 0 ? 'alpha' : `project-${i + 1}`,
        slug: i === 0 ? 'alpha' : `project-${i + 1}`,
        containerTargetPath: `/targets/${id}/.opencode`,
      })),
    }),
  );
  const keyPath = join(dir, 'master.key');
  writeFileSync(keyPath, Buffer.alloc(32, 31), { mode: 0o600 });
  chmodSync(keyPath, 0o600);
  const config: ServerConfig = {
    port: 0,
    host: '127.0.0.1',
    dataDir,
    targetsRoot,
    manifestPath,
    masterKeyPath: keyPath,
    allowedHosts: [],
    version: '1.0.0',
  };
  const svc = createServices(dataDir, config);
  return { dir, dataDir, keyPath, targetsRoot, config, svc, target: (id = P1) => join(targetsRoot, id, '.opencode') };
}

function engineWith(svc: AppServices, materializer: Materializer): ApplyEngine {
  return new ApplyEngine({
    database: svc.database,
    projects: svc.projects,
    compiler: svc.compiler,
    materializer,
    revisions: svc.revisions,
    blobs: svc.blobs,
    resolver: svc.resolver,
    preImages: svc.preImages,
    secretResolver: svc.secretResolver,
  });
}

describe('project rollback with pinned versions', () => {
  it('restores an earlier snapshot with pinned historical versions, current credentials, append-only history, and logical diffs', async () => {
    const fx = setup([P1, P2]);
    fx.svc.vault.setCredential({ name: 'KEY', value: 'first-secret', scope: 'global' });
    const ctx = fx.svc.library.createItem({
      category: 'context',
      slug: 'ctx',
      displayName: 'Ctx',
      body: 'Version one {{secret:KEY}}',
    });
    const cfg = fx.svc.library.createItem({
      category: 'config',
      slug: 'cfg',
      displayName: 'Cfg',
      configKey: 'provider',
      value: { token: '{{secret:KEY}}' },
    });
    // Independent project P2 with its own item and applied state
    const otherItem = fx.svc.library.createItem({ category: 'context', slug: 'other', displayName: 'Other', body: 'other project' });
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: ctx.id, enabled: true });
    fx.svc.projects.toggleItem(P1, { expectedToken: fx.svc.projects.getState(P1).token, itemId: cfg.id, enabled: true });
    fx.svc.projects.toggleItem(P2, { expectedToken: 'rev:0', itemId: otherItem.id, enabled: true });
    const v1 = await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'v1-apply' });
    const p2v1 = await fx.svc.applyEngine.applyProject(P2, { idempotencyKey: 'p2-apply' });
    const p2StateBefore = fx.svc.projects.getState(P2);
    const v1CtxVersion = v1.snapshot.resolvedItemVersions.find((v) => v.itemId === ctx.id)!.versionId;
    // Update item to v2 and apply
    const ctxV2 = fx.svc.library.updateItem(ctx.id, {
      expectedToken: fx.svc.library.getItem(ctx.id).token,
      body: 'Version two {{secret:KEY}}',
    });
    expect(ctxV2.latestVersionNumber).toBe(2);
    const v2 = await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'v2-apply' });
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('Version two first-secret');
    // Change current credential value after snapshot; restoration must use current value.
    fx.svc.vault.setCredential({ name: 'KEY', value: SECRET_SENTINEL, scope: 'global' });
    const revisionsBefore = fx.svc.revisions.list().total;
    // Restore snapshot v1
    const restored = await fx.svc.applyEngine.restoreProject(P1, v1.snapshot.id, { idempotencyKey: 'restore-v1' });
    expect(restored.restoredFrom).toBeTruthy();
    expect(restored.currentRevisionId).toBeTruthy();
    expect(restored.snapshot.trigger).toBe('restore');
    expect(restored.snapshot.resolvedItemVersions.find((v) => v.itemId === ctx.id)!.versionId).toBe(v1CtxVersion);
    expect(restored.pinnedRefs.some((p) => p.itemId === ctx.id && p.versionId === v1CtxVersion)).toBe(true);
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('Version one ' + SECRET_SENTINEL);
    expect(readFileSync(join(fx.target(P1), 'opencode.json'), 'utf8')).toContain(SECRET_SENTINEL);
    // Current is pinned and remains applied until library updates or pins change.
    const state = fx.svc.projects.getState(P1);
    expect(state.pinnedCount).toBe(2);
    expect(state.refStates.every((r) => r.pinned && !r.pendingUpdate)).toBe(true);
    expect(fx.svc.applyEngine.getStatus(P1).state).toBe('applied');
    // Library gains v3; pinned restore stays on v1
    const ctxV3 = fx.svc.library.updateItem(ctx.id, {
      expectedToken: fx.svc.library.getItem(ctx.id).token,
      body: 'Version three {{secret:KEY}}',
    });
    expect(ctxV3.latestVersionNumber).toBe(3);
    expect(fx.svc.projects.getState(P1).pendingUpdateCount).toBe(0);
    expect(fx.svc.applyEngine.getStatus(P1).state).toBe('applied');
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('Version one ' + SECRET_SENTINEL);
    // Update to latest removes pin and becomes pending (auto-apply off)
    fx.svc.projects.updateToLatest(P1, {
      expectedToken: fx.svc.projects.getState(P1).token,
      itemId: ctx.id,
    });
    expect(fx.svc.projects.getState(P1).pinnedCount).toBe(1);
    expect(fx.svc.applyEngine.getStatus(P1).state).toBe('pending');
    // Library item latest remains v3; profiles unchanged; other project completely isolated
    expect(fx.svc.library.getItem(ctx.id).latestVersionNumber).toBe(3);
    expect(fx.svc.projects.getState(P2)).toEqual(p2StateBefore);
    expect(readFileSync(join(fx.target(P2), 'context', 'other.md'), 'utf8')).toBe('other project');
    expect(fx.svc.revisions.list().total).toBeGreaterThan(revisionsBefore);
    // Old snapshots/revisions remain intact (append-only)
    expect(fx.svc.applyEngine.getSnapshot(v1.snapshot.id)).toEqual(v1.snapshot);
    expect(fx.svc.applyEngine.getSnapshot(v2.snapshot.id)).toEqual(v2.snapshot);
    // History is paginated and includes restore/apply entries with versions, managed paths, logical diffs
    const history = fx.svc.applyEngine.listHistory(P1, { limit: 30, offset: 0 });
    const applyEntries = history.entries.filter((e) => e.kind === 'apply.succeeded');
    expect(applyEntries.length).toBeGreaterThanOrEqual(3);
    const restoredEntry = applyEntries.find((e) => e.snapshotId === restored.snapshot.id)!;
    expect(restoredEntry.trigger).toBe('restore');
    expect(restoredEntry.restoredFrom).toBe(restored.restoredFrom);
    expect(restoredEntry.managedPaths).toEqual(['context/ctx.md', 'opencode.json']);
    expect(restoredEntry.resolvedItemVersions.length).toBe(2);
    expect(restoredEntry.logicalDiff).toBeDefined();
    const restoredProjectEntry = history.entries.find((e) => e.kind === 'project.restored')!;
    expect(restoredProjectEntry.restoredFrom).toBe(restored.restoredFrom);
    expect(restoredProjectEntry.snapshotId).toBe(v1.snapshot.id);
    // Logical diff/placeholders only; no resolved sentinel anywhere in history/detail.
    const restrictedDetail = fx.svc.applyEngine.getSnapshotDetail(P1, restored.snapshot.id);
    expect(JSON.stringify(restrictedDetail)).not.toContain(SECRET_SENTINEL);
    expect(restrictedDetail.logicalFiles.some((f) => f.logicalTemplate?.includes('{{secret:KEY}}'))).toBe(true);
    expect(JSON.stringify(history)).not.toContain(SECRET_SENTINEL);
    // Compare v1 vs v2 diff: changed context template shows v1/v2 placeholders
    const v2Detail = fx.svc.applyEngine.getSnapshotDetail(P1, v2.snapshot.id);
    const changedCtx = v2Detail.logicalDiff.changed.find((c) => c.path === 'context/ctx.md')!;
    expect(changedCtx.before.logicalTemplate).toBe('Version one {{secret:KEY}}');
    expect(changedCtx.after.logicalTemplate).toBe('Version two {{secret:KEY}}');
    expect(JSON.stringify(v2Detail)).not.toContain(SECRET_SENTINEL);
    // Pagination boundary
    const page = fx.svc.applyEngine.listHistory(P1, { limit: 2, offset: 0 });
    expect(page.entries.length).toBe(2);
    expect(page.total).toBe(history.total);
    expect(page.nextOffset).toBe(2);
    // Restore idempotency replay returns same result without new revisions
    const revCount = fx.svc.revisions.list().total;
    const replay = await fx.svc.applyEngine.restoreProject(P1, v1.snapshot.id, { idempotencyKey: 'restore-v1' });
    expect(replay.replayed).toBe(true);
    expect(replay.currentRevisionId).toBe(restored.currentRevisionId);
    expect(replay.snapshot.id).toBe(restored.snapshot.id);
    expect(fx.svc.revisions.list().total).toBe(revCount);
    void p2v1;
    fx.svc.close();
  });

  it('blocks restore atomically on missing credentials, drift, or unmanaged preflight collisions', async () => {
    const fx = setup([P1]);
    fx.svc.vault.setCredential({ name: 'KEY', value: 'secret', scope: 'global' });
    const ctx = fx.svc.library.createItem({
      category: 'context',
      slug: 'ctx',
      displayName: 'Ctx',
      body: 'v1 {{secret:KEY}}',
    });
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: ctx.id, enabled: true });
    const v1 = await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'block-v1' });
    fx.svc.library.updateItem(ctx.id, { expectedToken: fx.svc.library.getItem(ctx.id).token, body: 'v2 {{secret:KEY}}' });
    await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'block-v2' });
    const currentBefore = fx.svc.projects.getState(P1);
    const liveBefore = readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8');
    const snapshotsBefore = fx.svc.applyEngine.listSnapshots(P1).total;
    // Missing credential names the key and leaves Current/files unchanged
    fx.svc.vault.deleteCredential({ name: 'KEY', scope: 'global' });
    const revisionsBefore = fx.svc.revisions.list().total;
    await expect(
      fx.svc.applyEngine.restoreProject(P1, v1.snapshot.id, { idempotencyKey: 'missing-key' }),
    ).rejects.toMatchObject({ code: 'secret_missing', details: { missing: ['KEY'] } });
    expect(fx.svc.projects.getState(P1)).toMatchObject({ token: currentBefore.token, current: currentBefore.current });
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe(liveBefore);
    expect(fx.svc.revisions.list().total).toBe(revisionsBefore);
    expect(fx.svc.applyEngine.listSnapshots(P1).total).toBe(snapshotsBefore);
    expect(fx.svc.applyEngine.listOperations(P1).operations[0]).toMatchObject({ kind: 'restore', status: 'blocked', errorCode: 'secret_missing' });
    // Drift also blocks restore without touching target/Current
    fx.svc.vault.setCredential({ name: 'KEY', value: 'secret', scope: 'global' });
    writeFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'external drift');
    await expect(
      fx.svc.applyEngine.restoreProject(P1, v1.snapshot.id, { idempotencyKey: 'drifted' }),
    ).rejects.toMatchObject({ code: 'drift_detected' });
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('external drift');
    expect(fx.svc.projects.getState(P1).current).toEqual(currentBefore.current);
    // Unmanaged collision preflight failure leaves Current/live unchanged
    // First restore the drift via overwrite, then apply an empty Current so old context path is free.
    const drift = fx.svc.applyEngine.detectDrift(P1);
    await fx.svc.applyEngine.resolveDriftProject(P1, {
      action: 'overwrite',
      paths: drift.paths,
      idempotencyKey: 'clear-drift',
    });
    const token = fx.svc.projects.getState(P1).token;
    fx.svc.projects.toggleItem(P1, { expectedToken: token, itemId: ctx.id, enabled: false });
    await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'empty-apply' });
    mkdirSync(join(fx.target(P1), 'context'), { recursive: true });
    writeFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'manual unmanaged');
    const beforeToken = fx.svc.projects.getState(P1).token;
    await expect(
      fx.svc.applyEngine.restoreProject(P1, v1.snapshot.id, { idempotencyKey: 'collision' }),
    ).rejects.toMatchObject({ code: 'unmanaged_collision' });
    expect(fx.svc.projects.getState(P1).token).toBe(beforeToken);
    expect(fx.svc.projects.getState(P1).current.refs).toEqual([]);
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('manual unmanaged');
    fx.svc.close();
  });

  it('keeps restored pinned Current after post-preflight I/O failure and recovers the target on restart', async () => {
    const fx = setup([P1]);
    fx.svc.vault.setCredential({ name: 'KEY', value: 'secret-one', scope: 'global' });
    const ctx = fx.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'v1 {{secret:KEY}}' });
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: ctx.id, enabled: true });
    const v1 = await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'io-v1' });
    fx.svc.library.updateItem(ctx.id, { expectedToken: fx.svc.library.getItem(ctx.id).token, body: 'v2 {{secret:KEY}}' });
    await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'io-v2' });
    // Crash at commit point during restore
    const crashingMaterializer = new Materializer(fx.svc.database, fx.svc.resolver, fx.svc.preImages, {
      faultInjector: (stage) => {
        if (stage === 'afterCommitPoint') throw new SimulatedCrash(stage);
      },
    });
    const crashingEngine = engineWith(fx.svc, crashingMaterializer);
    await expect(
      crashingEngine.restoreProject(P1, v1.snapshot.id, { idempotencyKey: 'io-restore' }),
    ).rejects.toBeInstanceOf(SimulatedCrash);
    // Current remains restored and pinned; apply did not report success.
    const stateAfterCrash = fx.svc.projects.getState(P1);
    expect(stateAfterCrash.pinnedCount).toBe(1);
    expect(stateAfterCrash.refStates[0]?.pinned).toBe(true);
    expect(fx.svc.applyEngine.listOperations(P1).operations[0]).toMatchObject({ kind: 'restore', status: 'failed', snapshotId: null });
    // Restart recovery rolls target forward to the restored pinned desired files.
    const fresh = new Materializer(fx.svc.database, fx.svc.resolver, fx.svc.preImages);
    expect(await fresh.recoverProject(P1)).toMatchObject({ recovered: true, action: 'rolled_forward' });
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('v1 secret-one');
    expect(fx.svc.projects.getState(P1).pinnedCount).toBe(1);
    // Retry restore succeeds and records a truthful success snapshot/revision.
    const retry = await fx.svc.applyEngine.restoreProject(P1, v1.snapshot.id, { idempotencyKey: 'io-restore-retry' });
    expect(retry.replayed).toBe(false);
    expect(retry.snapshot.trigger).toBe('restore');
    expect(fx.svc.applyEngine.getStatus(P1).state).toBe('applied');
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('v1 secret-one');
    fx.svc.close();
  });
});
