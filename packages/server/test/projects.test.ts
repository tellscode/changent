import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerConfig } from '../src/config.js';
import { createServices } from '../src/services.js';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'changent-projects-'));
  temps.push(dir);
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const manifestPath = join(dir, 'access.json');
  const projects = [
    { id: P1, name: 'alpha', slug: 'alpha', containerTargetPath: `/targets/${P1}/.opencode` },
    { id: P2, name: 'beta', slug: 'beta', containerTargetPath: `/targets/${P2}/.opencode` },
  ];
  writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, projects }));
  const config: ServerConfig = {
    port: 0,
    host: '127.0.0.1',
    dataDir,
    targetsRoot: join(dir, 'targets'),
    manifestPath,
    masterKeyPath: join(dir, 'key'),
    allowedHosts: [],
    version: '1.0.0',
  };
  const svc = createServices(dataDir, config);
  return { svc, dir };
}

describe('per-project Current, pins, headless, and triggers', () => {
  it('keeps independent Current selections, pins, and profile matching', () => {
    const { svc } = setup();
    const item = svc.library.createItem({
      category: 'context',
      slug: 'ctx',
      displayName: 'Context',
      body: 'body {{secret:API_KEY}}',
    });
    const profile = svc.profiles.createProfile({ name: 'Default' });
    svc.profiles.toggleItem(profile.id, { expectedToken: profile.token, itemId: item.id, enabled: true });

    const s1 = svc.projects.getState(P1);
    expect(s1.headless).toBe(true);
    expect(s1.matchedProfileId).toBeNull();
    expect(s1.token).toBe('rev:0');
    const toggled = svc.projects.toggleItem(P1, { expectedToken: s1.token, itemId: item.id, enabled: true });
    expect(toggled.headless).toBe(false);
    expect(toggled.matchedProfileId).toBe(profile.id);
    expect(toggled.matchedProfileName).toBe('Default');
    expect(svc.projects.getState(P2).headless).toBe(true);
    expect(svc.projects.getState(P2).current.refs).toEqual([]);
    const before = svc.revisions.list().total;
    expect(() => svc.projects.toggleItem(P1, { expectedToken: s1.token, itemId: item.id, enabled: false })).toThrow(
      /changed since/,
    );
    expect(svc.revisions.list().total).toBe(before);
    const edited = svc.profiles.toggleItem(profile.id, {
      expectedToken: svc.profiles.getProfile(profile.id, false).token,
      itemId: item.id,
      enabled: false,
    });
    expect(edited.enabled.context).toEqual([]);
    expect(svc.projects.getState(P1).headless).toBe(true);
    expect(svc.projects.getState(P1).current.refs.map((r) => r.itemId)).toEqual([item.id]);
    svc.close();
  });

  it('marks unpinned refs update-pending after a new item version while pinned refs stay unchanged', () => {
    const { svc } = setup();
    const item = svc.library.createItem({ category: 'context', slug: 'ctx', displayName: 'Context', body: 'v1' });
    svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: item.id, enabled: true });
    svc.projects.toggleItem(P2, { expectedToken: 'rev:0', itemId: item.id, enabled: true });
    const v1Id = item.latestVersionId;
    const p2State = svc.projects.getState(P2);
    const pinned = svc.projects.setPin(P2, { expectedToken: p2State.token, itemId: item.id, versionId: v1Id });
    expect(pinned.pinnedCount).toBe(1);
    expect(pinned.headless).toBe(true);
    const updatedItem = svc.library.updateItem(item.id, { expectedToken: item.token, body: 'v2' });
    expect(updatedItem.latestVersionNumber).toBe(2);
    const p1 = svc.projects.getState(P1);
    expect(p1.refStates[0]).toMatchObject({
      itemId: item.id,
      pinned: false,
      versionId: null,
      latestVersionNumber: 2,
      pendingUpdate: true,
    });
    expect(p1.pendingUpdateCount).toBe(1);
    const p2 = svc.projects.getState(P2);
    expect(p2.refStates[0]).toMatchObject({
      pinned: true,
      versionId: v1Id,
      latestVersionNumber: 2,
      pendingUpdate: false,
    });
    expect(p2.pendingUpdateCount).toBe(0);
    const latest = svc.projects.updateToLatest(P2, { expectedToken: p2.token, itemId: item.id });
    expect(latest.pinnedCount).toBe(0);
    expect(latest.refStates[0]?.versionId).toBeNull();
    expect(latest.refStates[0]?.pendingUpdate).toBe(false);
    const profile = svc.profiles.createProfile({ name: 'Match' });
    svc.profiles.toggleItem(profile.id, { expectedToken: profile.token, itemId: item.id, enabled: true });
    expect(svc.projects.getState(P1).matchedProfileId).toBe(profile.id);
    expect(svc.projects.getState(P1).pendingUpdateCount).toBe(1);
    svc.close();
  });

  it('saves Current as a new profile without overwriting and drops pins in saved selection', () => {
    const { svc } = setup();
    const item = svc.library.createItem({ category: 'config', slug: 'cfg', displayName: 'Cfg', configKey: 'model', value: 'x' });
    const v1 = item.latestVersionId;
    svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: item.id, enabled: true });
    const state = svc.projects.getState(P1);
    svc.projects.setPin(P1, { expectedToken: state.token, itemId: item.id, versionId: v1 });
    const pinnedState = svc.projects.getState(P1);
    const saved = svc.projects.saveCurrentAsProfile(P1, {
      expectedToken: pinnedState.token,
      name: 'Saved Current',
      description: 'from current',
    });
    expect(saved.name).toBe('Saved Current');
    const profile = svc.profiles.getProfile(saved.profileId, false);
    expect(profile.enabled.config).toEqual([item.id]);
    expect(profile.description).toBe('from current');
    expect(() =>
      svc.projects.saveCurrentAsProfile(P1, { expectedToken: pinnedState.token, name: 'Saved Current' }),
    ).toThrow(/already exists/);
    expect(svc.projects.getState(P1).pinnedCount).toBe(1);
    svc.close();
  });

  it('prepares profile apply preview and replaces Current with latest refs', () => {
    const { svc } = setup();
    const item = svc.library.createItem({ category: 'context', slug: 'c', displayName: 'C', body: 'v1' });
    const profile = svc.profiles.createProfile({ name: 'P' });
    svc.profiles.toggleItem(profile.id, { expectedToken: profile.token, itemId: item.id, enabled: true });
    const preview = svc.projects.prepareProfileApply(P1, profile.id);
    expect(preview.requiresConfirmation).toBe(true);
    const replaced = svc.projects.replaceCurrentWithProfile(P1, profile.id);
    expect(replaced.matchedProfileId).toBe(profile.id);
    expect(replaced.headless).toBe(false);
    expect(replaced.current.refs).toEqual([{ itemId: item.id, versionId: null }]);
    const afterPreview = svc.projects.prepareProfileApply(P1, profile.id);
    expect(afterPreview.requiresConfirmation).toBe(false);
    svc.projects.setPin(P1, {
      expectedToken: replaced.token,
      itemId: item.id,
      versionId: item.latestVersionId,
    });
    expect(svc.projects.prepareProfileApply(P1, profile.id).requiresConfirmation).toBe(true);
    expect(svc.projects.getState(P2).current.refs).toEqual([]);
    const latest = svc.profiles.getProfile(profile.id, false);
    svc.profiles.archiveProfile(profile.id, latest.token);
    expect(() => svc.projects.prepareProfileApply(P1, profile.id)).toThrow(/Archived/);
    expect(() => svc.projects.replaceCurrentWithProfile(P1, profile.id)).toThrow(/Archived/);
    svc.close();
  });

  it('computes affected-project trigger sets for item, credential, and Current changes', () => {
    const { svc } = setup();
    const item = svc.library.createItem({
      category: 'context',
      slug: 'ctx',
      displayName: 'Ctx',
      body: 'use {{secret:API_KEY}} and {{{{secret:LITERAL}}}}',
    });
    svc.projects.toggleItem(P1, { expectedToken: 'rev:0', itemId: item.id, enabled: true });
    const p2 = svc.projects.toggleItem(P2, { expectedToken: 'rev:0', itemId: item.id, enabled: true });
    svc.projects.setAutoApply(P2, { expectedToken: p2.token, autoApply: true });
    expect(svc.projects.affectedByItemChange(item.id)).toEqual([
      { projectId: P1, autoApply: false },
      { projectId: P2, autoApply: true },
    ]);
    expect(svc.projects.affectedByCredentialChange('API_KEY')).toEqual([
      { projectId: P1, autoApply: false },
      { projectId: P2, autoApply: true },
    ]);
    expect(svc.projects.affectedByCredentialChange('LITERAL')).toEqual([]);
    expect(svc.projects.affectedByCredentialChange('OTHER')).toEqual([]);
    expect(svc.projects.affectedByCurrentChange(P1)).toEqual([{ projectId: P1, autoApply: false }]);
    const st = svc.projects.getState(P1);
    svc.projects.setPin(P1, { expectedToken: st.token, itemId: item.id, versionId: item.latestVersionId });
    expect(svc.projects.affectedByItemChange(item.id)).toEqual([{ projectId: P2, autoApply: true }]);
    expect(() => svc.projects.getState('33333333-3333-4333-8333-333333333333')).toThrow(/not authorized/);
    svc.close();
  });
});
