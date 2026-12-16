import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerConfig } from '../src/config.js';
import { createServices } from '../src/services.js';
import { AppError } from '../src/errors.js';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function setup(ids: string[] = [P1, P2]) {
  const dir = mkdtempSync(join(tmpdir(), 'changent-restore-entities-'));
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
  writeFileSync(keyPath, Buffer.alloc(32, 41), { mode: 0o600 });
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
  return { dir, dataDir, config, svc, target: (id = P1) => join(targetsRoot, id, '.opencode') };
}

describe('item version restore', () => {
  it('creates a new latest version with old content/provenance, leaves history intact, and updates only unpinned projects', async () => {
    const fx = setup([P1, P2]);
    const provenance = {
      source: 'upload' as const,
      originalName: 'source-v1.md',
      importedAt: '2026-01-02T03:04:05.000Z',
    };
    const created = fx.svc.library.createItem(
      { category: 'context', slug: 'ctx', displayName: 'Ctx', body: 'version one' },
      provenance,
    );
    const v1 = fx.svc.library.getItem(created.id);
    const v1VersionId = v1.latestVersionId;
    // Build v2 and v3
    const v2 = fx.svc.library.updateItem(created.id, {
      expectedToken: fx.svc.library.getItem(created.id).token,
      body: 'version two',
    });
    expect(v2.latestVersionNumber).toBe(2);
    const v2VersionId = v2.latestVersionId;
    const v3 = fx.svc.library.updateItem(created.id, {
      expectedToken: fx.svc.library.getItem(created.id).token,
      body: 'version three',
    });
    expect(v3.latestVersionNumber).toBe(3);
    const v3VersionId = v3.latestVersionId;
    // Projects: P1 unpinned with auto-apply on, P2 pinned to v3 with auto-apply on
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: created.id, enabled: true });
    fx.svc.projects.toggleItem(P2, { expectedToken: 'rev:0', itemId: created.id, enabled: true });
    const p2State = fx.svc.projects.getState(P2);
    fx.svc.projects.setPin(P2, { expectedToken: p2State.token, itemId: created.id, versionId: v3VersionId });
    fx.svc.projects.setAutoApply(P1, { expectedToken: fx.svc.projects.getState(P1).token, autoApply: true });
    fx.svc.projects.setAutoApply(P2, { expectedToken: fx.svc.projects.getState(P2).token, autoApply: true });
    await fx.svc.applyEngine.waitForIdle();
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('version three');
    expect(readFileSync(join(fx.target(P2), 'context', 'ctx.md'), 'utf8')).toBe('version three');
    const p1Ops = fx.svc.applyEngine.listOperations(P1).total;
    const p2Ops = fx.svc.applyEngine.listOperations(P2).total;
    // Restore older v1 as new latest version
    const itemNow = fx.svc.library.getItem(created.id);
    const restored = fx.svc.library.restoreItemVersion(created.id, v1VersionId, itemNow.token);
    expect(restored.latestVersionNumber).toBe(4);
    expect(restored.latestVersionId).not.toBe(v1VersionId);
    expect(restored.provenance).toEqual(provenance);
    expect(restored.content.body).toBe('version one');
    const versions = fx.svc.library.listVersions(created.id).sort((a, b) => a.versionNumber - b.versionNumber);
    expect(versions.map((v) => v.versionNumber)).toEqual([1, 2, 3, 4]);
    expect(versions[3]!.restoredFrom).toBe(v1VersionId);
    // Older version records remain immutable in history
    expect(fx.svc.library.getVersion(created.id, v1VersionId).content.body).toBe('version one');
    expect(fx.svc.library.getVersion(created.id, v2VersionId).content.body).toBe('version two');
    expect(fx.svc.library.getVersion(created.id, v3VersionId).content.body).toBe('version three');
    expect(fx.svc.library.getVersion(created.id, v1VersionId).version.metadata.provenance).toEqual(provenance);
    const revisions = fx.svc.library.itemRevisionHistory(created.id);
    expect(revisions.items[0]).toMatchObject({
      kind: 'item.restored',
      restoredFrom: v1VersionId,
      itemId: created.id,
    });
    expect(JSON.stringify(revisions)).not.toContain('version one'); // payload stores metadata/hashes, not body
    // Unpinned P1 becomes pending and auto-applies restored content; pinned P2 stays on v3 without new apply.
    await fx.svc.applyEngine.waitForIdle();
    expect(readFileSync(join(fx.target(P1), 'context', 'ctx.md'), 'utf8')).toBe('version one');
    expect(fx.svc.applyEngine.listOperations(P1).total).toBe(p1Ops + 1);
    expect(fx.svc.projects.getState(P1).pendingUpdateCount).toBe(0);
    expect(readFileSync(join(fx.target(P2), 'context', 'ctx.md'), 'utf8')).toBe('version three');
    expect(fx.svc.applyEngine.listOperations(P2).total).toBe(p2Ops);
    expect(fx.svc.projects.getState(P2).refStates[0]).toMatchObject({
      pinned: true,
      versionId: v3VersionId,
      pendingUpdate: false,
    });
    // Stale expected-state restore is rejected without a new version or revision
    const staleToken = fx.svc.library.getItem(created.id).token;
    const latest = fx.svc.library.restoreItemVersion(created.id, v2VersionId, staleToken);
    expect(latest.latestVersionNumber).toBe(5);
    expect(() => fx.svc.library.restoreItemVersion(created.id, v3VersionId, staleToken)).toThrow(/changed since/);
    expect(fx.svc.library.listVersions(created.id).length).toBe(5);
    // Restoring a version with archived item is rejected while history remains visible
    await fx.svc.applyEngine.waitForIdle();
    // Release references so the item can be archived
    fx.svc.projects.toggleItem(P1, { expectedToken: fx.svc.projects.getState(P1).token, itemId: created.id, enabled: false });
    fx.svc.projects.toggleItem(P2, { expectedToken: fx.svc.projects.getState(P2).token, itemId: created.id, enabled: false });
    const archived = fx.svc.library.archiveItem(created.id, fx.svc.library.getItem(created.id).token);
    expect(archived.archivedAt).toBeTruthy();
    expect(() => fx.svc.library.restoreItemVersion(created.id, v1VersionId, archived.token)).toThrow(/Archived/);
    expect(fx.svc.library.listVersions(created.id).length).toBe(5);
    expect(fx.svc.library.itemRevisionHistory(created.id).items.some((r) => r.kind === 'item.archived')).toBe(true);
    expect(fx.svc.library.listVersions(created.id).length).toBeGreaterThan(0);
    fx.svc.close();
  });
});

describe('profile revision restore', () => {
  it('restores an older selection as a new revision without changing project Current, making matched projects headless', () => {
    const fx = setup([P1]);
    const a = fx.svc.library.createItem({ category: 'context', slug: 'a', displayName: 'A', body: 'a' });
    const b = fx.svc.library.createItem({ category: 'context', slug: 'b', displayName: 'B', body: 'b' });
    const profile = fx.svc.profiles.createProfile({ name: 'Template', description: 'desc' });
    const firstRev = fx.svc.profiles.revisionHistory(profile.id).items[0]!;
    const toggled = fx.svc.profiles.toggleItem(profile.id, {
      expectedToken: profile.token,
      itemId: a.id,
      enabled: true,
    });
    void toggled;
    const withA = fx.svc.profiles.getProfile(profile.id, false);
    const revWithA = fx.svc.profiles.revisionHistory(profile.id).items[0]!;
    fx.svc.profiles.toggleItem(profile.id, {
      expectedToken: withA.token,
      itemId: b.id,
      enabled: true,
    });
    // Project Current matches profile [a,b] and is applied
    fx.svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: a.id, enabled: true });
    fx.svc.projects.toggleItem(P1, { expectedToken: fx.svc.projects.getState(P1).token, itemId: b.id, enabled: true });
    expect(fx.svc.projects.getState(P1).matchedProfileId).toBe(profile.id);
    expect(fx.svc.projects.getState(P1).headless).toBe(false);
    // apply initial via explicit? not needed; check live files unchanged on profile restore by writing current files
    const currentBefore = fx.svc.projects.getState(P1);
    const revisionCountBefore = fx.svc.profiles.revisionHistory(profile.id).total;
    const profileNow = fx.svc.profiles.getProfile(profile.id, false);
    const restored = fx.svc.profiles.restoreProfileRevision(profile.id, {
      expectedToken: profileNow.token,
      revisionId: revWithA.id,
    });
    expect(restored.enabled).toEqual({ config: [], context: [a.id], skill: [], agent: [] });
    expect(restored.name).toBe('Template');
    expect(restored.description).toBe('desc');
    expect(restored.token).not.toBe(profileNow.token);
    const revisions = fx.svc.profiles.revisionHistory(profile.id);
    expect(revisions.total).toBe(revisionCountBefore + 1);
    expect(revisions.items[0]).toMatchObject({
      kind: 'profile.restored',
      restoredFrom: revWithA.id,
      profileId: profile.id,
    });
    // Old revisions still present/immutable
    const allRevs = revisions.items.map((r) => r.id);
    expect(allRevs).toContain(firstRev.id);
    expect(allRevs).toContain(revWithA.id);
    // Project Current untouched but matching/headless computed from new saved profile
    expect(fx.svc.projects.getState(P1)).toMatchObject({
      token: currentBefore.token,
      current: currentBefore.current,
      headless: true,
      matchedProfileId: null,
    });
    // Stale expected-state restore rejected and appends nothing
    expect(() =>
      fx.svc.profiles.restoreProfileRevision(profile.id, {
        expectedToken: profileNow.token,
        revisionId: firstRev.id,
      }),
    ).toThrow(AppError);
    expect(fx.svc.profiles.revisionHistory(profile.id).total).toBe(revisionCountBefore + 1);
    // Restoring a not-found/foreign revision rejected; archived profile restore rejected
    expect(() =>
      fx.svc.profiles.restoreProfileRevision(profile.id, {
        expectedToken: restored.token,
        revisionId: 'does-not-exist',
      }),
    ).toThrow(/not found/);
    // Archived item in old revision prevents restoring that selection
    const oldProfile2 = fx.svc.profiles.createProfile({ name: 'Old' });
    const c = fx.svc.library.createItem({ category: 'context', slug: 'c', displayName: 'C', body: 'c' });
    const withCToken = fx.svc.profiles.getProfile(oldProfile2.id, false).token;
    const withC = fx.svc.profiles.toggleItem(oldProfile2.id, {
      expectedToken: withCToken,
      itemId: c.id,
      enabled: true,
    });
    const revWithC = fx.svc.profiles.revisionHistory(oldProfile2.id).items[0]!;
    const removed = fx.svc.profiles.toggleItem(oldProfile2.id, {
      expectedToken: withC.token,
      itemId: c.id,
      enabled: false,
    });
    fx.svc.library.archiveItem(c.id, fx.svc.library.getItem(c.id).token);
    expect(() =>
      fx.svc.profiles.restoreProfileRevision(oldProfile2.id, {
        expectedToken: removed.token,
        revisionId: revWithC.id,
      }),
    ).toThrow(/Archived/);
    // Archive profile then reject restore while history remains visible
    const archivedProfile = fx.svc.profiles.archiveProfile(oldProfile2.id, removed.token);
    expect(() =>
      fx.svc.profiles.restoreProfileRevision(oldProfile2.id, {
        expectedToken: archivedProfile.token,
        revisionId: revWithC.id,
      }),
    ).toThrow(/Archived/);
    expect(fx.svc.profiles.revisionHistory(oldProfile2.id).total).toBeGreaterThan(0);
    fx.svc.close();
  });
});
