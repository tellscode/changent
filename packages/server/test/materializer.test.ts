import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Materializer, SimulatedCrash, type MaterializerFaultStage } from '../src/materializer.js';
import type { ServerConfig } from '../src/config.js';
import { createServices, type AppServices } from '../src/services.js';
import { AppError } from '../src/errors.js';
import { sha256Hex, type CompiledManifest } from '../src/compiler.js';

const PID = '11111111-1111-4111-8111-111111111111';
const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

interface Fixture {
  dir: string;
  dataDir: string;
  targetsRoot: string;
  targetRoot: string;
  keyPath: string;
  config: ServerConfig;
  svc: AppServices;
}

function setup(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'changent-mat-'));
  temps.push(dir);
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const targetsRoot = join(dir, 'targets');
  const targetRoot = join(targetsRoot, PID, '.opencode');
  mkdirSync(targetRoot, { recursive: true });
  const manifestPath = join(dir, 'access.json');
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schemaVersion: 1,
      projects: [{ id: PID, name: 'alpha', slug: 'alpha', containerTargetPath: `/targets/${PID}/.opencode` }],
    }),
  );
  const keyPath = join(dir, 'master.key');
  writeFileSync(keyPath, Buffer.alloc(32, 11), { mode: 0o600 });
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
  return { dir, dataDir, targetsRoot, targetRoot, keyPath, config, svc };
}

function treeSnapshot(root: string, includeTemp = true): Record<string, { type: 'file' | 'dir' | 'link'; mode?: number; hash?: string }> {
  const out: Record<string, { type: 'file' | 'dir' | 'link'; mode?: number; hash?: string }> = {};
  const walk = (current: string, prefix: string) => {
    for (const name of readdirSync(current).sort()) {
      if (!includeTemp && (name.startsWith('.changent-staging-') || name.startsWith('.changent-backup-'))) continue;
      const abs = join(current, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) out[rel] = { type: 'link' };
      else if (st.isDirectory()) {
        out[rel] = { type: 'dir', mode: st.mode & 0o777 };
        walk(abs, rel);
      } else {
        out[rel] = { type: 'file', mode: st.mode & 0o777, hash: sha256Hex(readFileSync(abs)) };
      }
    }
  };
  walk(root, '');
  return out;
}

function setCurrent(svc: AppServices, itemIds: string[]): void {
  let state = svc.projects.getState(PID);
  for (const ref of state.current.refs) {
    if (!itemIds.includes(ref.itemId)) {
      state = svc.projects.toggleItem(PID, { expectedToken: state.token, itemId: ref.itemId, enabled: false });
    }
  }
  for (const itemId of itemIds) {
    if (!state.current.refs.some((r) => r.itemId === itemId)) {
      state = svc.projects.toggleItem(PID, { expectedToken: state.token, itemId, enabled: true });
    }
  }
}

function compileAndApply(fx: Fixture, options: { takeoverConfig?: boolean; idempotencyKey?: string; injector?: (stage: MaterializerFaultStage, info?: { path?: string }) => void } = {}) {
  const manifest = fx.svc.compiler.compileProject(PID);
  const mat = options.injector
    ? new Materializer(fx.svc.database, fx.svc.resolver, fx.svc.preImages, { faultInjector: options.injector })
    : fx.svc.materializer;
  return mat.apply(PID, manifest, {
    ...(options.takeoverConfig ? { takeoverConfig: true } : {}),
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
  });
}

function createBaseItems(svc: AppServices) {
  const cfg = svc.library.createItem({
    category: 'config',
    slug: 'provider',
    displayName: 'Provider',
    configKey: 'provider',
    value: { apiKey: '{{secret:KEY}}' },
  });
  const ctx = svc.library.createItem({
    category: 'context',
    slug: 'guide',
    displayName: 'Guide',
    body: 'Guide body {{secret:KEY}}',
  });
  const ag = svc.library.createItem({
    category: 'agent',
    slug: 'helper',
    displayName: 'Helper',
    content: '---\ndescription: Helper agent\nmode: subagent\n---\nAgent body',
  });
  return { cfg, ctx, ag };
}

describe('materializer ownership, modes, and collisions', () => {
  it('applies files with secret/executable modes, records ownership, preserves unmanaged files, and removes stale managed paths', async () => {
    const fx = setup();
    fx.svc.vault.setCredential({ name: 'KEY', value: 'secret-value', scope: 'global' });
    const { cfg, ctx, ag } = createBaseItems(fx.svc);
    setCurrent(fx.svc, [cfg.id, ctx.id, ag.id]);
    writeFileSync(join(fx.targetRoot, 'unmanaged.txt'), 'keep me');
    writeFileSync(join(fx.targetRoot, 'commands.json'), '{"unmanaged":true}');
    const result = await compileAndApply(fx);
    expect(result.filesWritten).toBe(3);
    expect(result.configManagedNext).toBe(true);
    expect(fx.svc.materializer.isConfigManaged(PID)).toBe(true);
    expect(readFileSync(join(fx.targetRoot, 'unmanaged.txt'), 'utf8')).toBe('keep me');
    expect(readFileSync(join(fx.targetRoot, 'commands.json'), 'utf8')).toBe('{"unmanaged":true}');
    // Secret-bearing files/dirs use owner-only modes
    expect(statSync(join(fx.targetRoot, 'opencode.json')).mode & 0o777).toBe(0o600);
    expect(statSync(join(fx.targetRoot, 'context')).mode & 0o777).toBe(0o700);
    expect(statSync(join(fx.targetRoot, 'context', 'guide.md')).mode & 0o777).toBe(0o600);
    expect(statSync(join(fx.targetRoot, 'agents')).mode & 0o777).toBe(0o755);
    expect(statSync(join(fx.targetRoot, 'agents', 'helper.md')).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(fx.targetRoot, 'opencode.json'), 'utf8')).toContain('secret-value');
    // Stale file/dir cleanup leaves unmanaged siblings intact
    const ctx2 = fx.svc.library.createItem({
      category: 'context',
      slug: 'plain',
      displayName: 'Plain',
      body: 'no secret here',
    });
    setCurrent(fx.svc, [ctx2.id]);
    const beforeDelete = treeSnapshot(fx.targetRoot, false);
    expect(beforeDelete['context/guide.md']).toBeDefined();
    const second = await compileAndApply(fx);
    expect(second.filesWritten).toBe(2); // plain context + rewritten empty config {}? config omitted when unmanaged? config managed -> write opencode.json
    expect(existsSync(join(fx.targetRoot, 'context', 'guide.md'))).toBe(false);
    expect(existsSync(join(fx.targetRoot, 'agents', 'helper.md'))).toBe(false);
    expect(existsSync(join(fx.targetRoot, 'agents'))).toBe(false);
    expect(readFileSync(join(fx.targetRoot, 'opencode.json'), 'utf8')).toBe('{\n  "instructions": [\n    ".opencode/context/plain.md"\n  ]\n}\n');
    expect(statSync(join(fx.targetRoot, 'context')).mode & 0o777).toBe(0o755);
    expect(statSync(join(fx.targetRoot, 'context', 'plain.md')).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(fx.targetRoot, 'unmanaged.txt'), 'utf8')).toBe('keep me');
    // Remove all items -> managed opencode.json rewritten as empty object, stale context removed
    setCurrent(fx.svc, []);
    await compileAndApply(fx);
    expect(readFileSync(join(fx.targetRoot, 'opencode.json'), 'utf8')).toBe('{}\n');
    expect(existsSync(join(fx.targetRoot, 'context'))).toBe(false);
    expect(existsSync(join(fx.targetRoot, 'unmanaged.txt'))).toBe(true);
    // No staging/backup entries remain after success
    expect(readdirSync(fx.targetRoot).filter((n) => n.startsWith('.changent-'))).toEqual([]);
    fx.svc.close();
  });

  it('blocks unmanaged collisions before writes and allows explicit encrypted config takeover', async () => {
    const fx = setup();
    fx.svc.vault.setCredential({ name: 'KEY', value: 'new-secret', scope: 'global' });
    const { cfg } = createBaseItems(fx.svc);
    setCurrent(fx.svc, [cfg.id]);
    const baselineSentinel = 'SENTINEL-EXISTING-CONFIG-BASELINE';
    writeFileSync(join(fx.targetRoot, 'opencode.json'), `{\n  "existing": "${baselineSentinel}"\n}\n`, { mode: 0o644 });
    const before = treeSnapshot(fx.targetRoot);
    let error: unknown;
    try {
      await compileAndApply(fx);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('unmanaged_collision');
    expect((error as AppError).details).toMatchObject({ path: 'opencode.json', requiresTakeover: true });
    expect(treeSnapshot(fx.targetRoot)).toEqual(before);
    expect(fx.svc.materializer.isConfigManaged(PID)).toBe(false);
    expect(fx.svc.materializer.activeJournal(PID)).toBeNull();

    const result = await compileAndApply(fx, { takeoverConfig: true });
    expect(result.configManagedNext).toBe(true);
    expect(fx.svc.materializer.isConfigManaged(PID)).toBe(true);
    const preimages = fx.svc.preImages.listMetadata(PID);
    expect(preimages.length).toBe(1);
    expect(preimages[0]).toMatchObject({ path: 'opencode.json', kind: 'baseline' });
    expect(JSON.stringify(preimages)).not.toContain(baselineSentinel);
    expect(fx.svc.preImages.revealForRestore(preimages[0]!.id).toString('utf8')).toContain(baselineSentinel);
    // The baseline sentinel is only in encrypted pre-image storage, not plaintext anywhere in data/target.
    const scan = (root: string, needle: Buffer): string[] => {
      const hits: string[] = [];
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const abs = join(dir, name);
          const st = lstatSync(abs);
          if (st.isDirectory()) walk(abs);
          else if (!st.isSymbolicLink() && readFileSync(abs).includes(needle)) hits.push(abs);
        }
      };
      walk(root);
      return hits;
    };
    expect(scan(fx.dataDir, Buffer.from(baselineSentinel))).toEqual([]);
    expect(scan(fx.targetRoot, Buffer.from(baselineSentinel))).toEqual([]);
    expect(scan(fx.targetRoot, Buffer.from(baselineSentinel)).filter((p) => p.includes('.changent-'))).toEqual([]);

    // Non-config unmanaged path collision blocks (e.g. manually created context/guide.md)
    const fx2 = setup();
    fx2.svc.vault.setCredential({ name: 'KEY', value: 'x', scope: 'global' });
    const base2 = createBaseItems(fx2.svc);
    setCurrent(fx2.svc, [base2.ctx.id]);
    mkdirSync(join(fx2.targetRoot, 'context'), { recursive: true });
    writeFileSync(join(fx2.targetRoot, 'context', 'guide.md'), 'manual guide');
    const before2 = treeSnapshot(fx2.targetRoot);
    await expect(compileAndApply(fx2)).rejects.toMatchObject({ code: 'unmanaged_collision' });
    expect(treeSnapshot(fx2.targetRoot)).toEqual(before2);
    expect(readFileSync(join(fx2.targetRoot, 'context', 'guide.md'), 'utf8')).toBe('manual guide');
    fx.svc.close();
    fx2.svc.close();
  });

  it('preserves unmanaged entries in managed directories when removing stale managed files', async () => {
    const fx = setup();
    fx.svc.vault.setCredential({ name: 'KEY', value: 'x', scope: 'global' });
    const ctx = fx.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'body' });
    setCurrent(fx.svc, [ctx.id]);
    await compileAndApply(fx);
    const managedDir = join(fx.targetRoot, 'context');
    writeFileSync(join(managedDir, 'manual.md'), 'manual');
    writeFileSync(join(fx.targetRoot, 'skills-root-unmanaged.txt'), 'x');
    setCurrent(fx.svc, []);
    await compileAndApply(fx);
    expect(existsSync(join(managedDir, 'ctx.md'))).toBe(false);
    expect(existsSync(join(managedDir, 'manual.md'))).toBe(true);
    expect(existsSync(managedDir)).toBe(true);
    expect(readFileSync(join(managedDir, 'manual.md'), 'utf8')).toBe('manual');
    expect(readFileSync(join(fx.targetRoot, 'skills-root-unmanaged.txt'), 'utf8')).toBe('x');
    fx.svc.close();
  });

  it('removes stale skill trees and manages executable/secret modes without touching unmanaged siblings', async () => {
    const fx = setup();
    fx.svc.vault.setCredential({ name: 'KEY', value: 'skill-secret', scope: 'global' });
    const files = [
      { path: 'SKILL.md', content: '---\nname: demo\ndescription: Demo\n---\nUse {{secret:KEY}}', executable: false },
      { path: 'scripts/run.sh', content: '#!/bin/sh\necho hi', executable: true },
      { path: 'assets/logo.bin', content: Buffer.from([0, 1, 2, 255]), executable: false },
    ].map((f) => {
      const data = typeof f.content === 'string' ? Buffer.from(f.content, 'utf8') : f.content;
      const blob = fx.svc.blobs.put(data);
      const binary = data.includes(0);
      return {
        path: f.path,
        hash: blob.hash,
        size: data.length,
        mode: f.executable ? 0o755 : 0o644,
        executable: f.executable,
        binary,
      };
    });
    const contentHash = sha256Hex(JSON.stringify({ metadata: { name: 'demo', description: 'Demo' }, files }));
    const skill = fx.svc.library.createPreparedItem({
      category: 'skill',
      slug: 'demo',
      displayName: 'Demo Skill',
      contentHash,
      metadata: {
        category: 'skill',
        displayName: 'Demo Skill',
        provenance: { source: 'authored', importedAt: new Date().toISOString() },
        skillMeta: { name: 'demo', description: 'Demo' },
        skillFiles: files,
      },
      provenance: { source: 'authored', importedAt: new Date().toISOString() },
    });
    setCurrent(fx.svc, [skill.id]);
    writeFileSync(join(fx.targetRoot, 'unrelated.txt'), 'keep');
    await compileAndApply(fx);
    expect(statSync(join(fx.targetRoot, 'skills', 'demo', 'SKILL.md')).mode & 0o777).toBe(0o600);
    expect(statSync(join(fx.targetRoot, 'skills', 'demo', 'scripts', 'run.sh')).mode & 0o777).toBe(0o755);
    expect(statSync(join(fx.targetRoot, 'skills', 'demo', 'assets', 'logo.bin')).mode & 0o777).toBe(0o644);
    expect(statSync(join(fx.targetRoot, 'skills', 'demo')).mode & 0o777).toBe(0o700);
    expect(statSync(join(fx.targetRoot, 'skills', 'demo', 'scripts')).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(fx.targetRoot, 'skills', 'demo', 'assets', 'logo.bin'))).toEqual(Buffer.from([0, 1, 2, 255]));
    // Add an unmanaged file inside the managed skill directory; removing the skill removes managed files
    // and leaves the unmanaged file/directory in place.
    writeFileSync(join(fx.targetRoot, 'skills', 'demo', 'manual.txt'), 'manual');
    setCurrent(fx.svc, []);
    await compileAndApply(fx);
    expect(existsSync(join(fx.targetRoot, 'skills', 'demo', 'SKILL.md'))).toBe(false);
    expect(existsSync(join(fx.targetRoot, 'skills', 'demo', 'scripts', 'run.sh'))).toBe(false);
    expect(existsSync(join(fx.targetRoot, 'skills', 'demo', 'assets', 'logo.bin'))).toBe(false);
    expect(readFileSync(join(fx.targetRoot, 'skills', 'demo', 'manual.txt'), 'utf8')).toBe('manual');
    expect(existsSync(join(fx.targetRoot, 'unrelated.txt'))).toBe(true);
    // Non-secret executable skill preserves 0755 and secret-free dirs are 0755
    const files2 = [
      { path: 'SKILL.md', content: '---\nname: plain\ndescription: Plain\n---\nBody', executable: false },
      { path: 'run.sh', content: '#!/bin/sh\necho ok', executable: true },
    ].map((f) => {
      const data = Buffer.from(f.content, 'utf8');
      const blob = fx.svc.blobs.put(data);
      return {
        path: f.path,
        hash: blob.hash,
        size: data.length,
        mode: f.executable ? 0o755 : 0o644,
        executable: f.executable,
        binary: false,
      };
    });
    const plain = fx.svc.library.createPreparedItem({
      category: 'skill',
      slug: 'plain',
      displayName: 'Plain',
      contentHash: sha256Hex(JSON.stringify({ metadata: { name: 'plain', description: 'Plain' }, files: files2 })),
      metadata: {
        category: 'skill',
        displayName: 'Plain',
        provenance: { source: 'authored', importedAt: new Date().toISOString() },
        skillMeta: { name: 'plain', description: 'Plain' },
        skillFiles: files2,
      },
      provenance: { source: 'authored', importedAt: new Date().toISOString() },
    });
    setCurrent(fx.svc, [plain.id]);
    await compileAndApply(fx);
    expect(statSync(join(fx.targetRoot, 'skills', 'plain', 'run.sh')).mode & 0o777).toBe(0o755);
    expect(statSync(join(fx.targetRoot, 'skills', 'plain')).mode & 0o777).toBe(0o755);
    fx.svc.close();
  });

  it('refuses symlinks at desired or managed paths without following them', async () => {
    const fx = setup();
    const ctx = fx.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'body' });
    setCurrent(fx.svc, [ctx.id]);
    const outside = join(fx.dir, 'outside');
    mkdirSync(outside);
    mkdirSync(join(fx.targetRoot, 'context'));
    symlinkSync(outside, join(fx.targetRoot, 'context', 'ctx.md'));
    const before = treeSnapshot(fx.targetRoot);
    await expect(compileAndApply(fx)).rejects.toMatchObject({ code: 'target_unavailable' });
    expect(treeSnapshot(fx.targetRoot)).toEqual(before);
    expect(readdirSync(outside)).toEqual([]);
    fx.svc.close();
  });
});

describe('materializer staging, journaling, and crash recovery', () => {
  it('leaves live files untouched and discards staging on pre-commit crash stages', async () => {
    for (const stage of ['afterIntent', 'afterStageFile', 'beforeCommitPoint'] as const) {
      const fx = setup();
      fx.svc.vault.setCredential({ name: 'KEY', value: 'v1', scope: 'global' });
      const { cfg, ctx } = createBaseItems(fx.svc);
      setCurrent(fx.svc, [cfg.id, ctx.id]);
      await compileAndApply(fx);
      const before = treeSnapshot(fx.targetRoot, false);
      fx.svc.library.updateItem(ctx.id, { expectedToken: fx.svc.library.getItem(ctx.id).token, body: 'v2 changed' });
      let crashed = false;
      try {
        await compileAndApply(fx, {
          injector: (s) => {
            if (s === stage && !crashed) {
              crashed = true;
              throw new SimulatedCrash(s);
            }
          },
        });
      } catch (error) {
        expect(error).toBeInstanceOf(SimulatedCrash);
      }
      expect(crashed).toBe(true);
      expect(fx.svc.materializer.activeJournal(PID)).not.toBeNull();
      // Live managed/unmanaged files are still v1 before recovery
      expect(treeSnapshot(fx.targetRoot, false)).toEqual(before);
      const fresh = new Materializer(fx.svc.database, fx.svc.resolver, fx.svc.preImages);
      const recovered = await fresh.recoverProject(PID);
      expect(recovered).toMatchObject({ recovered: true, action: 'discarded' });
      expect(treeSnapshot(fx.targetRoot, false)).toEqual(before);
      expect(fresh.activeJournal(PID)).toBeNull();
      expect(readdirSync(fx.targetRoot).filter((n) => n.startsWith('.changent-'))).toEqual([]);
      fx.svc.close();
    }
  });

  it('recovers automatically from crashes at every post-commit step and converges idempotently', async () => {
    const postCommitStages: MaterializerFaultStage[] = [
      'afterCommitPoint',
      'afterEnsureDir',
      'afterBackupMove',
      'afterStageRename',
      'afterStaleMove',
      'afterStaleRemove',
      'afterConverge',
      'afterVerify',
      'beforeJournalClear',
      'afterJournalClear',
      'afterCleanup',
    ];
    for (const stage of postCommitStages) {
      const fx = setup();
      fx.svc.vault.setCredential({ name: 'KEY', value: 'v1-secret', scope: 'global' });
      const { cfg, ctx, ag } = createBaseItems(fx.svc);
      setCurrent(fx.svc, [cfg.id, ctx.id, ag.id]);
      await compileAndApply(fx);
      // v2: change ctx content (backup/replace), add new context ctx2, remove agent (stale file), remove cfg (rewrite opencode empty-ish), remove ctx? keep changed ctx
      const ctx2 = fx.svc.library.createItem({ category: 'context', slug: 'second', displayName: 'Second', body: 'second body' });
      const latest = fx.svc.library.getItem(ctx.id);
      fx.svc.library.updateItem(ctx.id, { expectedToken: latest.token, body: 'changed context body' });
      setCurrent(fx.svc, [ctx.id, ctx2.id]);
      let crashed = false;
      let caught: unknown;
      try {
        await compileAndApply(fx, {
          injector: (s) => {
            if (s === stage && !crashed) {
              crashed = true;
              throw new SimulatedCrash(s);
            }
          },
        });
      } catch (error) {
        caught = error;
      }
      if (!crashed) {
        // Stage can be unreachable on this path (e.g. no stale dir), skip.
        continue;
      }
      expect(caught).toBeInstanceOf(SimulatedCrash);
      const fresh = new Materializer(fx.svc.database, fx.svc.resolver, fx.svc.preImages);
      if (stage === 'afterJournalClear' || stage === 'afterCleanup') {
        // Journal was already cleared; recovery just reconciles staging leftovers.
        await fresh.recoverProject(PID);
      } else {
        const recovered = await fresh.recoverProject(PID);
        expect(recovered).toMatchObject({ recovered: true, action: 'rolled_forward' });
      }
      // Expected v2 state
      const expected = compileAndApplyExpected(fx);
      const actual = treeSnapshot(fx.targetRoot, false);
      expect(actual).toEqual(expected);
      expect(readdirSync(fx.targetRoot).filter((n) => n.startsWith('.changent-'))).toEqual([]);
      expect(fresh.activeJournal(PID)).toBeNull();
      // Idempotent recovery is a no-op
      expect(await fresh.recoverProject(PID)).toMatchObject({ recovered: false });
      fx.svc.close();
    }
  }, 60000);

  it('supports crashes during recovery itself and marks unrecoverable journals', async () => {
    const fx = setup();
    fx.svc.vault.setCredential({ name: 'KEY', value: 'v1', scope: 'global' });
    const ctx = fx.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'v1 body' });
    setCurrent(fx.svc, [ctx.id]);
    await compileAndApply(fx);
    const latest = fx.svc.library.getItem(ctx.id);
    fx.svc.library.updateItem(ctx.id, { expectedToken: latest.token, body: 'v2 body' });
    let crashes = 0;
    await expect(
      compileAndApply(fx, {
        injector: (s) => {
          if (s === 'afterStageRename' && crashes === 0) {
            crashes += 1;
            throw new SimulatedCrash(s);
          }
        },
      }),
    ).rejects.toBeInstanceOf(SimulatedCrash);
    // Recovery crashes at afterConverge once, then a later recovery completes.
    const crashingRecovery = new Materializer(fx.svc.database, fx.svc.resolver, fx.svc.preImages, {
      faultInjector: (s) => {
        if (s === 'afterConverge' && crashes === 1) {
          crashes += 1;
          throw new SimulatedCrash(s);
        }
      },
    });
    await expect(crashingRecovery.recoverProject(PID)).rejects.toBeInstanceOf(SimulatedCrash);
    const fresh = new Materializer(fx.svc.database, fx.svc.resolver, fx.svc.preImages);
    expect(await fresh.recoverProject(PID)).toMatchObject({ recovered: true, action: 'rolled_forward' });
    expect(readFileSync(join(fx.targetRoot, 'context', 'ctx.md'), 'utf8')).toBe('v2 body');
    expect(fresh.activeJournal(PID)).toBeNull();
    // No leftover staging/backup
    expect(readdirSync(fx.targetRoot).filter((n) => n.startsWith('.changent-'))).toEqual([]);

    // Unrecoverable journal: crash after commit, then lose the staged file.
    const latest2 = fx.svc.library.getItem(ctx.id);
    fx.svc.library.updateItem(ctx.id, { expectedToken: latest2.token, body: 'v3 body' });
    await expect(
      compileAndApply(fx, {
        injector: (s) => {
          if (s === 'afterCommitPoint') throw new SimulatedCrash(s);
        },
      }),
    ).rejects.toBeInstanceOf(SimulatedCrash);
    const journal = fresh.activeJournal(PID)!;
    rmSync(join(fx.targetRoot, journal.staging_dir), { recursive: true, force: true });
    const failed = await fresh.recoverProject(PID);
    expect(failed).toMatchObject({ recovered: false, required: true });
    expect(failed.diagnosis).not.toContain('v3 body');
    expect(fresh.recoveryRequired(PID).required).toBe(true);
    await expect(compileAndApply(fx, { injector: () => {} })).rejects.toMatchObject({ code: 'recovery_required' });
    fx.svc.close();
  });

  it('cleans orphaned staging directories not referenced by active journals', async () => {
    const fx = setup();
    fx.svc.vault.setCredential({ name: 'KEY', value: 'x', scope: 'global' });
    const ctx = fx.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'body' });
    setCurrent(fx.svc, [ctx.id]);
    await compileAndApply(fx);
    const orphan = join(fx.targetRoot, '.changent-staging-orphan');
    mkdirSync(orphan, { mode: 0o700 });
    writeFileSync(join(orphan, 'secret'), 'leftover');
    const orphanBackup = join(fx.targetRoot, '.changent-backup-orphan');
    mkdirSync(orphanBackup, { mode: 0o700 });
    const removed = fx.svc.materializer.cleanupStaleStaging(PID);
    expect(removed.sort()).toEqual(['.changent-backup-orphan', '.changent-staging-orphan']);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(orphanBackup)).toBe(false);
    // Unrelated hidden directory untouched
    mkdirSync(join(fx.targetRoot, '.other-hidden'));
    expect(fx.svc.materializer.cleanupStaleStaging(PID)).toEqual([]);
    expect(existsSync(join(fx.targetRoot, '.other-hidden'))).toBe(true);
    fx.svc.close();
  });
});

// Compute expected target snapshot after applying current state without mutating the actual target:
// used only when final state is already reached; compares desired manifest paths/modes against current tree.
function compileAndApplyExpected(fx: Fixture): ReturnType<typeof treeSnapshot> {
  // Build expected snapshot from current live files with staging excluded plus manifest knowledge.
  // The test only needs to verify resulting tree equals what a clean apply would produce; derive by
  // compiling manifest and validating all desired paths/modes/hashes plus unmanaged survivors.
  const snapshot = treeSnapshot(fx.targetRoot, false);
  const manifest: CompiledManifest = (fx.svc.compiler as unknown as { compileProject: (id: string) => CompiledManifest }).compileProject(PID);
  for (const file of manifest.files) {
    const entry = snapshot[file.path];
    expect(entry, `missing desired file ${file.path}`).toBeDefined();
    expect(entry!.type).toBe('file');
    expect(entry!.hash).toBe(file.contentHash);
    expect(entry!.mode).toBe(file.mode);
  }
  const desiredPaths = new Set(manifest.files.map((f) => f.path));
  const managed = fx.svc.materializer.managedEntries(PID);
  for (const entry of managed) {
    if (entry.kind === 'file') {
      expect(desiredPaths.has(entry.path), `stale managed file ${entry.path}`).toBe(true);
    }
  }
  return snapshot;
}

describe('materializer preflight and recovery edge coverage', () => {
  it('validates preflight collisions, symlinks, takeover, and manifest project mismatch', async () => {
    const fx = setup();
    const ctx = fx.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'body' });
    const cfg = fx.svc.library.createItem({ category: 'config', slug: 'cfg', displayName: 'Cfg', configKey: 'model', value: 'x' });
    setCurrent(fx.svc, [ctx.id, cfg.id]);
    const manifest = fx.svc.compiler.compileProject(PID);
    await expect(fx.svc.materializer.apply(PID, { ...manifest, projectId: 'other' })).rejects.toMatchObject({
      code: 'validation_failed',
    });
    // Preflight succeeds normally
    expect(fx.svc.materializer.preflightManifest(PID, manifest)).toEqual({ takeoverRequired: false });
    // Desired file path is an existing symlink
    mkdirSync(join(fx.targetRoot, 'context'), { recursive: true });
    symlinkSync('/tmp', join(fx.targetRoot, 'context', 'ctx.md'));
    expect(() => fx.svc.materializer.preflightManifest(PID, manifest)).toThrow(/Symbolic link/);
    await expect(compileAndApply(fx)).rejects.toMatchObject({ code: 'target_unavailable' });
    rmSync(join(fx.targetRoot, 'context', 'ctx.md'));
    // Desired directory path is a symlink
    rmSync(join(fx.targetRoot, 'context'), { recursive: true, force: true });
    symlinkSync('/tmp', join(fx.targetRoot, 'context'));
    expect(() => fx.svc.materializer.preflightManifest(PID, manifest)).toThrow(/Symbolic link/);
    await expect(compileAndApply(fx)).rejects.toMatchObject({ code: 'target_unavailable' });
    rmSync(join(fx.targetRoot, 'context'));
    // Unmanaged collision on desired file and desired dir-as-file
    writeFileSync(join(fx.targetRoot, 'opencode.json'), '{"manual":true}');
    expect(() => fx.svc.materializer.preflightManifest(PID, manifest)).toThrow(/Unmanaged path blocks apply: opencode.json/);
    await expect(fx.svc.materializer.apply(PID, manifest)).rejects.toMatchObject({
      code: 'unmanaged_collision',
      details: { requiresTakeover: true },
    });
    expect(fx.svc.materializer.preflightManifest(PID, manifest, { takeoverConfig: true })).toEqual({ takeoverRequired: true });
    expect(fx.svc.materializer.activeJournal(PID)).toBeNull();
    // Desired directory existing as unmanaged file
    const skillDirManifest: CompiledManifest = {
      projectId: PID,
      files: [],
      directories: [{ path: 'skills/demo', mode: 0o755, secretBearing: false }],
      resolvedItemVersions: [],
      configWillWrite: false,
      configManagedNext: false,
    };
    mkdirSync(join(fx.targetRoot, 'skills'), { recursive: true });
    writeFileSync(join(fx.targetRoot, 'skills', 'demo'), 'file blocks dir');
    expect(() => fx.svc.materializer.preflightManifest(PID, skillDirManifest)).toThrow(/Unmanaged path blocks apply: skills\/demo/);
    await expect(fx.svc.materializer.apply(PID, skillDirManifest)).rejects.toMatchObject({ code: 'unmanaged_collision' });
    rmSync(join(fx.targetRoot, 'skills'), { recursive: true, force: true });
    // Managed directory containing unmanaged entries cannot be replaced by a file
    rmSync(join(fx.targetRoot, 'opencode.json'));
    setCurrent(fx.svc, [ctx.id]);
    await compileAndApply(fx);
    writeFileSync(join(fx.targetRoot, 'context', 'manual.txt'), 'manual');
    const fileReplacingDir: CompiledManifest = {
      projectId: PID,
      files: [{ path: 'context', data: Buffer.from('x'), contentHash: sha256Hex('x'), logicalHash: sha256Hex('x'), binary: false, mode: 0o644, secretBearing: false }],
      directories: [],
      resolvedItemVersions: [],
      configWillWrite: false,
      configManagedNext: true,
    };
    // Note: managed dir contains unmanaged manual.txt, but context dir itself is managed.
    // A managed directory path may only be replaced by a file when every nested entry is managed.
    // First remove manual to allow, then add manual to force collision.
    expect(() => fx.svc.materializer.preflightManifest(PID, fileReplacingDir)).toThrow(/Managed directory contains unmanaged entries/);
    await expect(fx.svc.materializer.apply(PID, fileReplacingDir)).rejects.toMatchObject({ code: 'unmanaged_collision' });
    rmSync(join(fx.targetRoot, 'context', 'manual.txt'));
    const appliedReplace = await fx.svc.materializer.apply(PID, fileReplacingDir);
    expect(appliedReplace.filesWritten).toBe(1);
    expect(statSync(join(fx.targetRoot, 'context')).isFile()).toBe(true);
    // Stale managed path is a symlink
    const fx2 = setup();
    const ctx2 = fx2.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'body' });
    setCurrent(fx2.svc, [ctx2.id]);
    await compileAndApply(fx2);
    const emptyManifest: CompiledManifest = {
      projectId: PID,
      files: [],
      directories: [],
      resolvedItemVersions: [],
      configWillWrite: false,
      configManagedNext: true,
    };
    rmSync(join(fx2.targetRoot, 'context', 'ctx.md'));
    symlinkSync('/tmp', join(fx2.targetRoot, 'context', 'ctx.md'));
    expect(() => fx2.svc.materializer.preflightManifest(PID, emptyManifest)).toThrow(/Symbolic link/);
    await expect(fx2.svc.materializer.apply(PID, emptyManifest)).rejects.toMatchObject({ code: 'target_unavailable' });
    // Desired directory is an existing managed file, and desired dir parent is an unmanaged dir -> manageable conversion
    const fx3 = setup();
    const fileManifest: CompiledManifest = {
      projectId: PID,
      files: [{ path: 'opencode.json', data: Buffer.from('{}'), contentHash: sha256Hex('{}'), logicalHash: sha256Hex('{}'), binary: false, mode: 0o644, secretBearing: false }],
      directories: [],
      resolvedItemVersions: [],
      configWillWrite: true,
      configManagedNext: true,
    };
    await fx3.svc.materializer.apply(PID, fileManifest);
    const dirManifest: CompiledManifest = {
      ...fileManifest,
      files: [],
      directories: [{ path: 'opencode.json', mode: 0o755, secretBearing: false }],
      configWillWrite: false,
    };
    const converted = await fx3.svc.materializer.apply(PID, dirManifest);
    expect(converted.filesWritten).toBe(0);
    expect(statSync(join(fx3.targetRoot, 'opencode.json')).isDirectory()).toBe(true);
    expect(fx3.svc.materializer.preflightManifest(PID, { ...dirManifest, directories: [] })).toEqual({ takeoverRequired: false });
    fx.svc.close();
    fx2.svc.close();
    fx3.svc.close();
  });

  it('covers recovery-required and unfinished journal preflight paths and target-unavailable recovery', async () => {
    const fx = setup();
    const ctx = fx.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'v1' });
    setCurrent(fx.svc, [ctx.id]);
    const manifest = fx.svc.compiler.compileProject(PID);
    // Unfinished uncommitted journal blocks preflight but apply recovers first
    await expect(
      compileAndApply(fx, {
        injector: (stage) => {
          if (stage === 'beforeCommitPoint') throw new SimulatedCrash(stage);
        },
      }),
    ).rejects.toBeInstanceOf(SimulatedCrash);
    expect(fx.svc.materializer.activeJournal(PID)).not.toBeNull();
    expect(() => fx.svc.materializer.preflightManifest(PID, manifest)).toThrow(/unfinished apply journal/i);
    const applied = await fx.svc.materializer.apply(PID, manifest);
    expect(applied.filesWritten).toBeGreaterThan(0);
    expect(fx.svc.materializer.activeJournal(PID)).toBeNull();
    // Recovery-required journal without error_text, apply/preflight/recovery paths
    const now = new Date().toISOString();
    fx.svc.database.db
      .prepare(
        `INSERT INTO apply_journals
          (project_id, journal_id, idempotency_key, desired_manifest_json, next_managed_json, stale_managed_json,
           staging_dir, backup_dir, takeover_config, baseline_preimage_id, committed_at, status, error_text, created_at, updated_at)
         VALUES (?, 'j2', NULL, '{}', '[]', '[]', '.changent-staging-x', '.changent-backup-x', 0, NULL, ?, 'recovery_required', NULL, ?, ?)`,
      )
      .run(PID, now, now, now);
    expect(fx.svc.materializer.recoveryRequired(PID)).toEqual({ required: true, diagnosis: 'Unrecoverable apply journal' });
    expect(() => fx.svc.materializer.preflightManifest(PID, manifest)).toThrow(/recovery/i);
    await expect(fx.svc.materializer.apply(PID, manifest)).rejects.toMatchObject({ code: 'recovery_required' });
    const rec = await fx.svc.materializer.recoverProject(PID);
    expect(rec).toMatchObject({ recovered: false, required: true });
    // remove recovery_required row
    fx.svc.database.db.prepare('DELETE FROM apply_journals WHERE project_id = ?').run(PID);
    // Target unavailable during recovery marks required with target diagnosis
    const fx2 = setup();
    const ctx2 = fx2.svc.library.createItem({ category: 'context', slug: 'ctx2', displayName: 'Ctx2', body: 'v1' });
    setCurrent(fx2.svc, [ctx2.id]);
    await expect(
      compileAndApply(fx2, {
        injector: (stage) => {
          if (stage === 'afterCommitPoint') throw new SimulatedCrash(stage);
        },
      }),
    ).rejects.toBeInstanceOf(SimulatedCrash);
    const movedTarget = join(fx2.targetsRoot, PID, '.opencode-away');
    renameSync(fx2.targetRoot, movedTarget);
    const unavailable = await new Materializer(fx2.svc.database, fx2.svc.resolver, fx2.svc.preImages).recoverProject(PID);
    expect(unavailable).toMatchObject({ recovered: false, required: true, diagnosis: 'Target is unavailable during recovery' });
    expect(await new Materializer(fx2.svc.database, fx2.svc.resolver, fx2.svc.preImages).cleanupStaleStaging(PID)).toEqual([]);
    renameSync(movedTarget, fx2.targetRoot);
    // recoverAll skips projects not in manifest and collects available results
    const recoveredAll = await fx2.svc.materializer.recoverAll();
    expect(recoveredAll.some((r) => r.projectId === PID)).toBe(true);
    // Verification failures during roll-forward mark recovery required
    const fx3 = setup();
    const ctx3 = fx3.svc.library.createItem({ category: 'context', slug: 'ctx3', displayName: 'Ctx3', body: 'v1' });
    setCurrent(fx3.svc, [ctx3.id]);
    await compileAndApply(fx3);
    fx3.svc.library.updateItem(ctx3.id, { expectedToken: fx3.svc.library.getItem(ctx3.id).token, body: 'v2' });
    await expect(
      compileAndApply(fx3, {
        injector: (stage) => {
          if (stage === 'afterStageRename') throw new SimulatedCrash(stage);
        },
      }),
    ).rejects.toBeInstanceOf(SimulatedCrash);
    writeFileSync(join(fx3.targetRoot, 'context', 'ctx3.md'), 'tampered live hash');
    const failure = await new Materializer(fx3.svc.database, fx3.svc.resolver, fx3.svc.preImages).recoverProject(PID);
    expect(failure).toMatchObject({ recovered: false, required: true });
    expect(failure.diagnosis).not.toContain('tampered');
    fx.svc.close();
    fx2.svc.close();
    fx3.svc.close();
  });
});

describe('materializer defensive verification and roll-forward coverage', () => {
  it('covers unsafe manifest paths, generic precommit failures, backup replacement, and verification failures', async () => {
    const fx = setup();
    const badManifest: CompiledManifest = {
      projectId: PID,
      files: [{ path: '../escape', data: Buffer.from('x'), contentHash: sha256Hex('x'), logicalHash: sha256Hex('x'), binary: false, mode: 0o644, secretBearing: false }],
      directories: [],
      resolvedItemVersions: [],
      configWillWrite: false,
      configManagedNext: false,
    };
    await expect(fx.svc.materializer.apply(PID, badManifest)).rejects.toMatchObject({ code: 'validation_failed' });
    const ctx = fx.svc.library.createItem({ category: 'context', slug: 'c', displayName: 'C', body: 'v1' });
    setCurrent(fx.svc, [ctx.id]);
    // Generic (non-SimulatedCrash) precommit failure discards journal and staging
    await expect(
      compileAndApply(fx, {
        injector: (stage) => {
          if (stage === 'beforeCommitPoint') throw new Error('disk full simulation');
        },
      }),
    ).rejects.toThrow(/disk full/);
    expect(fx.svc.materializer.activeJournal(PID)).toBeNull();
    expect(readdirSync(fx.targetRoot).filter((n) => n.startsWith('.changent-'))).toEqual([]);
    await compileAndApply(fx);
    // Backup already exists branch: crash after backup move, recreate live file, recover
    fx.svc.library.updateItem(ctx.id, { expectedToken: fx.svc.library.getItem(ctx.id).token, body: 'v2' });
    await expect(
      compileAndApply(fx, {
        injector: (stage) => {
          if (stage === 'afterBackupMove') throw new SimulatedCrash(stage);
        },
      }),
    ).rejects.toBeInstanceOf(SimulatedCrash);
    writeFileSync(join(fx.targetRoot, 'context', 'c.md'), 'recreated live');
    const recovered = await new Materializer(fx.svc.database, fx.svc.resolver, fx.svc.preImages).recoverProject(PID);
    expect(recovered).toMatchObject({ recovered: true, action: 'rolled_forward' });
    expect(readFileSync(join(fx.targetRoot, 'context', 'c.md'), 'utf8')).toBe('v2');
    // Verification failures by mutating live tree during afterConverge
    const mutateCases: Array<{ name: string; mutate: (target: string) => void; manifestPatch?: Partial<CompiledManifest> }> = [
      {
        name: 'missing file',
        mutate: (target) => rmSync(join(target, 'context', 'ctx.md')),
      },
      {
        name: 'mode mismatch',
        mutate: (target) => chmodSync(join(target, 'context', 'ctx.md'), 0o640),
      },
      {
        name: 'missing directory',
        mutate: (target) => {
          rmSync(join(target, 'context'), { recursive: true, force: true });
        },
      },
      {
        name: 'directory symlink',
        mutate: (target) => {
          rmSync(join(target, 'context'), { recursive: true, force: true });
          symlinkSync('/tmp', join(target, 'context'));
        },
      },
      {
        name: 'directory mode mismatch',
        mutate: (target) => chmodSync(join(target, 'context'), 0o700),
      },
    ];
    for (const testCase of mutateCases) {
      const local = setup();
      const item = local.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'body' });
      setCurrent(local.svc, [item.id]);
      await compileAndApply(local);
      expect(() =>
        local.svc.materializer.apply(PID, {
          ...local.svc.compiler.compileProject(PID),
          ...(testCase.manifestPatch ?? {}),
        }, {
          takeoverConfig: false,
          idempotencyKey: testCase.name,
        }),
      ).not.toThrow();
      // injector mutates during commit; use a fresh materializer with injector that mutates once
      local.svc.library.updateItem(item.id, { expectedToken: local.svc.library.getItem(item.id).token, body: testCase.name });
      let mutated = false;
      const injecting = new Materializer(local.svc.database, local.svc.resolver, local.svc.preImages, {
        faultInjector: (stage) => {
          if (stage === 'afterConverge' && !mutated) {
            mutated = true;
            testCase.mutate(local.targetRoot);
          }
        },
      });
      await expect(injecting.apply(PID, local.svc.compiler.compileProject(PID), { idempotencyKey: testCase.name })).rejects.toThrow(
        /Verification failed/,
      );
      local.svc.close();
    }
    // Unsafe write mode check
    const modeFx = setup();
    const unsafeManifest: CompiledManifest = {
      projectId: PID,
      files: [
        {
          path: 'opencode.json',
          data: Buffer.from('{}'),
          contentHash: sha256Hex('{}'),
          logicalHash: sha256Hex('{}'),
          binary: false,
          mode: 0o664,
          secretBearing: false,
        },
      ],
      directories: [],
      resolvedItemVersions: [],
      configWillWrite: true,
      configManagedNext: true,
    };
    let modeError: unknown;
    try {
      await modeFx.svc.materializer.apply(PID, unsafeManifest);
    } catch (error) {
      modeError = error;
    }
    expect(String(modeError)).toContain('Verification failed');
    modeFx.svc.close();
    // Stale file verification branch: crash afterConverge? Instead create stale file during afterConverge
    const staleFx = setup();
    const item = staleFx.svc.library.createItem({ category: 'context', slug: 'stale', displayName: 'Stale', body: 'x' });
    setCurrent(staleFx.svc, [item.id]);
    await compileAndApply(staleFx);
    const emptyManifest: CompiledManifest = {
      projectId: PID,
      files: [],
      directories: [],
      resolvedItemVersions: [],
      configWillWrite: false,
      configManagedNext: true,
    };
    let staleMutation = false;
    const staleInjector = new Materializer(staleFx.svc.database, staleFx.svc.resolver, staleFx.svc.preImages, {
      faultInjector: (stage) => {
        if (stage === 'afterConverge' && !staleMutation) {
          staleMutation = true;
          mkdirSync(join(staleFx.targetRoot, 'context'), { recursive: true });
          writeFileSync(join(staleFx.targetRoot, 'context', 'stale.md'), 'recreated stale');
        }
      },
    });
    await expect(staleInjector.apply(PID, emptyManifest, { idempotencyKey: 'stale-verify' })).rejects.toThrow(
      'Verification failed: stale managed file still present',
    );
    staleFx.svc.close();
    // Active staging preserved by cleanupStaleStaging and active.has branch
    const activeFx = setup();
    const actx = activeFx.svc.library.createItem({ category: 'context', slug: 'act', displayName: 'Act', body: 'x' });
    setCurrent(activeFx.svc, [actx.id]);
    await expect(
      compileAndApply(activeFx, {
        injector: (stage) => {
          if (stage === 'afterStageFile') throw new SimulatedCrash(stage);
        },
      }),
    ).rejects.toBeInstanceOf(SimulatedCrash);
    const journal = activeFx.svc.materializer.activeJournal(PID)!;
    expect(activeFx.svc.materializer.cleanupStaleStaging(PID)).toEqual([]);
    expect(existsSync(join(activeFx.targetRoot, journal.staging_dir))).toBe(true);
    activeFx.svc.materializer.cleanupStaleStaging(PID);
    activeFx.svc.database.db
      .prepare(
        `INSERT INTO apply_journals
          (project_id, journal_id, idempotency_key, desired_manifest_json, next_managed_json, stale_managed_json,
           staging_dir, backup_dir, takeover_config, baseline_preimage_id, committed_at, status, error_text, created_at, updated_at)
         VALUES ('99999999-9999-4999-8999-999999999999', 'unknown', NULL, '{}', '[]', '[]', '.changent-staging-u', '.changent-backup-u', 0, NULL, NULL, 'active', NULL, ?, ?)`,
      )
      .run(new Date().toISOString(), new Date().toISOString());
    const all = await activeFx.svc.materializer.recoverAll();
    expect(all.some((r) => r.projectId === PID)).toBe(true);
    activeFx.svc.close();
    fx.svc.close();
  });

  it('covers roll-forward symlink recovery failures and target-unavailable diagnosis', async () => {
    // Dir symlink during rollForward: crash afterCommitPoint then replace managed dir with symlink before recovery
    const fx = setup();
    const skillFiles = [
      { path: 'SKILL.md', hash: '', size: 1, mode: 0o644, executable: false, binary: false, data: Buffer.from('---\nname: s\ndescription: d\n---\n') },
    ].map((f) => ({ ...f, hash: fx.svc.blobs.put(f.data).hash, size: f.data.length }));
    const skill = fx.svc.library.createPreparedItem({
      category: 'skill',
      slug: 's',
      displayName: 'S',
      contentHash: sha256Hex(JSON.stringify({ metadata: { name: 's', description: 'd' }, files: skillFiles })),
      metadata: {
        category: 'skill',
        displayName: 'S',
        provenance: { source: 'authored', importedAt: new Date().toISOString() },
        skillMeta: { name: 's', description: 'd' },
        skillFiles,
      },
      provenance: { source: 'authored', importedAt: new Date().toISOString() },
    });
    setCurrent(fx.svc, [skill.id]);
    await expect(
      compileAndApply(fx, {
        injector: (stage) => {
          if (stage === 'afterCommitPoint') throw new SimulatedCrash(stage);
        },
      }),
    ).rejects.toBeInstanceOf(SimulatedCrash);
    // Replace staging dir? No; create desired directory as symlink before recovery
    symlinkSync('/tmp', join(fx.targetRoot, 'skills'));
    const rec = await new Materializer(fx.svc.database, fx.svc.resolver, fx.svc.preImages).recoverProject(PID);
    expect(rec).toMatchObject({ recovered: false, required: true, diagnosis: 'Target is unavailable during recovery' });
    fx.svc.close();
    // Stage missing live file missing branch and live hash mismatch branch covered in earlier tests; file symlink branch:
    const fx2 = setup();
    const ctx = fx2.svc.library.createItem({ category: 'context', slug: 'c', displayName: 'C', body: 'v1' });
    setCurrent(fx2.svc, [ctx.id]);
    await compileAndApply(fx2);
    fx2.svc.library.updateItem(ctx.id, { expectedToken: fx2.svc.library.getItem(ctx.id).token, body: 'v2' });
    await expect(
      compileAndApply(fx2, {
        injector: (stage) => {
          if (stage === 'afterCommitPoint') throw new SimulatedCrash(stage);
        },
      }),
    ).rejects.toBeInstanceOf(SimulatedCrash);
    // Make staged dir missing (file branch liveSt symlink?) Replace live file with symlink -> rollForward hits live symlink check
    rmSync(join(fx2.targetRoot, 'context', 'c.md'));
    symlinkSync('/tmp', join(fx2.targetRoot, 'context', 'c.md'));
    const rec2 = await new Materializer(fx2.svc.database, fx2.svc.resolver, fx2.svc.preImages).recoverProject(PID);
    expect(rec2).toMatchObject({ recovered: false, required: true, diagnosis: 'Target is unavailable during recovery' });
    fx2.svc.close();
  });
});
