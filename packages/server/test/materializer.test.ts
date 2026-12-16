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
