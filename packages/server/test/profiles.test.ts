import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServices } from '../src/services.js';
import { AppError } from '../src/errors.js';

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'changent-profile-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeItem(svc: ReturnType<typeof createServices>, category: 'config' | 'context', slug: string) {
  if (category === 'config') {
    return svc.library.createItem({
      category: 'config',
      slug,
      displayName: slug,
      configKey: `key-${slug}`,
      value: 'x',
    });
  }
  return svc.library.createItem({
    category: 'context',
    slug,
    displayName: slug,
    body: 'body',
  });
}

describe('saved profiles', () => {
  it('enforces unique case-insensitive names and supports rename/clone/archive', () => {
    const svc = createServices(tempDir());
    const a = svc.profiles.createProfile({ name: 'Default', description: 'base' });
    expect(a.token).toBe('rev:1');
    expect(() => svc.profiles.createProfile({ name: ' default ' })).toThrow(/already exists/);
    const b = svc.profiles.createProfile({ name: 'Other' });
    expect(() => svc.profiles.updateProfile(b.id, { expectedToken: b.token, name: 'DEFAULT' })).toThrow(/already exists/);
    const renamed = svc.profiles.updateProfile(b.id, { expectedToken: b.token, name: 'Staging', description: 'stage' });
    expect(renamed.name).toBe('Staging');
    expect(renamed.token).toBe('rev:3');
    const cloned = svc.profiles.cloneProfile(a.id, { expectedToken: a.token, name: 'Default Copy' });
    expect(cloned.enabled).toEqual(a.enabled);
    expect(cloned.id).not.toBe(a.id);
    expect(() => svc.profiles.cloneProfile(a.id, { expectedToken: a.token, name: 'Default Copy' })).toThrow(/already exists/);
    const archived = svc.profiles.archiveProfile(a.id, a.token);
    expect(archived.archivedAt).toBeTruthy();
    expect(svc.profiles.listProfiles().map((p) => p.name)).toEqual(['Default Copy', 'Staging']);
    expect(svc.profiles.listProfiles(true).length).toBe(3);
    expect(() => svc.profiles.updateProfile(a.id, { expectedToken: archived.token, name: 'X' })).toThrow(/Archived/);
    expect(() => svc.profiles.toggleItem(a.id, { expectedToken: archived.token, itemId: 'x', enabled: true })).toThrow(/Archived/);
    expect(() => svc.profiles.archiveProfile(a.id, archived.token)).toThrow(/Archived/);
    svc.close();
  });

  it('persists immediate toggles with independent selections/revisions and stale checks', () => {
    const svc = createServices(tempDir());
    const item = makeItem(svc, 'context', 'shared');
    const other = makeItem(svc, 'config', 'cfg');
    const p1 = svc.profiles.createProfile({ name: 'P1' });
    const p2 = svc.profiles.createProfile({ name: 'P2' });
    const t1 = svc.profiles.toggleItem(p1.id, { expectedToken: p1.token, itemId: item.id, enabled: true });
    expect(t1.enabled.context).toEqual([item.id]);
    expect(t1.token).not.toBe(p1.token);
    expect(svc.profiles.getEnabled(p2.id).context).toEqual([]);
    // stale token after first toggle rejected without new revision
    expect(() => svc.profiles.toggleItem(p1.id, { expectedToken: p1.token, itemId: other.id, enabled: true })).toThrow(
      AppError,
    );
    const t2 = svc.profiles.toggleItem(p1.id, { expectedToken: t1.token, itemId: other.id, enabled: true });
    expect(t2.enabled.config).toEqual([other.id]);
    expect(svc.profiles.toggleItem(p2.id, { expectedToken: p2.token, itemId: item.id, enabled: true }).enabled.context).toEqual([
      item.id,
    ]);
    const history = svc.profiles.revisionHistory(p1.id);
    expect(history.total).toBe(3); // created + 2 successful toggles; stale rejection appended nothing
    const kinds = history.items.map((r) => r.kind);
    expect(kinds.every((k) => k === 'profile.updated' || k === 'profile.created')).toBe(true);
    svc.close();
  });

  it('derives active/inactive views from non-archived items and blocks selecting archived items', () => {
    const svc = createServices(tempDir());
    const ctx = makeItem(svc, 'context', 'ctx');
    const cfg = makeItem(svc, 'config', 'cfg');
    const profile = svc.profiles.createProfile({ name: 'Views' });
    svc.profiles.toggleItem(profile.id, { expectedToken: profile.token, itemId: ctx.id, enabled: true });
    const view = svc.profiles.getProfile(profile.id) as {
      sections: {
        context: { active: Array<{ id: string }>; inactive: Array<{ id: string }> };
        config: { active: Array<{ id: string }>; inactive: Array<{ id: string }> };
      };
    };
    expect(view.sections.context.active.map((i) => i.id)).toEqual([ctx.id]);
    expect(view.sections.context.inactive).toEqual([]);
    expect(view.sections.config.inactive.map((i) => i.id)).toEqual([cfg.id]);
    expect(svc.profiles.deriveActiveInactive(profile.id, 'config')).toEqual({ active: [], inactive: [cfg.id] });

    // Referenced item cannot be archived until removed from the profile.
    expect(() => svc.library.archiveItem(ctx.id, ctx.token)).toThrow(AppError);
    const latestProfile = svc.profiles.getProfile(profile.id, false);
    const removed = svc.profiles.toggleItem(profile.id, {
      expectedToken: 'token' in latestProfile ? latestProfile.token : '',
      itemId: ctx.id,
      enabled: false,
    });
    expect(removed.enabled.context).toEqual([]);
    svc.library.archiveItem(ctx.id, ctx.token);
    const p3 = svc.profiles.createProfile({ name: 'P3' });
    expect(() => svc.profiles.toggleItem(p3.id, { expectedToken: p3.token, itemId: ctx.id, enabled: true })).toThrow(/Archived/);
    // Archived items cannot be newly enabled in another profile.
    const p2 = svc.profiles.createProfile({ name: 'P2' });
    expect(() => svc.profiles.toggleItem(p2.id, { expectedToken: p2.token, itemId: cfg.id, enabled: true })).not.toThrow();
    expect(() => svc.library.archiveItem(cfg.id, cfg.token)).toThrow(AppError);
  });
  it('archive profile never changes project Current', () => {
    const svc = createServices(tempDir());
    const profile = svc.profiles.createProfile({ name: 'Applied' });
    const pid = '11111111-1111-4111-8111-111111111111';
    svc.database.db
      .prepare('INSERT INTO project_states (project_id, current_json, auto_apply, current_seq, updated_at) VALUES (?, ?, 0, 0, ?)')
      .run(pid, JSON.stringify({ refs: [] }), new Date().toISOString());
    const before = svc.database.db.prepare('SELECT current_json FROM project_states WHERE project_id = ?').get(pid);
    svc.profiles.archiveProfile(profile.id, profile.token);
    expect(svc.database.db.prepare('SELECT current_json FROM project_states WHERE project_id = ?').get(pid)).toEqual(before);
    svc.close();
  });
});
