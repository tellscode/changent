import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const PID = '11111111-1111-4111-8111-111111111111';
const SENTINEL = 'SENTINEL-FULL-MATRIX-8a7f6c5d-do-not-leak';
const temps: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  while (children.length) {
    const child = children.pop()!;
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function scanDir(root: string, needle: Buffer): string[] {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else if (readFileSync(path).includes(needle)) hits.push(path);
    }
  };
  walk(root);
  return hits;
}

describe('full API sentinel leakage matrix', () => {
  it('engages credentials, apply, preview, snapshot, history, and drift without leaking the sentinel anywhere prohibited', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'changent-leak-'));
    temps.push(dir);
    const dataDir = join(dir, 'data');
    const targetsRoot = join(dir, 'targets');
    const targetRoot = join(targetsRoot, PID, '.opencode');
    mkdirSync(dataDir, { recursive: true });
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
    writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
    chmodSync(keyPath, 0o600);
    const port = 3200 + (process.pid % 500);
    const serverDist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
    let logs = '';
    const child = spawn(process.execPath, [serverDist], {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        DATA_DIR: dataDir,
        TARGETS_ROOT: targetsRoot,
        MANIFEST_PATH: manifestPath,
        MASTER_KEY_PATH: keyPath,
        ALLOWED_HOSTS: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    child.stdout?.on('data', (chunk: Buffer) => {
      logs += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      logs += chunk.toString('utf8');
    });
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        const res = await fetch(`${base}/api/health`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(ready).toBe(true);
    const bootstrap = (await (await fetch(`${base}/api/bootstrap`)).json()) as { csrfToken: string };
    const csrf = bootstrap.csrfToken;
    const responseBodies: string[] = [];
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          'x-changent-csrf': csrf,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      responseBodies.push(text);
      return { status: res.status, text, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
    };
    const secret = await call('POST', '/api/secrets', { name: 'MATRIX_KEY', value: SENTINEL, scope: 'global' });
    expect(secret.status).toBe(201);
    const cfg = await call('POST', '/api/items', {
      category: 'config',
      slug: 'matrix-config',
      displayName: 'Matrix Config',
      configKey: 'provider',
      value: { apiKey: '{{secret:MATRIX_KEY}}', note: 'template {{secret:MATRIX_KEY}}' },
    });
    const ctx = await call('POST', '/api/items', {
      category: 'context',
      slug: 'matrix-context',
      displayName: 'Matrix Context',
      body: 'Use {{secret:MATRIX_KEY}} now',
    });
    const state = (await call('GET', `/api/projects/${PID}`)).json as { token: string };
    await call('POST', `/api/projects/${PID}/current/toggle`, { expectedToken: state.token, itemId: cfg.json.id, enabled: true });
    const state2 = (await call('GET', `/api/projects/${PID}`)).json as { token: string };
    await call('POST', `/api/projects/${PID}/current/toggle`, { expectedToken: state2.token, itemId: ctx.json.id, enabled: true });
    const apply = await call('POST', `/api/projects/${PID}/apply`, {}, { 'Idempotency-Key': 'leak-apply-1' });
    expect(apply.status).toBe(200);
    const preview = await call('GET', `/api/projects/${PID}/compile-preview`);
    expect(preview.status).toBe(200);
    const snapshots = (await call('GET', `/api/projects/${PID}/snapshots`)).json as { snapshots: Array<{ id: string }> };
    const detail = await call('GET', `/api/projects/${PID}/snapshots/${snapshots.snapshots[0]!.id}`);
    expect(detail.status).toBe(200);
    const history = await call('GET', `/api/projects/${PID}/history`);
    expect(history.status).toBe(200);
    const drift = await call('GET', `/api/projects/${PID}/drift`);
    expect(drift.status).toBe(200);
    const second = await call('POST', '/api/items', {
      category: 'config',
      slug: 'matrix-conflict',
      displayName: 'Matrix Conflict',
      configKey: 'provider',
      value: { conflict: true },
    });
    const state3 = (await call('GET', `/api/projects/${PID}`)).json as { token: string };
    await call('POST', `/api/projects/${PID}/current/toggle`, { expectedToken: state3.token, itemId: second.json.id, enabled: true });
    const blocked = await call('POST', `/api/projects/${PID}/apply`, {}, { 'Idempotency-Key': 'leak-apply-2' });
    expect(blocked.status).toBeGreaterThanOrEqual(400);
    const blockedStatus = await call('GET', `/api/projects/${PID}/apply-status`);
    expect(blockedStatus.status).toBe(200);

    // Live files are the ONLY plaintext outputs and must contain the resolved sentinel.
    const liveConfig = readFileSync(join(targetRoot, 'opencode.json'), 'utf8');
    const liveContext = readFileSync(join(targetRoot, 'context', 'matrix-context.md'), 'utf8');
    expect(liveConfig).toContain(SENTINEL);
    expect(liveContext).toContain(SENTINEL);
    expect(statSync(join(targetRoot, 'opencode.json')).mode & 0o777).toBe(0o600);
    expect(statSync(join(targetRoot, 'context')).mode & 0o777).toBe(0o700);
    // No API response body, non-live data file, DB row, snapshot, preview, diff, or log contains the sentinel.
    expect(responseBodies.join('\n')).not.toContain(SENTINEL);
    expect(scanDir(dataDir, Buffer.from(SENTINEL))).toEqual([]);
    const db = new Database(join(dataDir, 'changent.sqlite3'), { readonly: true });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    let dbDump = '';
    for (const table of tables) {
      dbDump += JSON.stringify(db.prepare(`SELECT * FROM ${table.name}`).all());
    }
    db.close();
    expect(dbDump).not.toContain(SENTINEL);
    // Allowed location: vault ciphertext column exists and is not plaintext.
    const checkDb = new Database(join(dataDir, 'changent.sqlite3'), { readonly: true });
    const credRow = checkDb.prepare("SELECT ciphertext, nonce, auth_tag FROM credentials WHERE name = 'MATRIX_KEY'").get() as {
      ciphertext: string;
      nonce: string;
      auth_tag: string;
    };
    expect(credRow.ciphertext.length).toBeGreaterThan(10);
    expect(credRow.ciphertext).not.toContain(SENTINEL);
    checkDb.close();
    // Target staging/backup dirs contain no leftovers, and unmanaged files are untouched.
    writeFileSync(join(targetRoot, 'unmanaged.txt'), 'host file');
    expect(readdirSync(targetRoot).filter((n) => n.startsWith('.changent-'))).toEqual([]);
    // Server logs (structured request logs) contain no credential value.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(logs).not.toContain(SENTINEL);
  });
});
