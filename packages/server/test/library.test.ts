import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import type { ServerConfig } from '../src/config.js';
import { createServices, type AppServices } from '../src/services.js';
import { AppError } from '../src/errors.js';
import { stateTokenFor } from '@changent/shared';

const PID = '11111111-1111-4111-8111-111111111111';
const temps: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'changent-lib-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function services(): { svc: AppServices; dir: string } {
  const dir = tempDir();
  return { svc: createServices(dir), dir };
}

describe('config-block and context-document library', () => {
  it('validates config block keys and values and allows equal keys across blocks', () => {
    const { svc } = services();
    expect(() =>
      svc.library.createItem({ category: 'config', slug: 'bad', displayName: 'Bad', configKey: '', value: 1 }),
    ).toThrow(AppError);
    expect(() =>
      svc.library.createItem({
        category: 'config',
        slug: 'bad',
        displayName: 'Bad',
        configKey: 'x'.repeat(129),
        value: 1,
      }),
    ).toThrow(/at most 128/);
    expect(() =>
      svc.library.createItem({
        category: 'config',
        slug: 'bad',
        displayName: 'Bad',
        configKey: 'bad\u0001key',
        value: 1,
      }),
    ).toThrow(/control/);
    expect(() =>
      svc.library.createItem({
        category: 'config',
        slug: 'bad',
        displayName: 'Bad',
        configKey: 'instructions',
        value: [],
      }),
    ).toThrow(/reserved/);

    const a = svc.library.createItem({
      category: 'config',
      slug: 'provider-a',
      displayName: 'Provider A',
      configKey: 'provider',
      value: { api: '{{secret:provider_key}}', nested: [1, true, null, 'x'] },
    });
    const b = svc.library.createItem({
      category: 'config',
      slug: 'provider-b',
      displayName: 'Provider B',
      configKey: 'provider',
      value: 'string-value',
    });
    expect(a.content.configKey).toBe('provider');
    expect(a.content.value).toEqual({ api: '{{secret:provider_key}}', nested: [1, true, null, 'x'] });
    expect(b.content.value).toBe('string-value');
    expect(a.latestVersionId).not.toBe(b.latestVersionId);
    // same slug in different categories is allowed
    const ctx = svc.library.createItem({
      category: 'context',
      slug: 'provider-a',
      displayName: 'Provider context',
      body: '# Context\n\nToken {{secret:provider_key}} stays a template.',
    });
    expect(ctx.category).toBe('context');
    svc.close();
  });

  it('rejects duplicate slugs per category and invalid slugs', () => {
    const { svc } = services();
    svc.library.createItem({
      category: 'context',
      slug: 'guide',
      displayName: 'Guide',
      body: 'hello',
    });
    expect(() =>
      svc.library.createItem({
        category: 'context',
        slug: 'guide',
        displayName: 'Guide 2',
        body: 'hello',
      }),
    ).toThrow(/already exists/);
    for (const slug of ['Bad', 'a_b', 'a--b', '-a', '']) {
      expect(() =>
        svc.library.createItem({
          category: 'context',
          slug,
          displayName: 'x',
          body: 'x',
        }),
      ).toThrow();
    }
    svc.close();
  });

  it('creates immutable versions, supports edit with stale state checks, and keeps slug immutable', () => {
    const { svc } = services();
    const item = svc.library.createItem({
      category: 'context',
      slug: 'notes',
      displayName: 'Notes',
      body: 'v1 body',
    });
    expect(item.token).toBe(stateTokenFor(1));
    expect(item.latestVersionNumber).toBe(1);
    const v1 = svc.library.getItem(item.id);
    const v1Id = v1.latestVersionId;

    expect(() =>
      svc.library.updateItem(item.id, { expectedToken: 'rev:999', body: 'nope' }),
    ).toThrow(/changed since/);

    const updated = svc.library.updateItem(item.id, {
      expectedToken: item.token,
      displayName: 'Notes edited',
      body: 'v2 body with {{secret:x}}',
    });
    expect(updated.latestVersionNumber).toBe(2);
    expect(updated.displayName).toBe('Notes edited');
    expect(updated.slug).toBe('notes');
    expect(updated.content.body).toBe('v2 body with {{secret:x}}');
    expect(svc.library.getVersion(item.id, v1Id).content.body).toBe('v1 body');
    expect(svc.library.listVersions(item.id).length).toBe(2);
    // Archived excluded from new selection & cannot gain versions
    svc.library.archiveItem(item.id, updated.token);
    expect(() => svc.library.listItems().items.find((i) => i.id === item.id)).not.toThrow();
    expect(svc.library.listItems().items.some((i) => i.id === item.id)).toBe(false);
    expect(svc.library.listItems({ includeArchived: true }).items.some((i) => i.id === item.id)).toBe(true);
    expect(() => svc.library.updateItem(item.id, { expectedToken: 'rev:1', body: 'v3' })).toThrow(/Archived/);
    svc.close();
  });

  it('blocks archive while referenced by profiles or project Current, with IDs reported; archives after release', () => {
    const { svc } = services();
    const item = svc.library.createItem({
      category: 'context',
      slug: 'ctx',
      displayName: 'Context',
      body: 'text',
    });
    const profileId = 'profile-1';
    svc.database.db
      .prepare(
        'INSERT INTO profiles (id, name, name_lower, description, enabled_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(profileId, 'Default', 'default', null, JSON.stringify({ config: [], context: [item.id], skill: [], agent: [] }), new Date().toISOString());
    svc.database.db
      .prepare('INSERT INTO project_states (project_id, current_json, auto_apply, current_seq, updated_at) VALUES (?, ?, 0, 0, ?)')
      .run(PID, JSON.stringify({ refs: [{ itemId: item.id, versionId: null }] }), new Date().toISOString());

    let error: unknown;
    try {
      svc.library.archiveItem(item.id, item.token);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).details).toEqual({ profileIds: [profileId], projectIds: [PID] });
    expect(svc.library.listItems().items[0]).toMatchObject({
      referenceCount: 2,
      profileIds: [profileId],
      projectIds: [PID],
      unattached: false,
    });
    // Unattached library-only item
    const lone = svc.library.createItem({
      category: 'context',
      slug: 'lone',
      displayName: 'Lone',
      body: 'x',
    });
    expect(svc.library.listItems().items.find((i) => i.id === lone.id)?.unattached).toBe(true);

    svc.database.db.prepare('DELETE FROM profiles').run();
    svc.database.db.prepare('DELETE FROM project_states').run();
    const archived = svc.library.archiveItem(item.id, item.token);
    expect(archived.archivedAt).toBeTruthy();
    svc.close();
  });

  it('lists with filters, search, and bounded pagination', () => {
    const { svc } = services();
    for (let i = 0; i < 5; i += 1) {
      svc.library.createItem({
        category: 'context',
        slug: `ctx-${i}`,
        displayName: `Context ${i}`,
        body: `body ${i}`,
      });
    }
    svc.library.createItem({ category: 'config', slug: 'cfg', displayName: 'Config', configKey: 'model', value: 'x' });
    const page1 = svc.library.listItems({ limit: 2, offset: 0 });
    expect(page1.items.length).toBe(2);
    expect(page1.total).toBe(6);
    expect(page1.nextOffset).toBe(2);
    const contexts = svc.library.listItems({ category: 'context', q: 'Context 3' });
    expect(contexts.items.map((i) => i.slug)).toEqual(['ctx-3']);
    expect(() => svc.library.listItems({ limit: 201 })).toThrow();
    const configs = svc.library.listItems({ category: 'config' });
    expect(configs.items[0]?.configKey).toBe('model');
    svc.close();
  });

  it('serves shared-schema APIs with CSRF and stable errors over HTTP', async () => {
    const dir = tempDir();
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const manifestPath = join(dir, 'access.json');
    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, projects: [] }));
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
    const app: FastifyInstance = await buildApp({ config, dataDir, acquireLock: true });
    try {
      const headers = { host: '127.0.0.1' };
      const boot = await app.inject({ method: 'GET', url: '/api/bootstrap', headers });
      const csrf = boot.json().csrfToken as string;
      const authHeaders = { ...headers, 'x-changent-csrf': csrf };
      const created = await app.inject({
        method: 'POST',
        url: '/api/items',
        headers: authHeaders,
        payload: {
          category: 'config',
          slug: 'provider',
          displayName: 'Provider',
          configKey: 'provider',
          value: { api: 'x' },
        },
      });
      expect(created.statusCode).toBe(201);
      const item = created.json();
      expect(item.configKey).toBe('provider');

      const bad = await app.inject({
        method: 'POST',
        url: '/api/items',
        headers: authHeaders,
        payload: {
          category: 'config',
          slug: 'reserved',
          displayName: 'Reserved',
          configKey: 'instructions',
          value: [],
        },
      });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().code).toBe('validation_failed');

      const list = await app.inject({ method: 'GET', url: '/api/items?category=config', headers });
      expect(list.statusCode).toBe(200);
      expect(list.json().total).toBe(1);

      const patch = await app.inject({
        method: 'PATCH',
        url: `/api/items/${item.id}`,
        headers: authHeaders,
        payload: { expectedToken: item.token, value: { api: 'y' } },
      });
      expect(patch.statusCode).toBe(200);
      expect(patch.json().content.value).toEqual({ api: 'y' });

      const versions = await app.inject({
        method: 'GET',
        url: `/api/items/${item.id}/versions`,
        headers,
      });
      expect(versions.json().versions.length).toBe(2);

      const archive = await app.inject({
        method: 'POST',
        url: `/api/items/${item.id}/archive`,
        headers: authHeaders,
        payload: { expectedToken: patch.json().token },
      });
      expect(archive.statusCode).toBe(200);
      const missing = await app.inject({ method: 'GET', url: '/api/items/does-not-exist', headers });
      expect(missing.statusCode).toBe(404);
      expect(missing.json().code).toBe('not_found');
    } finally {
      await app.close();
    }
  });
});
