import { randomUUID } from 'node:crypto';
import {
  RevisionInputSchema,
  RevisionListQuerySchema,
  RevisionSchema,
  validateRevisionPayload,
  type Revision,
  type RevisionInput,
  type RevisionListQuery,
} from '@changent/shared';
import { staleState, validation } from './http-errors.js';
import type { MetadataDatabase } from './storage/database.js';

interface RevisionRow {
  seq: number;
  id: string;
  timestamp: string;
  kind: string;
  project_id: string | null;
  item_id: string | null;
  profile_id: string | null;
  credential_id: string | null;
  parent_seq: number | null;
  restored_from: string | null;
  payload_json: string;
}

function rowToRevision(row: RevisionRow): Revision {
  return RevisionSchema.parse({
    id: row.id,
    seq: row.seq,
    timestamp: row.timestamp,
    kind: row.kind,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.item_id ? { itemId: row.item_id } : {}),
    ...(row.profile_id ? { profileId: row.profile_id } : {}),
    ...(row.credential_id ? { credentialId: row.credential_id } : {}),
    parentSeq: row.parent_seq,
    ...(row.restored_from ? { restoredFrom: row.restored_from } : {}),
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
  });
}

export interface RestoreInput {
  kind: RevisionInput['kind'];
  restoredFrom: string;
  projectId?: string;
  itemId?: string;
  profileId?: string;
  credentialId?: string;
  payload?: Record<string, unknown>;
}

/**
 * Append-only revision timeline. Payloads are validated through the shared
 * redaction validator before touching the database.
 */
export class RevisionService {
  constructor(private readonly database: MetadataDatabase) {}

  append(input: RevisionInput): Revision {
    const parsed = RevisionInputSchema.parse(input);
    validateRevisionPayload(parsed.payload);
    const id = `rev_${randomUUID()}`;
    const timestamp = new Date().toISOString();
    return this.database.transaction(() => {
      const latest = this.latestSeq();
      const parentSeq =
        parsed.parentSeq === undefined ? (latest > 0 ? latest : null) : parsed.parentSeq;
      const result = this.database.db
        .prepare(
          `INSERT INTO revisions
            (id, timestamp, kind, project_id, item_id, profile_id, credential_id, parent_seq, restored_from, payload_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          timestamp,
          parsed.kind,
          parsed.projectId ?? null,
          parsed.itemId ?? null,
          parsed.profileId ?? null,
          parsed.credentialId ?? null,
          parentSeq,
          parsed.restoredFrom ?? null,
          JSON.stringify(parsed.payload),
        );
      const seq = Number(result.lastInsertRowid);
      return this.getBySeq(seq);
    });
  }

  appendRestore(input: RestoreInput): Revision {
    if (!input.restoredFrom) throw validation('restoredFrom is required');
    return this.append({ ...input, payload: input.payload ?? {}, restoredFrom: input.restoredFrom });
  }

  getBySeq(seq: number): Revision {
    const row = this.database.db.prepare('SELECT * FROM revisions WHERE seq = ?').get(seq) as
      | RevisionRow
      | undefined;
    if (!row) throw validation('Revision not found');
    return rowToRevision(row);
  }

  get(id: string): Revision | null {
    const row = this.database.db.prepare('SELECT * FROM revisions WHERE id = ?').get(id) as
      | RevisionRow
      | undefined;
    return row ? rowToRevision(row) : null;
  }

  latestSeq(): number {
    const row = this.database.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM revisions')
      .get() as { seq: number };
    return row.seq;
  }

  list(rawQuery: Partial<RevisionListQuery> = {}): {
    items: Revision[];
    total: number;
    limit: number;
    offset: number;
    nextOffset: number | null;
  } {
    const query = RevisionListQuerySchema.parse(rawQuery);
    const totalRow = this.database.db.prepare('SELECT COUNT(*) AS n FROM revisions').get() as { n: number };
    const rows = this.database.db
      .prepare('SELECT * FROM revisions ORDER BY seq DESC LIMIT ? OFFSET ?')
      .all(query.limit, query.offset) as RevisionRow[];
    const nextOffset = query.offset + query.limit < totalRow.n ? query.offset + query.limit : null;
    return {
      items: rows.map(rowToRevision),
      total: totalRow.n,
      limit: query.limit,
      offset: query.offset,
      nextOffset,
    };
  }

  listForProject(
    projectId: string,
    rawQuery: Partial<RevisionListQuery> = {},
  ): { items: Revision[]; total: number; nextOffset: number | null } {
    return this.listByField('project_id', projectId, rawQuery);
  }

  listForProfile(
    profileId: string,
    rawQuery: Partial<RevisionListQuery> = {},
  ): { items: Revision[]; total: number; nextOffset: number | null } {
    return this.listByField('profile_id', profileId, rawQuery);
  }

  listForItem(
    itemId: string,
    rawQuery: Partial<RevisionListQuery> = {},
  ): { items: Revision[]; total: number; nextOffset: number | null } {
    return this.listByField('item_id', itemId, rawQuery);
  }

  private listByField(
    field: 'project_id' | 'profile_id' | 'item_id',
    value: string,
    rawQuery: Partial<RevisionListQuery> = {},
  ): { items: Revision[]; total: number; nextOffset: number | null } {
    const query = RevisionListQuerySchema.parse(rawQuery);
    const totalRow = this.database.db
      .prepare(`SELECT COUNT(*) AS n FROM revisions WHERE ${field} = ?`)
      .get(value) as { n: number };
    const rows = this.database.db
      .prepare(`SELECT * FROM revisions WHERE ${field} = ? ORDER BY seq DESC LIMIT ? OFFSET ?`)
      .all(value, query.limit, query.offset) as RevisionRow[];
    const nextOffset = query.offset + query.limit < totalRow.n ? query.offset + query.limit : null;
    return { items: rows.map(rowToRevision), total: totalRow.n, nextOffset };
  }
}

export class StateTokenService {
  /**
   * Compare an expected `rev:<seq>` token with the current entity sequence.
   * A missing expected token is rejected by callers that require it.
   */
  require(actualSeq: number, expected: string | undefined): void {
    if (expected === undefined || expected === `rev:${actualSeq}`) return;
    throw staleState({ currentToken: `rev:${actualSeq}` });
  }
}

export interface VersionRecordInput {
  id?: string;
  resourceType: string;
  resourceId: string;
  contentHash: string;
  metadata: Record<string, unknown>;
  restoredFrom?: string;
}

export interface VersionRecord {
  id: string;
  resourceType: string;
  resourceId: string;
  versionNumber: number;
  contentHash: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  restoredFrom?: string;
}

function rowToVersion(row: {
  id: string;
  resource_type: string;
  resource_id: string;
  version_number: number;
  content_hash: string;
  metadata_json: string;
  created_at: string;
  restored_from: string | null;
}): VersionRecord {
  return {
    id: row.id,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    versionNumber: row.version_number,
    contentHash: row.content_hash,
    metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
    createdAt: row.created_at,
    ...(row.restored_from ? { restoredFrom: row.restored_from } : {}),
  };
}

/** Immutable version records shared by library items and profiles. */
export class VersionStore {
  constructor(private readonly database: MetadataDatabase) {}

  append(input: VersionRecordInput): VersionRecord {
    validateRevisionPayload(input.metadata);
    const id = input.id ?? `ver_${randomUUID()}`;
    return this.database.transaction(() => {
      const latest = this.database.db
        .prepare(
          'SELECT COALESCE(MAX(version_number), 0) AS n FROM versions WHERE resource_type = ? AND resource_id = ?',
        )
        .get(input.resourceType, input.resourceId) as { n: number };
      const versionNumber = latest.n + 1;
      this.database.db
        .prepare(
          `INSERT INTO versions
            (id, resource_type, resource_id, version_number, content_hash, metadata_json, created_at, restored_from)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.resourceType,
          input.resourceId,
          versionNumber,
          input.contentHash,
          JSON.stringify(input.metadata),
          new Date().toISOString(),
          input.restoredFrom ?? null,
        );
      return this.getById(id)!;
    });
  }

  getById(id: string): VersionRecord | null {
    const row = this.database.db.prepare('SELECT * FROM versions WHERE id = ?').get(id) as
      | Parameters<typeof rowToVersion>[0]
      | undefined;
    return row ? rowToVersion(row) : null;
  }

  list(resourceType: string, resourceId: string, limit = 50, offset = 0): VersionRecord[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw validation('Invalid limit');
    if (!Number.isInteger(offset) || offset < 0) throw validation('Invalid offset');
    const rows = this.database.db
      .prepare(
        `SELECT * FROM versions WHERE resource_type = ? AND resource_id = ?
         ORDER BY version_number DESC LIMIT ? OFFSET ?`,
      )
      .all(resourceType, resourceId, limit, offset) as Array<Parameters<typeof rowToVersion>[0]>;
    return rows.map(rowToVersion);
  }

  latest(resourceType: string, resourceId: string): VersionRecord | null {
    const row = this.database.db
      .prepare(
        `SELECT * FROM versions WHERE resource_type = ? AND resource_id = ?
         ORDER BY version_number DESC LIMIT 1`,
      )
      .get(resourceType, resourceId) as Parameters<typeof rowToVersion>[0] | undefined;
    return row ? rowToVersion(row) : null;
  }
}
