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
  {
    version: 3,
    name: 'library_profiles_projects',
    sql: `
      CREATE TABLE items (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        slug TEXT NOT NULL,
        display_name TEXT NOT NULL,
        description TEXT,
        created_at TEXT NOT NULL,
        archived_at TEXT,
        latest_version_id TEXT,
        UNIQUE(category, slug)
      );
      CREATE INDEX idx_items_category ON items(category);

      CREATE TABLE profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        name_lower TEXT NOT NULL UNIQUE,
        description TEXT,
        enabled_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        archived_at TEXT,
        current_seq INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE project_states (
        project_id TEXT PRIMARY KEY,
        current_json TEXT NOT NULL,
        auto_apply INTEGER NOT NULL DEFAULT 0,
        current_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 4,
    name: 'project_ref_baselines',
    sql: `
      ALTER TABLE project_states ADD COLUMN baseline_json TEXT NOT NULL DEFAULT '{}';
    `,
  },
  {
    version: 5,
    name: 'credentials',
    sql: `
      CREATE TABLE credentials (
        name TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
        project_id TEXT NOT NULL DEFAULT '',
        ciphertext TEXT NOT NULL,
        nonce TEXT NOT NULL,
        auth_tag TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope, project_id, name)
      );
      CREATE INDEX idx_credentials_name ON credentials(name);
    `,
  },
  {
    version: 6,
    name: 'managed_ownership_journals_preimages',
    sql: `
      CREATE TABLE managed_entries (
        project_id TEXT NOT NULL,
        path TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('file', 'dir')),
        content_hash TEXT,
        mode INTEGER NOT NULL,
        secret_bearing INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (project_id, path)
      );

      CREATE TABLE pre_images (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        path TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('baseline', 'drift')),
        blob_hash TEXT NOT NULL,
        nonce TEXT NOT NULL,
        auth_tag TEXT NOT NULL,
        plaintext_size INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE apply_journals (
        project_id TEXT PRIMARY KEY,
        journal_id TEXT NOT NULL UNIQUE,
        idempotency_key TEXT,
        desired_manifest_json TEXT NOT NULL,
        next_managed_json TEXT NOT NULL,
        stale_managed_json TEXT NOT NULL,
        staging_dir TEXT NOT NULL,
        backup_dir TEXT NOT NULL,
        takeover_config INTEGER NOT NULL DEFAULT 0,
        baseline_preimage_id TEXT,
        committed_at TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        error_text TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 7,
    name: 'apply_snapshots_operations',
    sql: `
      CREATE TABLE apply_snapshots (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        current_seq INTEGER NOT NULL,
        trigger TEXT NOT NULL,
        source_profile_id TEXT,
        created_at TEXT NOT NULL,
        resolved_item_versions_json TEXT NOT NULL,
        files_json TEXT NOT NULL,
        directories_json TEXT NOT NULL,
        preimage_ids_json TEXT NOT NULL DEFAULT '[]',
        config_managed_next INTEGER NOT NULL
      );
      CREATE INDEX idx_apply_snapshots_project ON apply_snapshots(project_id, created_at DESC, id DESC);

      CREATE TABLE apply_operations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        trigger TEXT,
        status TEXT NOT NULL,
        idempotency_key TEXT,
        snapshot_id TEXT,
        revision_seq INTEGER,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        UNIQUE(project_id, idempotency_key)
      );
      CREATE INDEX idx_apply_ops_project ON apply_operations(project_id, created_at DESC, id DESC);
    `,
  },
];
