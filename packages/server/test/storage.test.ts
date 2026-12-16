import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { MetadataDatabase } from '../src/storage/database.js';
import { BlobStore } from '../src/storage/blobs.js';

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'changent-storage-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('metadata database', () => {
  it('initializes cleanly, repeats startup idempotently, and secures permissions', () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, 'unrelated.txt'), 'x');
    const first = new MetadataDatabase({ dataDir });
    first.setMeta('k', 'v');
    const perms = first.permissions;
    expect(perms.fileMode).toBe(0o600);
    expect(perms.dirMode).toBe(0o700);
    expect(statSync(join(dataDir, 'blobs')).mode & 0o777).toBe(0o700);
    expect(statSync(join(dataDir, 'tmp')).mode & 0o777).toBe(0o700);
    first.close();

    const second = new MetadataDatabase({ dataDir });
    expect(second.getMeta('k')).toBe('v');
    const journal = second.db.pragma('journal_mode', { simple: true });
    expect(String(journal).toLowerCase()).toBe('wal');
    const count = second.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number };
    expect(count.n).toBeGreaterThanOrEqual(2);
    second.close();
    expect(existsSync(join(dataDir, 'unrelated.txt'))).toBe(true);
  });

  it('rolls back a failed migration completely and preserves prior schema', () => {
    const dataDir = tempDir();
    const migrations = [
      { version: 1, name: 'base', sql: 'CREATE TABLE good (id TEXT PRIMARY KEY);' },
      {
        version: 2,
        name: 'broken',
        sql: 'CREATE TABLE partial (id TEXT); INSERT INTO missing_table VALUES (1);',
      },
    ];
    expect(() => new MetadataDatabase({ dataDir, migrations })).toThrow(/Migration 2/);
    const raw = new Database(join(dataDir, 'changent.sqlite3'), { readonly: true });
    const tables = raw
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).not.toContain('partial');
    expect(tables.map((t) => t.name)).toContain('good');
    const applied = raw.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{
      version: number;
    }>;
    expect(applied).toEqual([{ version: 1 }]);
    raw.close();
  });

  it('backs up the database before a destructive migration', () => {
    const dataDir = tempDir();
    const base = [{ version: 1, name: 'base', sql: 'CREATE TABLE good (id TEXT PRIMARY KEY); CREATE TABLE app_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);' }];
    const first = new MetadataDatabase({ dataDir, migrations: base });
    first.setMeta('k', 'v');
    first.close();
    const next = [
      ...base,
      { version: 2, name: 'destructive', sql: 'DROP TABLE good; CREATE TABLE good2 (id TEXT);', destructive: true },
    ];
    const second = new MetadataDatabase({ dataDir, migrations: next });
    second.close();
    const backups = readdirSync(join(dataDir, 'backups'));
    expect(backups.length).toBe(1);
    expect(backups[0]).toMatch(/^pre-migration-v1-.*\.sqlite3$/);
    expect(statSync(join(dataDir, 'backups', backups[0]!)).mode & 0o777).toBe(0o600);
  });

  it('rolls back a logical transaction on failure', () => {
    const dataDir = tempDir();
    const db = new MetadataDatabase({ dataDir });
    try {
      db.transaction(() => {
        db.setMeta('a', '1');
        throw new Error('abort');
      });
    } catch {
      // expected
    }
    expect(db.getMeta('a')).toBeNull();
    db.setMeta('a', '2');
    expect(db.getMeta('a')).toBe('2');
    db.close();
  });
});

describe('blob store', () => {
  it('stores content by SHA-256, deduplicates, verifies, and secures modes', () => {
    const dataDir = tempDir();
    new MetadataDatabase({ dataDir }).close();
    const store = new BlobStore({ dataDir });
    const data = Buffer.from('hello world');
    const first = store.put(data);
    expect(first.deduplicated).toBe(false);
    expect(first.hash).toBe('b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9');
    expect(store.get(first.hash)?.equals(data)).toBe(true);
    expect(store.verify(first.hash)).toBe(true);
    expect(store.blobMode(first.hash)).toBe(0o600);
    expect(statSync(join(dataDir, 'blobs', first.hash.slice(0, 2))).mode & 0o777).toBe(0o700);
    const second = store.put('hello world');
    expect(second).toMatchObject({ hash: first.hash, deduplicated: true });
    expect(store.get('0'.repeat(64))).toBeNull();
    expect(store.verify('0'.repeat(64))).toBe(false);
    expect(() => store.blobPath('../escape')).toThrow();
  });

  it('never exposes partial temp files as committed blobs', () => {
    const dataDir = tempDir();
    new MetadataDatabase({ dataDir }).close();
    const faulting = new BlobStore({
      dataDir,
      faultInjector: (stage) => {
        if (stage === 'afterTempWrite') throw new Error('simulated crash');
      },
    });
    expect(() => faulting.put('secret-temp-content')).toThrow(/simulated crash/);
    const hash = BlobStore.hash(Buffer.from('secret-temp-content'));
    expect(faulting.has(hash)).toBe(false);
    // An in-process failure cleans its own temp file; a hard crash can leave one behind.
    expect(readdirSync(join(dataDir, 'tmp')).filter((n) => n.startsWith('.blob-')).length).toBe(0);
    const staleTemp = join(dataDir, 'tmp', '.blob-stale-crash.tmp');
    writeFileSync(staleTemp, 'leftover', { mode: 0o600 });
    expect(statSync(staleTemp).mode & 0o777).toBe(0o600);
    const clean = new BlobStore({ dataDir });
    expect(clean.cleanupTemps()).toBe(1);
    expect(readdirSync(join(dataDir, 'tmp'))).toEqual([]);
    const result = clean.put('secret-temp-content');
    expect(result.hash).toBe(hash);
    expect(clean.verify(hash)).toBe(true);
  });

  it('handles fault after rename with a valid committed blob', () => {
    const dataDir = tempDir();
    new MetadataDatabase({ dataDir }).close();
    const store = new BlobStore({
      dataDir,
      faultInjector: (stage) => {
        if (stage === 'afterRename') throw new Error('crash after rename');
      },
    });
    expect(() => store.put('post-rename')).toThrow(/crash after rename/);
    const hash = BlobStore.hash(Buffer.from('post-rename'));
    expect(store.has(hash)).toBe(true);
    expect(store.verify(hash)).toBe(true);
    const retry = new BlobStore({ dataDir }).put('post-rename');
    expect(retry.deduplicated).toBe(true);
  });

  it('rejects impossible existing corrupt blob and survives read-only temp?', () => {
    const dataDir = tempDir();
    new MetadataDatabase({ dataDir }).close();
    const store = new BlobStore({ dataDir });
    const { hash } = store.put('original');
    chmodSync(store.blobPath(hash), 0o600);
    // Corrupt the committed blob on disk; put must refuse to silently dedupe.
    const path = store.blobPath(hash);
    rmSync(path);
    writeFileSync(path, 'tampered');
    expect(() => store.put('original')).toThrow(/Corrupt existing blob/);
  });
});
