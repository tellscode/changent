import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerConfig } from '../src/config.js';
import { createServices, type AppServices } from '../src/services.js';
import { sha256Hex } from '../src/compiler.js';
import { Materializer, SimulatedCrash } from '../src/materializer.js';
import { ApplyEngine } from '../src/apply-engine.js';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const EXT_SENTINEL = 'SENTINEL-EXTERNAL-DRIFT-CONTENT';
const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function setup(ids: string[] = [P1, P2]) {
  const dir = mkdtempSync(join(tmpdir(), 'changent-drift-'));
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
  writeFileSync(keyPath, Buffer.alloc(32, 21), { mode: 0o600 });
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

function createSkill(svc: AppServices, slug = 'demo') {
  const files = [
    { path: 'SKILL.md', content: `---\nname: ${slug}\ndescription: Demo\n---\nSkill body` },
    { path: 'notes.txt', content: 'notes' },
  ].map((f) => {
    const data = Buffer.from(f.content, 'utf8');
    const blob = svc.blobs.put(data);
    return { path: f.path, hash: blob.hash, size: data.length, mode: 0o644, executable: false, binary: false };
  });
  const meta = { name: slug, description: 'Demo' };
  return svc.library.createPreparedItem({
    category: 'skill',
    slug,
    displayName: 'Demo Skill',
    contentHash: sha256Hex(JSON.stringify({ metadata: meta, files })),
    metadata: {
      category: 'skill',
      displayName: 'Demo Skill',
      provenance: { source: 'authored', importedAt: new Date().toISOString() },
      skillMeta: meta,
      skillFiles: files,
    },
    provenance: { source: 'authored', importedAt: new Date().toISOString() },
  });
}

function scanFor(root: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      const st = lstatSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (!st.isSymbolicLink() && readFileSync(abs).includes(Buffer.from(needle))) hits.push(abs);
    }
  };
  walk(root);
  return hits;
}

describe('drift detection and guarded resolution', () => {
  it('detects each drift kind, ignores unmanaged paths, and detects added files only in managed skill trees', async () => {
    const fx = setup([P1]);
    const ctx = fx.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'original' });
    const skill = createSkill(fx.svc);
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: ctx.id, enabled: true });
    fx.svc.projects.toggleItem(P1, {
      expectedToken: fx.svc.projects.getState(P1).token,
      itemId: skill.id,
      enabled: true,
    });
    await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'd-init' });
    expect(fx.svc.applyEngine.detectDrift(P1)).toMatchObject({ drifted: false, paths: [] });
    // Unmanaged root file and unmanaged file in context namespace are not drift.
    writeFileSync(join(fx.target(P1), 'unmanaged.txt'), 'u');
    writeFileSync(join(fx.target(P1), 'context', 'manual.md'), 'm');
    writeFileSync(join(fx.target(P1), 'skills', 'manual.txt'), 'm');
    expect(fx.svc.applyEngine.detectDrift(P1).drifted).toBe(false);
    // Added file inside a managed skill directory is drift.
    writeFileSync(join(fx.target(P1), 'skills', 'demo', 'extra.txt'), 'added');
    let report = fx.svc.applyEngine.detectDrift(P1);
    expect(report.paths).toEqual(['skills/demo/extra.txt']);
    expect(report.entries[0]).toMatchObject({ kind: 'added', hasPreimage: true });
    rmSync(join(fx.target(P1), 'skills', 'demo', 'extra.txt'));
    expect(fx.svc.applyEngine.detectDrift(P1).drifted).toBe(false);
    // Content modified
    writeFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'external change');
    report = fx.svc.applyEngine.detectDrift(P1);
    expect(report.entries).toContainEqual(
      expect.objectContaining({ path: 'context/ctx.md', kind: 'modified', hasPreimage: true }),
    );
    // Mode changed (restore content first)
    writeFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'original');
    chmodSync(join(fx.target(P1), 'context', 'ctx.md'), 0o640);
    report = fx.svc.applyEngine.detectDrift(P1);
    expect(report.entries).toContainEqual(
      expect.objectContaining({ path: 'context/ctx.md', kind: 'mode_changed', expectedMode: 0o644, actualMode: 0o640 }),
    );
    chmodSync(join(fx.target(P1), 'context', 'ctx.md'), 0o644);
    // Missing file
    rmSync(join(fx.target(P1), 'context', 'ctx.md'));
    report = fx.svc.applyEngine.detectDrift(P1);
    expect(report.entries).toContainEqual(
      expect.objectContaining({ path: 'context/ctx.md', kind: 'missing', hasPreimage: false, managedKind: 'file' }),
    );
    expect(fx.svc.applyEngine.getStatus(P1)).toMatchObject({ state: 'drifted', code: 'drift_detected' });
    // Symlink drift
    const outsideFile = join(fx.dir, 'outside-target.txt');
    writeFileSync(outsideFile, 'outside');
    mkdirSync(join(fx.target(P1), 'context'), { recursive: true });
    writeFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'back');
    rmSync(join(fx.target(P1), 'context', 'ctx.md'));
    symlinkSync(outsideFile, join(fx.target(P1), 'context', 'ctx.md'));
    report = fx.svc.applyEngine.detectDrift(P1);
    expect(report.entries).toContainEqual(
      expect.objectContaining({ path: 'context/ctx.md', kind: 'symlink', hasPreimage: false }),
    );
    // Type changed (managed file replaced by directory)
    rmSync(join(fx.target(P1), 'context', 'ctx.md'));
    mkdirSync(join(fx.target(P1), 'context', 'ctx.md'));
    writeFileSync(join(fx.target(P1), 'context', 'ctx.md', 'inside'), 'inside');
    report = fx.svc.applyEngine.detectDrift(P1);
    expect(report.entries).toContainEqual(
      expect.objectContaining({ path: 'context/ctx.md', kind: 'type_changed', managedKind: 'file' }),
    );
    // Missing managed skill directory yields missing drift entries for its files.
    rmSync(join(fx.target(P1), 'skills', 'demo'), { recursive: true, force: true });
    report = fx.svc.applyEngine.detectDrift(P1);
    expect(report.entries.some((e) => e.path === 'skills/demo/SKILL.md' && e.kind === 'missing')).toBe(true);
    fx.svc.close();
  });

  it('blocks explicit applies and pauses auto-apply on drift while other projects keep applying', async () => {
    const fx = setup([P1, P2]);
    const itemA = fx.svc.library.createItem({ category: 'context', slug: 'a', displayName: 'A', body: 'A v1' });
    const itemB = fx.svc.library.createItem({ category: 'context', slug: 'b', displayName: 'B', body: 'B v1' });
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: itemA.id, enabled: true });
    fx.svc.projects.toggleItem(P2, { expectedToken: 'rev:0', itemId: itemB.id, enabled: true });
    fx.svc.projects.setAutoApply(P1, { expectedToken: fx.svc.projects.getState(P1).token, autoApply: true });
    fx.svc.projects.setAutoApply(P2, { expectedToken: fx.svc.projects.getState(P2).token, autoApply: true });
    await fx.svc.applyEngine.waitForIdle();
    // External drift in P1
    writeFileSync(join(fx.target(P1), 'context', 'a.md'), EXT_SENTINEL);
    expect(fx.svc.applyEngine.getStatus(P1).state).toBe('drifted');
    expect(fx.svc.applyEngine.getStatus(P2).state).toBe('applied');
    const beforeOps = fx.svc.applyEngine.listOperations(P1).total;
    await expect(fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'explicit-drift' })).rejects.toMatchObject({
      code: 'drift_detected',
    });
    expect(fx.svc.applyEngine.listOperations(P1).operations[0]).toMatchObject({ status: 'blocked', errorCode: 'drift_detected' });
    expect(readFileSync(join(fx.target(P1), 'context', 'a.md'), 'utf8')).toBe(EXT_SENTINEL);
    // Auto-apply trigger on drifted P1 is blocked/paused; P2 continues independently
    const latestA = fx.svc.library.getItem(itemA.id);
    fx.svc.library.updateItem(itemA.id, { expectedToken: latestA.token, body: 'A v2' });
    const latestB = fx.svc.library.getItem(itemB.id);
    fx.svc.library.updateItem(itemB.id, { expectedToken: latestB.token, body: 'B v2' });
    await fx.svc.applyEngine.waitForIdle();
    expect(readFileSync(join(fx.target(P1), 'context', 'a.md'), 'utf8')).toBe(EXT_SENTINEL);
    expect(fx.svc.applyEngine.listOperations(P1).total).toBe(beforeOps + 2);
    expect(fx.svc.applyEngine.listOperations(P1).operations[0]).toMatchObject({ errorCode: 'drift_detected' });
    expect(readFileSync(join(fx.target(P2), 'context', 'b.md'), 'utf8')).toBe('B v2');
    expect(fx.svc.applyEngine.getStatus(P2).state).toBe('applied');
    fx.svc.close();
  });

  it('resolves overwrite with path confirmation, encrypted pre-images, symlink refusal, and resumes auto-apply', async () => {
    const fx = setup([P1]);
    fx.svc.vault.setCredential({ name: 'KEY', value: 'secret-value', scope: 'global' });
    const ctx = fx.svc.library.createItem({
      category: 'context',
      slug: 'ctx',
      displayName: 'Ctx',
      body: 'Desired {{secret:KEY}}',
    });
    const ag = fx.svc.library.createItem({
      category: 'agent',
      slug: 'helper',
      displayName: 'Helper',
      content: '---\ndescription: Helper\n---\nAgent body',
    });
    const skill = createSkill(fx.svc);
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: ctx.id, enabled: true });
    fx.svc.projects.toggleItem(P1, { expectedToken: fx.svc.projects.getState(P1).token, itemId: ag.id, enabled: true });
    fx.svc.projects.toggleItem(P1, { expectedToken: fx.svc.projects.getState(P1).token, itemId: skill.id, enabled: true });
    fx.svc.projects.setAutoApply(P1, { expectedToken: fx.svc.projects.getState(P1).token, autoApply: true });
    await fx.svc.applyEngine.waitForIdle();
    // Create several drift kinds at once
    writeFileSync(join(fx.target(P1), 'context', 'ctx.md'), `External ${EXT_SENTINEL}`);
    writeFileSync(join(fx.target(P1), 'skills', 'demo', 'added.txt'), `Added ${EXT_SENTINEL}`);
    const outside = join(fx.dir, 'outside.txt');
    writeFileSync(outside, 'outside destination');
    rmSync(join(fx.target(P1), 'agents', 'helper.md'));
    symlinkSync(outside, join(fx.target(P1), 'agents', 'helper.md'));
    const drift = fx.svc.applyEngine.detectDrift(P1);
    expect(drift.paths).toEqual(expect.arrayContaining(['context/ctx.md', 'skills/demo/added.txt', 'agents/helper.md']));
    // Wrong confirmation paths reject and leave target untouched
    await expect(
      fx.svc.applyEngine.resolveDriftProject(P1, {
        action: 'overwrite',
        paths: ['context/ctx.md'],
        idempotencyKey: 'wrong-paths',
      }),
    ).rejects.toMatchObject({ code: 'drift_detected' });
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe(`External ${EXT_SENTINEL}`);
    expect(lstatSync(join(fx.target(P1), 'agents', 'helper.md')).isSymbolicLink()).toBe(true);
    // Correct paths overwrite: captures encrypted preimages, removes added files/symlinks without following
    const result = await fx.svc.applyEngine.resolveDriftProject(P1, {
      action: 'overwrite',
      paths: drift.paths,
      idempotencyKey: 'overwrite-ok',
    });
    expect(result.action).toBe('overwrite');
    expect(result.drift.drifted).toBe(false);
    expect(result.preimages.map((p) => p.path).sort()).toEqual(['context/ctx.md', 'skills/demo/added.txt']);
    expect(result.snapshotId).toBeTruthy();
    expect(result.revisionId).toBeTruthy();
    expect(JSON.stringify(result)).not.toContain(EXT_SENTINEL);
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('Desired secret-value');
    expect(existsSync(join(fx.target(P1), 'skills', 'demo', 'added.txt'))).toBe(false);
    expect(lstatSync(join(fx.target(P1), 'agents', 'helper.md')).isFile()).toBe(true);
    expect(readFileSync(join(fx.target(P1), 'agents', 'helper.md'), 'utf8')).toContain('Agent body');
    expect(readFileSync(outside, 'utf8')).toBe('outside destination');
    expect(fx.svc.applyEngine.getStatus(P1).state).toBe('applied');
    // Pre-images decrypt server-side matching external contents, and external sentinel has no plaintext leak elsewhere.
    for (const pre of result.preimages) {
      const meta = fx.svc.preImages.getMetadata(pre.id)!;
      expect(meta.kind).toBe('drift');
      expect(fx.svc.preImages.revealForRestore(pre.id).toString('utf8')).toContain(EXT_SENTINEL);
    }
    expect(scanFor(fx.dataDir, EXT_SENTINEL)).toEqual([]);
    expect(scanFor(fx.target(P1), EXT_SENTINEL)).toEqual([]);
    // Operations and revisions are non-secret and record the resolution.
    const operations = fx.svc.applyEngine.listOperations(P1).operations;
    expect(operations[0]).toMatchObject({ kind: 'drift-resolve', status: 'succeeded', snapshotId: result.snapshotId });
    expect(JSON.stringify(operations)).not.toContain(EXT_SENTINEL);
    const revision = fx.svc.revisions.getBySeq(result.revisionSeq!);
    expect(revision.kind).toBe('drift.resolved');
    expect(JSON.stringify(revision)).not.toContain(EXT_SENTINEL);
    expect(result.snapshotId).toBeTruthy();
    // Auto-apply resumes after resolution with the same auto-apply setting
    const latest = fx.svc.library.getItem(ctx.id);
    fx.svc.library.updateItem(ctx.id, { expectedToken: latest.token, body: 'Desired v2 {{secret:KEY}}' });
    await fx.svc.applyEngine.waitForIdle();
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('Desired v2 secret-value');
    expect(fx.svc.applyEngine.getStatus(P1).state).toBe('applied');
    fx.svc.close();
  });

  it('restores the last applied file set with current credentials, handles missing credentials, and leaves Current untouched', async () => {
    const fx = setup([P1]);
    fx.svc.vault.setCredential({ name: 'KEY', value: 'first-key', scope: 'global' });
    const ctx = fx.svc.library.createItem({
      category: 'context',
      slug: 'ctx',
      displayName: 'Ctx',
      body: 'Applied v1 {{secret:KEY}}',
    });
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: ctx.id, enabled: true });
    await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'restore-init' });
    // Pending Current change to v2 and changed current credential; do not apply.
    fx.svc.library.updateItem(ctx.id, { expectedToken: fx.svc.library.getItem(ctx.id).token, body: 'Pending v2 {{secret:KEY}}' });
    fx.svc.vault.setCredential({ name: 'KEY', value: 'second-key', scope: 'global' });
    // External drift on the applied file
    writeFileSync(join(fx.target(P1), 'context', 'ctx.md'), `External ${EXT_SENTINEL}`);
    const currentState = fx.svc.projects.getState(P1);
    const drift = fx.svc.applyEngine.detectDrift(P1);
    const restored = await fx.svc.applyEngine.resolveDriftProject(P1, {
      action: 'restore_last_applied',
      paths: drift.paths,
      idempotencyKey: 'restore-last',
    });
    // Live files rebuilt from logical v1 template with *current* credential value, not pending Current.
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('Applied v1 second-key');
    expect(restored.drift.drifted).toBe(false);
    expect(restored.preimages.map((p) => p.path)).toEqual(['context/ctx.md']);
    expect(fx.svc.projects.getState(P1).current).toEqual(currentState.current);
    expect(fx.svc.projects.getState(P1).token).toBe(currentState.token);
    // Pending Current v2 still differs from the restored applied snapshot.
    expect(fx.svc.applyEngine.getStatus(P1).state).toBe('pending');
    // Missing credential blocks restore_last_applied and leaves drifted target untouched.
    fx.svc.vault.deleteCredential({ name: 'KEY', scope: 'global' });
    // Trigger fresh drift (credential deletion does not auto-apply with auto off); mutate live again to guarantee drift.
    writeFileSync(join(fx.target(P1), 'context', 'ctx.md'), `External ${EXT_SENTINEL}`);
    const drift2 = fx.svc.applyEngine.detectDrift(P1);
    const preimagesBefore = fx.svc.preImages.listMetadata(P1).length;
    await expect(
      fx.svc.applyEngine.resolveDriftProject(P1, {
        action: 'restore_last_applied',
        paths: drift2.paths,
        idempotencyKey: 'restore-missing-cred',
      }),
    ).rejects.toMatchObject({ code: 'secret_missing', details: { missing: ['KEY'] } });
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe(`External ${EXT_SENTINEL}`);
    expect(fx.svc.preImages.listMetadata(P1).length).toBe(preimagesBefore);
    expect(fx.svc.applyEngine.listOperations(P1).operations[0]).toMatchObject({
      kind: 'drift-resolve',
      status: 'blocked',
      errorCode: 'secret_missing',
    });
    fx.svc.close();
  });

  it('cancel/edit leave the target untouched and append an operation record', async () => {
    const fx = setup([P1]);
    const ctx = fx.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'desired' });
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: ctx.id, enabled: true });
    await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'cancel-init' });
    writeFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'external edit');
    const drift = fx.svc.applyEngine.detectDrift(P1);
    const cancelled = await fx.svc.applyEngine.resolveDriftProject(P1, {
      action: 'cancel',
      paths: drift.paths,
      idempotencyKey: 'cancel-op',
    });
    expect(cancelled.action).toBe('cancel');
    expect(cancelled.snapshotId).toBeNull();
    expect(cancelled.drift.drifted).toBe(true);
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('external edit');
    const edited = await fx.svc.applyEngine.resolveDriftProject(P1, {
      action: 'edit',
      paths: drift.paths,
      idempotencyKey: 'edit-op',
    });
    expect(edited.action).toBe('edit');
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('external edit');
    const ops = fx.svc.applyEngine.listOperations(P1).operations;
    expect(ops[0]).toMatchObject({ kind: 'drift-edit', status: 'cancelled' });
    expect(ops[1]).toMatchObject({ kind: 'drift-cancel', status: 'cancelled' });
    fx.svc.close();
  });

  it('recovers a crashed drift resolution without reporting success or leaving staging junk', async () => {
    const fx = setup([P1]);
    const ctx = fx.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'desired' });
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: ctx.id, enabled: true });
    await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'crash-init' });
    writeFileSync(join(fx.target(P1), 'context', 'ctx.md'), `External ${EXT_SENTINEL}`);
    const drift = fx.svc.applyEngine.detectDrift(P1);
    const crashingMaterializer = new Materializer(fx.svc.database, fx.svc.resolver, fx.svc.preImages, {
      faultInjector: (stage) => {
        if (stage === 'afterCommitPoint') throw new SimulatedCrash(stage);
      },
    });
    const crashingEngine = new ApplyEngine({
      database: fx.svc.database,
      projects: fx.svc.projects,
      compiler: fx.svc.compiler,
      materializer: crashingMaterializer,
      revisions: fx.svc.revisions,
      blobs: fx.svc.blobs,
      resolver: fx.svc.resolver,
      preImages: fx.svc.preImages,
      secretResolver: fx.svc.secretResolver,
    });
    await expect(
      crashingEngine.resolveDriftProject(P1, {
        action: 'overwrite',
        paths: drift.paths,
        idempotencyKey: 'crash-resolve',
      }),
    ).rejects.toBeInstanceOf(SimulatedCrash);
    expect(fx.svc.applyEngine.listOperations(P1).operations[0]).toMatchObject({
      kind: 'drift-resolve',
      status: 'failed',
      snapshotId: null,
    });
    // Restart recovery converges the target; no staging/backup remains; drift clears.
    const freshMaterializer = new Materializer(fx.svc.database, fx.svc.resolver, fx.svc.preImages);
    const recovered = await freshMaterializer.recoverProject(P1);
    expect(recovered).toMatchObject({ recovered: true, action: 'rolled_forward' });
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('desired');
    expect(readdirSync(fx.target(P1)).filter((n) => n.startsWith('.changent-'))).toEqual([]);
    expect(fx.svc.applyEngine.detectDrift(P1).drifted).toBe(false);
    // History still only records the failed attempt; explicit retry succeeds truthfully.
    const retry = await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'crash-retry' });
    expect(retry.replayed).toBe(false);
    expect(fx.svc.applyEngine.getStatus(P1).state).toBe('applied');
    expect(scanFor(fx.dataDir, EXT_SENTINEL)).toEqual([]);
    expect(scanFor(fx.target(P1), EXT_SENTINEL)).toEqual([]);
    fx.svc.close();
  });
});
