import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ServerConfig } from '../src/config.js';
import { createServices, type AppServices } from '../src/services.js';
import { buildApp } from '../src/app.js';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const SENTINEL = 'SENTINEL-APPLY-ENGINE-VALUE';
const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

interface Fixture {
  dir: string;
  dataDir: string;
  targetsRoot: string;
  config: ServerConfig;
  svc: AppServices;
  target(id?: string): string;
}

function setup(projectIds: string[] = [P1, P2]): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'changent-apply-'));
  temps.push(dir);
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const targetsRoot = join(dir, 'targets');
  for (const id of projectIds) mkdirSync(join(targetsRoot, id, '.opencode'), { recursive: true });
  const manifestPath = join(dir, 'access.json');
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schemaVersion: 1,
      projects: projectIds.map((id, i) => ({
        id,
        name: i === 0 ? 'alpha' : `project-${i + 1}`,
        slug: i === 0 ? 'alpha' : `project-${i + 1}`,
        containerTargetPath: `/targets/${id}/.opencode`,
      })),
    }),
  );
  const keyPath = join(dir, 'master.key');
  writeFileSync(keyPath, Buffer.alloc(32, 13), { mode: 0o600 });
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
  return { dir, dataDir, targetsRoot, config, svc, target: (id = P1) => join(targetsRoot, id, '.opencode') };
}

describe('apply engine, snapshots, idempotency, and profile apply', () => {
  it('applies explicitly, records redacted snapshot/revision/operation, and replays idempotency keys', async () => {
    const fx = setup([P1]);
    fx.svc.vault.setCredential({ name: 'API_KEY', value: SENTINEL, scope: 'global' });
    const cfg = fx.svc.library.createItem({
      category: 'config',
      slug: 'provider',
      displayName: 'Provider',
      configKey: 'provider',
      value: { apiKey: '{{secret:API_KEY}}' },
    });
    const ctx = fx.svc.library.createItem({
      category: 'context',
      slug: 'guide',
      displayName: 'Guide',
      body: 'Read {{secret:API_KEY}}',
    });
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: cfg.id, enabled: true });
    const st = fx.svc.projects.getState(P1);
    fx.svc.projects.toggleItem(P1, { expectedToken: st.token, itemId: ctx.id, enabled: true });

    const beforeStatus = fx.svc.applyEngine.getStatus(P1);
    expect(beforeStatus.state).toBe('pending');
    expect(beforeStatus.pendingChanges).toBe(true);

    const result = await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'apply-1' });
    expect(result.replayed).toBe(false);
    expect(result.snapshot).toMatchObject({
      projectId: P1,
      trigger: 'manual',
      sourceProfileId: null,
      configManagedNext: true,
    });
    expect(result.snapshot.resolvedItemVersions.map((v) => v.slug).sort()).toEqual(['guide', 'provider']);
    expect(result.snapshot.files.map((f) => f.path)).toEqual(['context/guide.md', 'opencode.json']);
    expect(result.snapshot.files.find((f) => f.path === 'opencode.json')).toMatchObject({ mode: 0o600, secretBearing: true });
    expect(result.operation).toMatchObject({ status: 'succeeded', snapshotId: result.snapshot.id, idempotencyKey: 'apply-1' });
    expect(result.revisionSeq).toBe(result.operation.revisionSeq);
    // Snapshot/revision/operation payloads contain no resolved value, only hashes/templates.
    const snapshotRow = fx.svc.database.db.prepare('SELECT * FROM apply_snapshots WHERE id = ?').get(result.snapshot.id);
    expect(JSON.stringify(snapshotRow)).not.toContain(SENTINEL);
    const revision = fx.svc.revisions.getBySeq(result.revisionSeq);
    expect(revision.kind).toBe('apply.succeeded');
    expect(JSON.stringify(revision)).not.toContain(SENTINEL);
    expect(JSON.stringify(fx.svc.applyEngine.listOperations(P1).operations)).not.toContain(SENTINEL);
    const templateBlob = result.snapshot.files.find((f) => f.path === 'context/guide.md')!.templateBlobHash!;
    expect(fx.svc.blobs.get(templateBlob)!.toString('utf8')).toBe('Read {{secret:API_KEY}}');
    // Live files contain resolved secret and status is applied
    expect(readFileSync(join(fx.target(P1), 'opencode.json'), 'utf8')).toContain(SENTINEL);
    expect(fx.svc.applyEngine.getStatus(P1)).toMatchObject({ state: 'applied', pendingChanges: false });
    // Idempotent replay: same key returns same snapshot, no new revision/operation or file mtime change
    const mtime = statSync(join(fx.target(P1), 'opencode.json')).mtimeMs;
    const revisionsBefore = fx.svc.revisions.list().total;
    const replay = await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'apply-1' });
    expect(replay.replayed).toBe(true);
    expect(replay.snapshot.id).toBe(result.snapshot.id);
    expect(replay.revisionSeq).toBe(result.revisionSeq);
    expect(fx.svc.revisions.list().total).toBe(revisionsBefore);
    expect(fx.svc.applyEngine.listOperations(P1).total).toBe(1);
    expect(statSync(join(fx.target(P1), 'opencode.json')).mtimeMs).toBe(mtime);
    // New key applies again; item edit makes status pending and explicit apply updates file
    const item = fx.svc.library.getItem(ctx.id);
    fx.svc.library.updateItem(ctx.id, { expectedToken: item.token, body: 'Read v2 {{secret:API_KEY}}' });
    expect(fx.svc.applyEngine.getStatus(P1).state).toBe('pending');
    expect(readFileSync(join(fx.target(P1), 'context', 'guide.md'), 'utf8')).toBe('Read ' + SENTINEL);
    const second = await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'apply-2' });
    expect(second.replayed).toBe(false);
    expect(second.snapshot.id).not.toBe(result.snapshot.id);
    expect(readFileSync(join(fx.target(P1), 'context', 'guide.md'), 'utf8')).toBe('Read v2 ' + SENTINEL);
    // Pagination bounds and snapshots list
    const list = fx.svc.applyEngine.listSnapshots(P1, { limit: 1, offset: 0 });
    expect(list.snapshots.length).toBe(1);
    expect(list.total).toBe(2);
    expect(list.nextOffset).toBe(1);
    expect(() => fx.svc.applyEngine.listSnapshots(P1, { limit: 201 })).toThrow();
    fx.svc.close();
  });

  it('blocks config takeover without flag, records blocked operations, and succeeds with explicit takeover', async () => {
    const fx = setup([P1]);
    const cfg = fx.svc.library.createItem({ category: 'config', slug: 'cfg', displayName: 'Cfg', configKey: 'model', value: 'x' });
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: cfg.id, enabled: true });
    writeFileSync(join(fx.target(P1), 'opencode.json'), '{"existing":"SENTINEL-TAKEOVER"}\n');
    await expect(fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'takeover-blocked' })).rejects.toMatchObject({
      code: 'unmanaged_collision',
    });
    const ops = fx.svc.applyEngine.listOperations(P1).operations;
    expect(ops[0]).toMatchObject({ status: 'blocked', errorCode: 'unmanaged_collision', snapshotId: null });
    expect(fx.svc.applyEngine.listSnapshots(P1).total).toBe(0);
    expect(fx.svc.revisions.list().items.filter((r) => r.kind === 'apply.succeeded').length).toBe(0);
    expect(readFileSync(join(fx.target(P1), 'opencode.json'), 'utf8')).toBe('{"existing":"SENTINEL-TAKEOVER"}\n');
    const ok = await fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'takeover-ok', takeoverConfig: true });
    expect(ok.snapshot.preimageIds.length).toBe(1);
    expect(JSON.stringify(ok.snapshot)).not.toContain('SENTINEL-TAKEOVER');
    expect(fx.svc.applyEngine.getStatus(P1).state).toBe('applied');
    fx.svc.close();
  });

  it('applies profiles with preflight atomicity, replacement confirmation, latest refs, and source profile', async () => {
    const fx = setup([P1]);
    fx.svc.vault.setCredential({ name: 'KEY', value: 'secret', scope: 'global' });
    const ctx = fx.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'body' });
    const profile = fx.svc.profiles.createProfile({ name: 'Profile A' });
    fx.svc.profiles.toggleItem(profile.id, { expectedToken: profile.token, itemId: ctx.id, enabled: true });
    // Headless Current differs from the profile -> confirmation required
    const extra = fx.svc.library.createItem({ category: 'context', slug: 'extra', displayName: 'Extra', body: 'extra' });
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: ctx.id, enabled: true });
    fx.svc.projects.toggleItem(P1, {
      expectedToken: fx.svc.projects.getState(P1).token,
      itemId: extra.id,
      enabled: true,
    });
    const currentBefore = fx.svc.projects.getState(P1).current;
    await expect(
      fx.svc.applyEngine.applyProfile(P1, profile.id, { idempotencyKey: 'profile-no-confirm' }),
    ).rejects.toMatchObject({ code: 'validation_failed' });
    expect(fx.svc.projects.getState(P1).current).toEqual(currentBefore);
    expect(fx.svc.applyEngine.listSnapshots(P1).total).toBe(0);
    // Confirm and apply even with auto-apply off
    const result = await fx.svc.applyEngine.applyProfile(P1, profile.id, { idempotencyKey: 'profile-ok', confirmReplace: true });
    expect(result.snapshot).toMatchObject({ trigger: 'profile', sourceProfileId: profile.id });
    expect(fx.svc.projects.getState(P1).matchedProfileId).toBe(profile.id);
    expect(fx.svc.projects.getState(P1).current.refs.map((r) => r.itemId)).toEqual([ctx.id]);
    expect(existsSync(join(fx.target(P1), 'context', 'ctx.md'))).toBe(true);
    // Pin Current to a version; profile apply replaces pins with latest refs
    const state = fx.svc.projects.getState(P1);
    const latest = fx.svc.library.getItem(ctx.id);
    fx.svc.library.updateItem(ctx.id, { expectedToken: latest.token, body: 'body v2' });
    const pinnedState = fx.svc.projects.getState(P1);
    fx.svc.projects.setPin(P1, { expectedToken: pinnedState.token, itemId: ctx.id, versionId: latest.latestVersionId });
    expect(fx.svc.projects.getState(P1).pinnedCount).toBe(1);
    const result2 = await fx.svc.applyEngine.applyProfile(P1, profile.id, { idempotencyKey: 'profile-replace-pin', confirmReplace: true });
    expect(fx.svc.projects.getState(P1).pinnedCount).toBe(0);
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('body v2');
    expect(result2.snapshot.resolvedItemVersions[0]!.versionNumber).toBe(2);
    void state;
    fx.svc.close();

    // Preflight failure atomicity: conflicting config profile and unmanaged collision leave Current/live unchanged
    const fx2 = setup([P1]);
    const a = fx2.svc.library.createItem({ category: 'context', slug: 'a', displayName: 'A', body: 'a' });
    fx2.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: a.id, enabled: true });
    await fx2.svc.applyEngine.applyProject(P1, { idempotencyKey: 'initial' });
    const beforeState = fx2.svc.projects.getState(P1);
    const beforeFiles = readFileSync(join(fx2.target(P1), 'context', 'a.md'), 'utf8');
    const bad1 = fx2.svc.library.createItem({ category: 'config', slug: 'c1', displayName: 'C1', configKey: 'dup', value: 1 });
    const bad2 = fx2.svc.library.createItem({ category: 'config', slug: 'c2', displayName: 'C2', configKey: 'dup', value: 2 });
    const badProfile = fx2.svc.profiles.createProfile({ name: 'Bad Profile' });
    fx2.svc.profiles.toggleItem(badProfile.id, { expectedToken: badProfile.token, itemId: bad1.id, enabled: true });
    const profState = fx2.svc.profiles.getProfile(badProfile.id, false);
    fx2.svc.profiles.toggleItem(badProfile.id, { expectedToken: profState.token, itemId: bad2.id, enabled: true });
    await expect(
      fx2.svc.applyEngine.applyProfile(P1, badProfile.id, { idempotencyKey: 'bad-profile', confirmReplace: true }),
    ).rejects.toMatchObject({ code: 'config_conflict' });
    expect(fx2.svc.projects.getState(P1).current).toEqual(beforeState.current);
    expect(fx2.svc.projects.getState(P1).token).toBe(beforeState.token);
    expect(readFileSync(join(fx2.target(P1), 'context', 'a.md'), 'utf8')).toBe(beforeFiles);
    expect(fx2.svc.applyEngine.listOperations(P1).operations[0]).toMatchObject({ status: 'blocked', errorCode: 'config_conflict' });
    // Unmanaged collision in profile target path also leaves Current unchanged
    const collisionItem = fx2.svc.library.createItem({ category: 'context', slug: 'blocked', displayName: 'Blocked', body: 'x' });
    const collisionProfile = fx2.svc.profiles.createProfile({ name: 'Collision Profile' });
    fx2.svc.profiles.toggleItem(collisionProfile.id, { expectedToken: collisionProfile.token, itemId: collisionItem.id, enabled: true });
    mkdirSync(join(fx2.target(P1), 'context'), { recursive: true });
    writeFileSync(join(fx2.target(P1), 'context', 'blocked.md'), 'manual');
    await expect(
      fx2.svc.applyEngine.applyProfile(P1, collisionProfile.id, { idempotencyKey: 'collision-profile', confirmReplace: true }),
    ).rejects.toMatchObject({ code: 'unmanaged_collision' });
    expect(fx2.svc.projects.getState(P1).current).toEqual(beforeState.current);
    expect(readFileSync(join(fx2.target(P1), 'context', 'blocked.md'), 'utf8')).toBe('manual');
    fx2.svc.close();
  });
});

describe('auto-apply triggers, coalescing, independence, and concurrency', () => {
  it('auto-applies item, credential, and Current changes only for affected auto projects; failure stays isolated', async () => {
    const fx = setup([P1, P2]);
    fx.svc.vault.setCredential({ name: 'API_KEY', value: 'v1', scope: 'global' });
    const itemA = fx.svc.library.createItem({
      category: 'context',
      slug: 'a',
      displayName: 'A',
      body: 'A {{secret:API_KEY}}',
    });
    const itemB = fx.svc.library.createItem({ category: 'context', slug: 'b', displayName: 'B', body: 'B plain' });
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: itemA.id, enabled: true });
    fx.svc.projects.toggleItem(P2, { expectedToken: 'rev:0', itemId: itemB.id, enabled: true });
    // Enable auto-apply on both with pending work: immediate attempted applies
    const p1 = fx.svc.projects.setAutoApply(P1, { expectedToken: fx.svc.projects.getState(P1).token, autoApply: true });
    const p2 = fx.svc.projects.setAutoApply(P2, { expectedToken: fx.svc.projects.getState(P2).token, autoApply: true });
    expect(p1.pendingChanges).toBe(true);
    expect(p2.pendingChanges).toBe(true);
    await fx.svc.applyEngine.waitForIdle();
    expect(fx.svc.applyEngine.getStatus(P1).state).toBe('applied');
    expect(fx.svc.applyEngine.getStatus(P2).state).toBe('applied');
    expect(readFileSync(join(fx.target(P1), 'context', 'a.md'), 'utf8')).toBe('A v1');
    expect(readFileSync(join(fx.target(P2), 'context', 'b.md'), 'utf8')).toBe('B plain');
    const p1OpsBefore = fx.svc.applyEngine.listOperations(P1).total;
    const p2OpsBefore = fx.svc.applyEngine.listOperations(P2).total;
    // Item change affects only project using it
    const latestA = fx.svc.library.getItem(itemA.id);
    fx.svc.library.updateItem(itemA.id, { expectedToken: latestA.token, body: 'A v2 {{secret:API_KEY}}' });
    await fx.svc.applyEngine.waitForIdle();
    expect(readFileSync(join(fx.target(P1), 'context', 'a.md'), 'utf8')).toBe('A v2 v1');
    expect(readFileSync(join(fx.target(P2), 'context', 'b.md'), 'utf8')).toBe('B plain');
    expect(fx.svc.applyEngine.listOperations(P1).total).toBe(p1OpsBefore + 1);
    expect(fx.svc.applyEngine.listOperations(P2).total).toBe(p2OpsBefore);
    // Credential change triggers only project using that credential (P1 uses API_KEY, P2 does not)
    fx.svc.vault.setCredential({ name: 'API_KEY', value: 'v2', scope: 'global' });
    await fx.svc.applyEngine.waitForIdle();
    expect(readFileSync(join(fx.target(P1), 'context', 'a.md'), 'utf8')).toBe('A v2 v2');
    expect(fx.svc.applyEngine.listOperations(P1).total).toBe(p1OpsBefore + 2);
    expect(fx.svc.applyEngine.listOperations(P2).total).toBe(p2OpsBefore);
    // Current toggle on auto project applies immediately; off applies removal
    const itemC = fx.svc.library.createItem({ category: 'context', slug: 'c', displayName: 'C', body: 'C' });
    const stateP1 = fx.svc.projects.getState(P1);
    fx.svc.projects.toggleItem(P1, { expectedToken: stateP1.token, itemId: itemC.id, enabled: true });
    await fx.svc.applyEngine.waitForIdle();
    expect(existsSync(join(fx.target(P1), 'context', 'c.md'))).toBe(true);
    const stateP1b = fx.svc.projects.getState(P1);
    fx.svc.projects.toggleItem(P1, { expectedToken: stateP1b.token, itemId: itemC.id, enabled: false });
    await fx.svc.applyEngine.waitForIdle();
    expect(existsSync(join(fx.target(P1), 'context', 'c.md'))).toBe(false);
    // Credential deletion blocks P1 but P2 remains applied with no failure impact
    fx.svc.vault.deleteCredential({ name: 'API_KEY', scope: 'global' });
    await fx.svc.applyEngine.waitForIdle();
    expect(fx.svc.applyEngine.getStatus(P1).state).toBe('blocked');
    expect(fx.svc.applyEngine.getStatus(P1).code).toBe('secret_missing');
    expect(fx.svc.applyEngine.getStatus(P2).state).toBe('applied');
    const failedOp = fx.svc.applyEngine.listOperations(P1).operations[0]!;
    expect(failedOp).toMatchObject({ status: 'blocked', errorCode: 'secret_missing', trigger: 'auto' });
    expect(JSON.stringify(failedOp)).not.toContain('SENTINEL');
    fx.svc.close();
  });

  it('coalesces queued auto-apply requests and applies explicit requests without dropping them', async () => {
    const fx = setup([P1]);
    const item = fx.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'v0' });
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: item.id, enabled: true });
    fx.svc.projects.setAutoApply(P1, { expectedToken: fx.svc.projects.getState(P1).token, autoApply: true });
    await fx.svc.applyEngine.waitForIdle();
    const opsAfterInitial = fx.svc.applyEngine.listOperations(P1).total;
    const latest = fx.svc.library.getItem(item.id);
    // Three synchronous item version changes coalesce into one auto-apply of the latest state
    fx.svc.library.updateItem(item.id, { expectedToken: latest.token, body: 'v1' });
    const v2token = fx.svc.library.getItem(item.id).token;
    fx.svc.library.updateItem(item.id, { expectedToken: v2token, body: 'v2' });
    const v3token = fx.svc.library.getItem(item.id).token;
    fx.svc.library.updateItem(item.id, { expectedToken: v3token, body: 'v3' });
    await fx.svc.applyEngine.waitForIdle();
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('v3');
    expect(fx.svc.applyEngine.listOperations(P1).total).toBe(opsAfterInitial + 1);
    // Concurrent explicit applies serialize; same idempotency key replays once
    const beforeRev = fx.svc.revisions.list().total;
    const results = await Promise.all([
      fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'same-key' }),
      fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'same-key' }),
    ]);
    expect(results.filter((r) => !r.replayed).length).toBe(1);
    expect(results.filter((r) => r.replayed).length).toBe(1);
    expect(results[0]!.snapshot.id).toBe(results[1]!.snapshot.id);
    expect(fx.svc.revisions.list().total).toBe(beforeRev + 1);
    // Two distinct explicit applies both run (not dropped)
    const latest2 = fx.svc.library.getItem(item.id);
    fx.svc.library.updateItem(item.id, { expectedToken: latest2.token, body: 'v4' });
    await fx.svc.applyEngine.waitForIdle();
    const [explicit1, explicit2] = await Promise.all([
      fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'explicit-a' }),
      fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'explicit-b' }),
    ]);
    expect(explicit1.replayed).toBe(false);
    expect(explicit2.replayed).toBe(false);
    expect(explicit1.snapshot.id).not.toBe(explicit2.snapshot.id);
    expect(fx.svc.applyEngine.getStatus(P1).state).toBe('applied');
    fx.svc.close();
  });

  it('reports recovery-blocked status and records blocked apply attempts', async () => {
    const fx = setup([P1]);
    const item = fx.svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'x' });
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: item.id, enabled: true });
    const now = new Date().toISOString();
    fx.svc.database.db
      .prepare(
        `INSERT INTO apply_journals
          (project_id, journal_id, idempotency_key, desired_manifest_json, next_managed_json, stale_managed_json,
           staging_dir, backup_dir, takeover_config, baseline_preimage_id, committed_at, status, error_text, created_at, updated_at)
         VALUES (?, 'j', NULL, '{}', '[]', '[]', '.changent-staging-x', '.changent-backup-x', 0, NULL, ?, 'recovery_required', 'Apply journal could not be recovered automatically', ?, ?)`,
      )
      .run(P1, now, now, now);
    expect(fx.svc.applyEngine.getStatus(P1)).toMatchObject({
      state: 'recovery_required',
      code: 'recovery_required',
      pendingChanges: true,
    });
    await expect(fx.svc.applyEngine.applyProject(P1, { idempotencyKey: 'blocked-recovery' })).rejects.toMatchObject({
      code: 'recovery_required',
    });
    expect(fx.svc.applyEngine.listOperations(P1).operations[0]).toMatchObject({
      status: 'blocked',
      errorCode: 'recovery_required',
    });
    fx.svc.close();
  });
});

describe('apply HTTP API and idempotency header', () => {
  it('requires idempotency key, applies over HTTP, and exposes snapshots/status', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'changent-apply-http-'));
    temps.push(dir);
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const targetsRoot = join(dir, 'targets');
    mkdirSync(join(targetsRoot, P1, '.opencode'), { recursive: true });
    const manifestPath = join(dir, 'access.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        projects: [{ id: P1, name: 'alpha', slug: 'alpha', containerTargetPath: `/targets/${P1}/.opencode` }],
      }),
    );
    const keyPath = join(dir, 'master.key');
    writeFileSync(keyPath, Buffer.alloc(32, 5), { mode: 0o600 });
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
    const app: FastifyInstance = await buildApp({ config, dataDir, acquireLock: true });
    try {
      const host = { host: '127.0.0.1' };
      const boot = await app.inject({ method: 'GET', url: '/api/bootstrap', headers: host });
      const csrf = boot.json().csrfToken as string;
      const headers = { ...host, 'x-changent-csrf': csrf };
      const create = await app.inject({
        method: 'POST',
        url: '/api/items',
        headers,
        payload: { category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'body' },
      });
      const item = create.json();
      const state = await app.inject({ method: 'GET', url: `/api/projects/${P1}`, headers: host });
      const toggle = await app.inject({
        method: 'POST',
        url: `/api/projects/${P1}/current/toggle`,
        headers,
        payload: { expectedToken: state.json().token, itemId: item.id, enabled: true },
      });
      expect(toggle.statusCode).toBe(200);
      const missingKey = await app.inject({ method: 'POST', url: `/api/projects/${P1}/apply`, headers, payload: {} });
      expect(missingKey.statusCode).toBe(400);
      expect(missingKey.json().code).toBe('validation_failed');
      const applied = await app.inject({
        method: 'POST',
        url: `/api/projects/${P1}/apply`,
        headers: { ...headers, 'idempotency-key': 'http-apply-1' },
        payload: {},
      });
      expect(applied.statusCode).toBe(200);
      expect(applied.json().snapshot.files.map((f: { path: string }) => f.path)).toEqual(['context/ctx.md', 'opencode.json']);
      const replay = await app.inject({
        method: 'POST',
        url: `/api/projects/${P1}/apply`,
        headers: { ...headers, 'idempotency-key': 'http-apply-1' },
        payload: {},
      });
      expect(replay.json().replayed).toBe(true);
      const status = await app.inject({ method: 'GET', url: `/api/projects/${P1}/apply-status`, headers: host });
      expect(status.json()).toMatchObject({ state: 'applied', pendingChanges: false });
      const snaps = await app.inject({ method: 'GET', url: `/api/projects/${P1}/snapshots`, headers: host });
      expect(snaps.json().total).toBe(1);
      const ops = await app.inject({ method: 'GET', url: `/api/projects/${P1}/operations`, headers: host });
      expect(ops.json().operations[0].status).toBe('succeeded');
      const snap = await app.inject({
        method: 'GET',
        url: `/api/projects/${P1}/snapshots/${applied.json().snapshot.id}`,
        headers: host,
      });
      expect(snap.json().id).toBe(applied.json().snapshot.id);
      const auto = await app.inject({
        method: 'POST',
        url: `/api/projects/${P1}/auto-apply`,
        headers,
        payload: { expectedToken: status.json().lastSnapshotId ? (await app.inject({ method: 'GET', url: `/api/projects/${P1}`, headers: host })).json().token : '', autoApply: true },
      });
      expect(auto.statusCode).toBe(200);
      expect(auto.json().state.autoApply).toBe(true);
    } finally {
      await app.close();
    }
  });
});
