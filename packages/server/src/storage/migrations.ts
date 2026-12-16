export interface Migration {
  version: number;
  name: string;
  sql: string;
  /** Destructive migrations trigger a database file backup before applying. */
  destructive?: boolean;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_metadata',
    sql: `
      CREATE TABLE app_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'revisions_and_versions',
    sql: `
      CREATE TABLE revisions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        timestamp TEXT NOT NULL,
        kind TEXT NOT NULL,
        project_id TEXT,
        item_id TEXT,
        profile_id TEXT,
        credential_id TEXT,
        parent_seq INTEGER,
        restored_from TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX idx_revisions_project ON revisions(project_id, seq);
      CREATE INDEX idx_revisions_item ON revisions(item_id, seq);
      CREATE INDEX idx_revisions_profile ON revisions(profile_id, seq);
      CREATE TRIGGER revisions_no_update BEFORE UPDATE ON revisions
      BEGIN SELECT RAISE(ABORT, 'revisions are append-only'); END;
      CREATE TRIGGER revisions_no_delete BEFORE DELETE ON revisions
      BEGIN SELECT RAISE(ABORT, 'revisions are append-only'); END;

      CREATE TABLE versions (
        id TEXT PRIMARY KEY,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        version_number INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        restored_from TEXT,
        UNIQUE(resource_type, resource_id, version_number)
      );
      CREATE INDEX idx_versions_resource ON versions(resource_type, resource_id, version_number);
      CREATE TRIGGER versions_no_update BEFORE UPDATE ON versions
      BEGIN SELECT RAISE(ABORT, 'versions are immutable'); END;
      CREATE TRIGGER versions_no_delete BEFORE DELETE ON versions
      BEGIN SELECT RAISE(ABORT, 'versions are immutable'); END;
    `,
  },
];
