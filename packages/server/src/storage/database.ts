import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { MIGRATIONS, type Migration } from './migrations.js';

export interface StorageOptions {
  dataDir: string;
  migrations?: Migration[];
}

export interface MigrationResult {
  applied: number[];
  migrations: string[];
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

/**
 * SQLite metadata store with WAL journaling, transactional migrations, and
 * owner-only permissions. All paths are derived from the configured data dir.
 */
export class MetadataDatabase {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly backupDir: string;
  readonly db: Database.Database;

  constructor(options: StorageOptions) {
    this.dataDir = resolve(options.dataDir);
    ensurePrivateDir(this.dataDir);
    ensurePrivateDir(join(this.dataDir, 'tmp'));
    ensurePrivateDir(join(this.dataDir, 'blobs'));
    ensurePrivateDir(join(this.dataDir, 'backups'));
    this.backupDir = join(this.dataDir, 'backups');
    this.dbPath = join(this.dataDir, 'changent.sqlite3');

    this.db = new Database(this.dbPath);
    try {
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('foreign_keys = ON');
      this.db.pragma('busy_timeout = 5000');
      this.db.pragma('synchronous = FULL');
      this.secureFiles();
      this.runMigrations(options.migrations ?? MIGRATIONS);
      this.secureFiles();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private secureFiles(): void {
    for (const suffix of ['', '-wal', '-shm']) {
      const file = `${this.dbPath}${suffix}`;
      if (existsSync(file)) chmodSync(file, 0o600);
    }
  }

  private runMigrations(migrations: Migration[]): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
    const rows = this.db
      .prepare('SELECT version FROM schema_migrations ORDER BY version')
      .all() as Array<{ version: number }>;
    const applied = new Set(rows.map((r) => r.version));
    const pending = [...migrations]
      .filter((m) => !applied.has(m.version))
      .sort((a, b) => a.version - b.version);
    if (pending.length === 0) return;
    if (rows.length > 0 && pending.some((m) => m.destructive)) {
      this.backupDatabase(rows[rows.length - 1]?.version ?? 0);
    }
    for (const migration of pending) {
      const run = this.db.transaction(() => {
        this.db.exec(migration.sql);
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString());
      });
      try {
        run();
      } catch (error) {
        throw new Error(
          `Migration ${migration.version} (${migration.name}) failed: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
      }
    }
  }

  private backupDatabase(fromVersion: number): string {
    // Checkpoint WAL so the copied file is a consistent standalone database.
    this.db.pragma('wal_checkpoint(TRUNCATE)');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = join(this.backupDir, `pre-migration-v${fromVersion}-${stamp}.sqlite3`);
    copyFileSync(this.dbPath, target);
    chmodSync(target, 0o600);
    return target;
  }

  transaction<T>(fn: () => T): T {
    const wrapped = this.db.transaction(fn);
    return wrapped();
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM app_metadata WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO app_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
  }

  close(): void {
    this.db.close();
  }

  get permissions(): { fileMode: number; dirMode: number } {
    return {
      fileMode: statSync(this.dbPath).mode & 0o777,
      dirMode: statSync(this.dataDir).mode & 0o777,
    };
  }
}
