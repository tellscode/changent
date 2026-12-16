import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import type { ServerConfig } from '../src/config.js';
import { createServices } from '../src/services.js';
import { VaultUnavailableError } from '../src/vault.js';

const SENTINEL = 'SENTINEL-VAULT-6f0c9d3b-do-not-leak';
const PID = '11111111-1111-4111-8111-111111111111';
const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function setup(withKey = true) {
  const dir = mkdtempSync(join(tmpdir(), 'changent-vault-'));
  temps.push(dir);
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const keyPath = join(dir, 'master.key');
  if (withKey) {
    writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
    chmodSync(keyPath, 0o600);
  }
  const manifestPath = join(dir, 'access.json');
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schemaVersion: 1,
      projects: [{ id: PID, name: 'alpha', slug: 'alpha', containerTargetPath: `/targets/${PID}/.opencode` }],
    }),
  );
  const config: ServerConfig = {
    port: 0,
    host: '127.0.0.1',
    dataDir,
    targetsRoot: join(dir, 'targets'),
    manifestPath,
    masterKeyPath: keyPath,
    allowedHosts: [],
    version: '1.0.0',
  };
  const svc = createServices(dataDir, config);
  return { dir, dataDir, keyPath, config, svc };
}

function scanDirForSentinel(dir: string, needle: Buffer): string[] {
  const hits: string[] = [];
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else {
        const data = readFileSync(path);
        if (data.includes(needle)) hits.push(path);
      }
    }
  };
  walk(dir);
  return hits;
}

describe('encrypted credential vault', () => {
  it('stores global and project override values with precedence and unique nonces', () => {
    const { svc } = setup();
    expect(svc.vault.status()).toEqual({ status: 'available' });
    const global = svc.vault.setCredential({ name: 'API_KEY', value: SENTINEL, scope: 'global' });
    expect(global.usage).toBeDefined();
    expect(JSON.stringify(global)).not.toContain(SENTINEL);
    expect(svc.vault.resolveValue('API_KEY', PID)).toBe(SENTINEL);
    svc.vault.setCredential({ name: 'API_KEY', value: 'override-value', scope: 'project', projectId: PID });
    expect(svc.vault.resolveValue('API_KEY', PID)).toBe('override-value');
    expect(svc.vault.resolveValue('API_KEY')).toBe(SENTINEL);
    expect(svc.vault.resolveValue('API_KEY', '22222222-2222-4222-8222-222222222222')).toBe(SENTINEL);
    const rows = svc.database.db
      .prepare("SELECT scope, project_id, ciphertext, nonce FROM credentials WHERE name = 'API_KEY' ORDER BY scope")
      .all() as Array<{ scope: string; project_id: string; ciphertext: string; nonce: string }>;
    expect(rows.length).toBe(2);
    expect(rows[0]!.nonce).not.toBe(rows[1]!.nonce);
    expect(rows[0]!.ciphertext).not.toBe(rows[1]!.ciphertext);
    // Replacing creates a fresh nonce/ciphertext.
    const before = svc.database.db.prepare("SELECT nonce, ciphertext FROM credentials WHERE scope='global'").get() as {
      nonce: string;
      ciphertext: string;
    };
    svc.vault.setCredential({ name: 'API_KEY', value: SENTINEL, scope: 'global' });
    const after = svc.database.db.prepare("SELECT nonce, ciphertext FROM credentials WHERE scope='global'").get() as {
      nonce: string;
      ciphertext: string;
    };
    expect(after.nonce).not.toBe(before.nonce);
    expect(after.ciphertext).not.toBe(before.ciphertext);
    // Credential revisions are metadata-only
    const revisions = svc.revisions.list().items;
    expect(revisions.length).toBe(3);
    expect(revisions.every((r) => r.kind === 'credential.set')).toBe(true);
    expect(JSON.stringify(revisions)).not.toContain(SENTINEL);
    expect(JSON.stringify(revisions)).not.toContain('override-value');
    expect(JSON.stringify(svc.vault.listCredentials())).not.toContain(SENTINEL);
    expect(JSON.stringify(svc.vault.listCredentials())).not.toContain('override-value');
    // Deleting an override falls back to global.
    const deleted = svc.vault.deleteCredential({ name: 'API_KEY', scope: 'project', projectId: PID });
    expect(deleted.usage).toBeDefined();
    expect(svc.vault.resolveValue('API_KEY', PID)).toBe(SENTINEL);
    expect(() => svc.vault.deleteCredential({ name: 'API_KEY', scope: 'project', projectId: PID })).toThrow(/not found/);
  });

  it('tracks usage by items and projects and allows delete with usage metadata', () => {
    const { svc } = setup();
    const item = svc.library.createItem({
      category: 'context',
      slug: 'ctx',
      displayName: 'Context',
      body: 'Use {{secret:USED_KEY}} and {{{{secret:USED_KEY}}}} literal',
    });
    svc.projects.toggleItem(PID, { expectedToken: 'rev:0', itemId: item.id, enabled: true });
    svc.vault.setCredential({ name: 'USED_KEY', value: SENTINEL, scope: 'global' });
    const list = svc.vault.listCredentials();
    expect(list[0]?.usage.items.map((i) => i.id)).toEqual([item.id]);
    expect(list[0]?.usage.projects).toEqual([PID]);
    const deleted = svc.vault.deleteCredential({ name: 'USED_KEY', scope: 'global' });
    expect(deleted.usage.items.map((i) => i.id)).toEqual([item.id]);
    expect(JSON.stringify(deleted)).not.toContain(SENTINEL);
    svc.close();
  });

  it('handles missing key, wrong key, and tampered ciphertext as unavailable without detail leaks', () => {
    const missing = setup(false);
    expect(missing.svc.vault.status().status).toBe('unavailable');
    expect(() => missing.svc.vault.setCredential({ name: 'X', value: 'v', scope: 'global' })).toThrow(VaultUnavailableError);
    expect(() => missing.svc.vault.resolveValue('X')).toThrow(VaultUnavailableError);
    expect(missing.svc.vault.listCredentials()).toEqual([]);
    missing.svc.close();

    const { svc, keyPath } = setup();
    svc.vault.setCredential({ name: 'API_KEY', value: SENTINEL, scope: 'global' });
    const originalKey = readFileSync(keyPath);
    writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
    const wrong = svc.vault.status();
    expect(wrong.status).toBe('unavailable');
    expect(wrong.reason).not.toContain('GCM');
    expect(wrong.reason).not.toMatch(/[0-9a-f]{32}/);
    expect(() => svc.vault.resolveValue('API_KEY')).toThrow(VaultUnavailableError);
    writeFileSync(keyPath, originalKey, { mode: 0o600 });
    expect(svc.vault.status()).toEqual({ status: 'available' });
    expect(svc.vault.resolveValue('API_KEY')).toBe(SENTINEL);
    // Tamper with ciphertext tag -> unavailable, no plaintext fallback.
    svc.database.db
      .prepare("UPDATE credentials SET ciphertext = ? WHERE name = 'API_KEY'")
      .run(Buffer.from('tampered-bytes').toString('base64'));
    expect(svc.vault.status().status).toBe('unavailable');
    expect(() => svc.vault.resolveValue('API_KEY')).toThrow(VaultUnavailableError);
    // Clearing broken entries restores an available vault.
    svc.database.db.prepare('DELETE FROM credentials').run();
    expect(svc.vault.status()).toEqual({ status: 'available' });
    svc.close();
  });

  it('never copies the master key into /data and never writes the sentinel in plaintext anywhere', () => {
    const { svc, dataDir, keyPath } = setup();
    const keyBytes = readFileSync(keyPath);
    svc.vault.setCredential({ name: 'API_KEY', value: SENTINEL, scope: 'global' });
    svc.vault.setCredential({ name: 'OVERRIDE', value: `${SENTINEL}-override`, scope: 'project', projectId: PID });
    const item = svc.library.createItem({
      category: 'context',
      slug: 'ctx',
      displayName: 'Ctx',
      body: 'template {{secret:API_KEY}}',
    });
    svc.projects.toggleItem(PID, { expectedToken: 'rev:0', itemId: item.id, enabled: true });
    const files = readdirSync(dataDir);
    expect(files.some((f) => f.includes('master'))).toBe(false);
    expect(existsSync(join(dataDir, '.secrets'))).toBe(false);
    // Search all files under data for the sentinel and master key bytes.
    expect(scanDirForSentinel(dataDir, Buffer.from(SENTINEL))).toEqual([]);
    let keyMatch = false;
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        const st = statSync(path);
        if (st.isDirectory()) walk(path);
        else if (readFileSync(path).equals(keyBytes)) keyMatch = true;
      }
    };
    walk(dataDir);
    expect(keyMatch).toBe(false);
    // Savepoint WAL checkpoint flushes any pages; still no plaintext sentinel.
    svc.database.db.pragma('wal_checkpoint(TRUNCATE)');
    expect(scanDirForSentinel(dataDir, Buffer.from(SENTINEL))).toEqual([]);
    svc.close();
  });

  it('exposes write-only HTTP APIs and handles concurrent updates without leaking values', async () => {
    const { config, dataDir } = setup();
    const app: FastifyInstance = await buildApp({ config, dataDir, acquireLock: true });
    try {
      const host = { host: '127.0.0.1' };
      const boot = await app.inject({ method: 'GET', url: '/api/bootstrap', headers: host });
      expect(boot.json().vault.status).toBe('available');
      const csrf = boot.json().csrfToken as string;
      const headers = { ...host, 'x-changent-csrf': csrf };
      const create = await app.inject({
        method: 'POST',
        url: '/api/secrets',
        headers,
        payload: { name: 'API_KEY', value: SENTINEL, scope: 'global' },
      });
      expect(create.statusCode).toBe(201);
      expect(create.body).not.toContain(SENTINEL);
      expect(JSON.stringify(create.json())).not.toContain(SENTINEL);
      const list = await app.inject({ method: 'GET', url: '/api/secrets', headers: host });
      expect(list.body).not.toContain(SENTINEL);
      expect(list.json().credentials[0].name).toBe('API_KEY');
      expect(list.json().vault.status).toBe('available');
      const bootstrapAfter = await app.inject({ method: 'GET', url: '/api/bootstrap', headers: host });
      expect(bootstrapAfter.body).not.toContain(SENTINEL);
      // Concurrent replacements all succeed cleanly and leave a valid vault.
      const replacements = await Promise.all(
        ['value-one', 'value-two', 'value-three'].map((value) =>
          app.inject({
            method: 'POST',
            url: '/api/secrets',
            headers,
            payload: { name: 'API_KEY', value, scope: 'global' },
          }),
        ),
      );
      for (const res of replacements) {
        expect(res.statusCode).toBe(201);
        expect(res.body).not.toContain('value-');
      }
      // Error responses never include the submitted value.
      const invalid = await app.inject({
        method: 'POST',
        url: '/api/secrets',
        headers,
        payload: { name: '9bad', value: SENTINEL, scope: 'global' },
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.body).not.toContain(SENTINEL);
      const deleted = await app.inject({ method: 'DELETE', url: '/api/secrets/API_KEY', headers: { ...host, 'x-changent-csrf': csrf } });
      expect(deleted.statusCode).toBe(200);
      expect(deleted.body).not.toContain('value-');
      const missing = await app.inject({ method: 'GET', url: '/api/secrets/usage/NOPE', headers: host });
      expect(missing.json().usage).toEqual({ items: [], projects: [] });
      const noCsrf = await app.inject({
        method: 'POST',
        url: '/api/secrets',
        headers: host,
        payload: { name: 'API_KEY', value: SENTINEL, scope: 'global' },
      });
      expect(noCsrf.statusCode).toBe(403);
      expect(noCsrf.body).not.toContain(SENTINEL);
    } finally {
      await app.close();
    }
  });
});
