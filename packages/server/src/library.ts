import { randomUUID } from 'node:crypto';
import {
  CreateItemSchema,
  SlugSchema,
  UpdateItemSchema,
  validateConfigKey,
  type CreateItemInput,
  type ItemCategory,
  type ItemDetail,
  type ItemSummary,
  type ItemVersionSummary,
  type JsonValue,
  type Provenance,
  ProvenanceSchema,
  type UpdateItemInput,
} from '@changent/shared';
import { validateAgentMarkdown } from './agent-validation.js';
import type { ApplyTriggerEvent } from './apply-events.js';
import { AppError, NotFoundError, ValidationError } from './errors.js';
import { staleState, validation } from './http-errors.js';
import type { RevisionService, VersionRecord, VersionStore } from './revisions.js';
import type { BlobStore } from './storage/blobs.js';
import type { MetadataDatabase } from './storage/database.js';

interface ItemRow {
  id: string;
  category: string;
  slug: string;
  display_name: string;
  description: string | null;
  created_at: string;
  archived_at: string | null;
  latest_version_id: string | null;
}

export interface VersionContent {
  category: ItemCategory;
  displayName: string;
  description?: string;
  provenance: Provenance;
  configKey?: string;
  value?: JsonValue;
  body?: string;
  content?: string;
  skillFiles?: Array<{ path: string; hash: string; size: number; mode: number; executable: boolean; binary: boolean }>;
  skillMeta?: Record<string, unknown>;
}

export interface StoredItemVersion extends VersionRecord {
  metadata: VersionContent & Record<string, unknown>;
}

function nowIso(): string {
  return new Date().toISOString();
}

function categoryLabel(category: string): string {
  return category === 'config'
    ? 'Config block'
    : category === 'context'
      ? 'Context document'
      : category === 'agent'
        ? 'Agent'
        : 'Skill';
}

export class LibraryService {
  onChange?: (event: ApplyTriggerEvent) => void;

  constructor(
    private readonly database: MetadataDatabase,
    private readonly blobs: BlobStore,
    private readonly revisions: RevisionService,
    private readonly versions: VersionStore,
  ) {}

  private versionMetadata(version: VersionRecord): StoredItemVersion {
    return { ...version, metadata: version.metadata as VersionContent & Record<string, unknown> };
  }

  private loadContentBlob(version: VersionRecord): string {
    const data = this.blobs.get(version.contentHash);
    if (!data) throw new AppError('content_missing', 'Item version content is missing', 500);
    return data.toString('utf8');
  }

  private validateForCategory(
    category: ItemCategory,
    slug: string,
    input: {
      configKey?: string;
      value?: JsonValue;
      body?: string;
      content?: string;
      description?: string | null;
      provenance?: Provenance;
    },
  ): { metadata: VersionContent } {
    const provenance: Provenance = input.provenance ?? { source: 'authored', importedAt: nowIso() };
    if (category === 'config') {
      if (input.configKey === undefined) throw validation('configKey is required');
      const err = validateConfigKey(input.configKey);
      if (err) throw validation(err, { field: 'configKey' });
      if (input.value === undefined) throw validation('value is required', { field: 'value' });
      return {
        metadata: {
          category,
          displayName: '',
          configKey: input.configKey,
          provenance,
        },
      };
    }
    if (category === 'context') {
      if (input.body === undefined) throw validation('body is required', { field: 'body' });
      if (Buffer.byteLength(input.body, 'utf8') > 1024 * 1024) {
        throw validation('Context document exceeds 1 MiB', { field: 'body' });
      }
      return { metadata: { category, displayName: '', body: input.body, provenance } };
    }
    if (category === 'agent') {
      if (input.content === undefined) throw validation('content is required', { field: 'content' });
      validateAgentMarkdown(input.content, slug);
      return { metadata: { category, displayName: '', content: input.content, provenance } };
    }
    throw validation('Skill bundles are created through the upload or import flow');
  }

  private contentHashFor(category: ItemCategory, input: CreateItemInput): string {
    if (input.category === 'config') {
      return this.blobs.put(JSON.stringify(input.value)).hash;
    }
    if (input.category === 'context') {
      return this.blobs.put(input.body).hash;
    }
    if (input.category === 'agent') {
      return this.blobs.put(input.content).hash;
    }
    throw validation('Unsupported category');
  }

  private itemRow(itemId: string): ItemRow {
    const row = this.database.db.prepare('SELECT * FROM items WHERE id = ?').get(itemId) as
      | ItemRow
      | undefined;
    if (!row) throw new NotFoundError('Library item not found');
    return row;
  }

  private tokenFor(itemId: string): string {
    const row = this.database.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM revisions WHERE item_id = ?')
      .get(itemId) as { seq: number };
    return `rev:${row.seq}`;
  }

  private references(itemId: string): { profileIds: string[]; projectIds: string[] } {
    const profileIds: string[] = [];
    const profiles = this.database.db
      .prepare('SELECT id, enabled_json FROM profiles WHERE archived_at IS NULL')
      .all() as Array<{ id: string; enabled_json: string }>;
    for (const profile of profiles) {
      const enabled = JSON.parse(profile.enabled_json) as Record<string, string[]>;
      const all = Object.values(enabled).flat();
      if (all.includes(itemId)) profileIds.push(profile.id);
    }
    const projectIds: string[] = [];
    const projects = this.database.db.prepare('SELECT project_id, current_json FROM project_states').all() as Array<{
      project_id: string;
      current_json: string;
    }>;
    for (const project of projects) {
      const current = JSON.parse(project.current_json) as { refs: Array<{ itemId: string }> };
      if (current.refs.some((ref) => ref.itemId === itemId)) projectIds.push(project.project_id);
    }
    return { profileIds: profileIds.sort(), projectIds: projectIds.sort() };
  }

  private versionSummary(version: VersionRecord): {
    id: string;
    itemId: string;
    versionNumber: number;
    contentHash: string;
    createdAt: string;
    restoredFrom?: string;
    provenance?: Provenance;
  } {
    const metadata = version.metadata as unknown as VersionContent;
    return {
      id: version.id,
      itemId: version.resourceId,
      versionNumber: version.versionNumber,
      contentHash: version.contentHash,
      createdAt: version.createdAt,
      ...(version.restoredFrom ? { restoredFrom: version.restoredFrom } : {}),
      ...(metadata.provenance ? { provenance: metadata.provenance } : {}),
    };
  }

  private summary(row: ItemRow): ItemSummary {
    const latest = this.versions.getById(row.latest_version_id ?? '');
    if (!latest) throw new AppError('content_missing', 'Item latest version is missing', 500);
    const metadata = latest.metadata as unknown as VersionContent;
    const refs = this.references(row.id);
    const referenceCount = refs.profileIds.length + refs.projectIds.length;
    return {
      id: row.id,
      category: row.category as ItemCategory,
      slug: row.slug,
      displayName: row.display_name,
      description: row.description,
      createdAt: row.created_at,
      updatedAt: latest.createdAt,
      archivedAt: row.archived_at,
      latestVersionId: latest.id,
      latestVersionNumber: latest.versionNumber,
      contentHash: latest.contentHash,
      provenance: metadata.provenance,
      ...(metadata.configKey ? { configKey: metadata.configKey } : {}),
      referenceCount,
      profileIds: refs.profileIds,
      projectIds: refs.projectIds,
      unattached: referenceCount === 0,
      token: this.tokenFor(row.id),
    };
  }

  createItem(rawInput: CreateItemInput, provenanceOverride?: Provenance): ItemDetail {
    const input = CreateItemSchema.parse(rawInput);
    const provenance = provenanceOverride ? ProvenanceSchema.parse(provenanceOverride) : undefined;
    const slugCheck = SlugSchema.safeParse(input.slug);
    if (!slugCheck.success) {
      throw validation('Slug must be lower-case letters, digits, and single hyphens', { field: 'slug' });
    }
    const existing = this.database.db
      .prepare('SELECT id FROM items WHERE category = ? AND slug = ?')
      .get(input.category, input.slug);
    if (existing) {
      throw new AppError('validation_failed', `A ${categoryLabel(input.category)} with slug "${input.slug}" already exists`, 409, {
        field: 'slug',
      });
    }
    if (input.category === 'config') {
      const err = validateConfigKey(input.configKey);
      if (err) throw validation(err, { field: 'configKey' });
    }
    if (input.category === 'agent') validateAgentMarkdown(input.content, input.slug);
    const metadataBase = this.validateForCategory(
      input.category,
      input.slug,
      input.category === 'config'
        ? { configKey: input.configKey, value: input.value, provenance }
        : input.category === 'context'
          ? { body: input.body, provenance }
          : { content: input.content, provenance },
    );
    const now = nowIso();
    const id = randomUUID();
    const contentHash = this.contentHashFor(input.category, input);
    const metadata: VersionContent = {
      ...metadataBase.metadata,
      displayName: input.displayName,
      ...(input.description ? { description: input.description } : {}),
    };
    return this.database.transaction(() => {
      this.database.db
        .prepare(
          `INSERT INTO items (id, category, slug, display_name, description, created_at, archived_at, latest_version_id)
           VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
        )
        .run(id, input.category, input.slug, input.displayName, input.description ?? null, now);
      const version = this.versions.append({
        resourceType: 'item',
        resourceId: id,
        contentHash,
        metadata: metadata as unknown as Record<string, unknown>,
      });
      this.database.db.prepare('UPDATE items SET latest_version_id = ? WHERE id = ?').run(version.id, id);
      const rev = this.revisions.append({
        kind: 'item.created',
        itemId: id,
        payload: {
          category: input.category,
          slug: input.slug,
          displayName: input.displayName,
          versionId: version.id,
          versionNumber: version.versionNumber,
          contentHash,
        },
      });
      void rev;
      return this.getItem(id);
    });
  }

  getItem(itemId: string): ItemDetail {
    const row = this.itemRow(itemId);
    const latest = this.versions.getById(row.latest_version_id ?? '');
    if (!latest) throw new AppError('content_missing', 'Item latest version is missing', 500);
    const metadata = latest.metadata as unknown as VersionContent;
    const content: Record<string, unknown> = {};
    if (row.category === 'config') {
      content.configKey = metadata.configKey;
      content.value = JSON.parse(this.loadContentBlob(latest)) as JsonValue;
    } else if (row.category === 'context') {
      content.body = this.loadContentBlob(latest);
    } else if (row.category === 'agent') {
      content.content = this.loadContentBlob(latest);
    } else if (row.category === 'skill') {
      content.skillMeta = metadata.skillMeta ?? {};
      content.files = metadata.skillFiles ?? [];
    }
    const summary = this.summary(row);
    return {
      ...summary,
      content,
      versions: this.versions.list('item', itemId, 100, 0).map((version) => this.versionSummary(version)),
    };
  }

  listItems(
    filters: { category?: ItemCategory; q?: string; includeArchived?: boolean; limit?: number; offset?: number } = {},
  ): {
    items: ItemSummary[];
    total: number;
    limit: number;
    offset: number;
    nextOffset: number | null;
  } {
    const limit = filters.limit ?? 50;
    const offset = filters.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw validation('Invalid limit');
    if (!Number.isInteger(offset) || offset < 0) throw validation('Invalid offset');
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (!filters.includeArchived) clauses.push('archived_at IS NULL');
    if (filters.category) {
      clauses.push('category = ?');
      params.push(filters.category);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.database.db
      .prepare(`SELECT * FROM items ${where} ORDER BY category ASC, slug ASC`)
      .all(...params) as ItemRow[];
    const query = (filters.q ?? '').trim().toLowerCase();
    const filtered = query
      ? rows.filter(
          (row) =>
            row.display_name.toLowerCase().includes(query) ||
            row.slug.toLowerCase().includes(query) ||
            (row.description ?? '').toLowerCase().includes(query),
        )
      : rows;
    const page = filtered.slice(offset, offset + limit);
    const nextOffset = offset + limit < filtered.length ? offset + limit : null;
    return {
      items: page.map((row) => this.summary(row)),
      total: filtered.length,
      limit,
      offset,
      nextOffset,
    };
  }

  updateItem(itemId: string, rawInput: UpdateItemInput): ItemDetail {
    const input = UpdateItemSchema.parse(rawInput);
    const row = this.itemRow(itemId);
    if (row.archived_at) throw validation('Archived items cannot be edited', { field: 'archived' });
    const currentToken = this.tokenFor(itemId);
    if (input.expectedToken !== currentToken) {
      throw staleState({ currentToken });
    }
    const latest = this.versions.getById(row.latest_version_id ?? '');
    if (!latest) throw new AppError('content_missing', 'Item latest version is missing', 500);
    const meta = latest.metadata as unknown as VersionContent;
    const displayName = input.displayName ?? row.display_name;
    const description = input.description === undefined ? row.description : input.description;
    let contentHash = latest.contentHash;
    const metadata: VersionContent = {
      category: row.category as ItemCategory,
      displayName,
      ...(description ? { description } : {}),
      provenance: meta.provenance,
    };
    if (row.category === 'config') {
      const configKey = input.configKey ?? meta.configKey;
      if (configKey === undefined) throw validation('configKey is required');
      const err = validateConfigKey(configKey);
      if (err) throw validation(err, { field: 'configKey' });
      const value = input.value !== undefined ? input.value : (JSON.parse(this.loadContentBlob(latest)) as JsonValue);
      metadata.configKey = configKey;
      contentHash = this.blobs.put(JSON.stringify(value)).hash;
    } else if (row.category === 'context') {
      const body = input.body ?? this.loadContentBlob(latest);
      if (Buffer.byteLength(body, 'utf8') > 1024 * 1024) {
        throw validation('Context document exceeds 1 MiB', { field: 'body' });
      }
      contentHash = this.blobs.put(body).hash;
    } else if (row.category === 'agent') {
      const content = input.content ?? this.loadContentBlob(latest);
      validateAgentMarkdown(content, row.slug);
      contentHash = this.blobs.put(content).hash;
    } else {
      throw validation('Skill bundle edits are performed through bundle file operations');
    }
    const result = this.database.transaction(() => {
      const version = this.versions.append({
        resourceType: 'item',
        resourceId: itemId,
        contentHash,
        metadata: metadata as unknown as Record<string, unknown>,
      });
      this.database.db
        .prepare('UPDATE items SET display_name = ?, description = ?, latest_version_id = ? WHERE id = ?')
        .run(displayName, description ?? null, version.id, itemId);
      this.revisions.append({
        kind: 'item.versioned',
        itemId,
        payload: {
          category: row.category,
          slug: row.slug,
          displayName,
          versionId: version.id,
          versionNumber: version.versionNumber,
          contentHash,
        },
      });
      return this.getItem(itemId);
    });
    this.onChange?.({ type: 'item.versioned', itemId });
    return result;
  }

  getVersion(itemId: string, versionId: string): { version: StoredItemVersion; content: Record<string, unknown> } {
    const row = this.itemRow(itemId);
    const version = this.versions.getById(versionId);
    if (!version || version.resourceId !== itemId || version.resourceType !== 'item') {
      throw new NotFoundError('Item version not found');
    }
    const metadata = version.metadata as unknown as VersionContent;
    const content: Record<string, unknown> = {};
    if (row.category === 'config') {
      content.configKey = metadata.configKey;
      content.value = JSON.parse(this.loadContentBlob(version)) as JsonValue;
    } else if (row.category === 'context') {
      content.body = this.loadContentBlob(version);
    } else if (row.category === 'agent') {
      content.content = this.loadContentBlob(version);
    } else {
      content.skillMeta = metadata.skillMeta ?? {};
      content.files = metadata.skillFiles ?? [];
    }
    return { version: this.versionMetadata(version), content };
  }

  listVersions(itemId: string, limit = 50, offset = 0): ItemVersionSummary[] {
    this.itemRow(itemId);
    return this.versions.list('item', itemId, limit, offset).map((version) => this.versionSummary(version));
  }

  /** Validate inputs for UI/API without creating anything. */
  validateDraft(input: unknown): { valid: boolean; errors: Array<{ field: string; message: string }> } {
    try {
      const parsed = CreateItemSchema.parse(input);
      if (parsed.category === 'config') {
        const err = validateConfigKey(parsed.configKey);
        if (err) return { valid: false, errors: [{ field: 'configKey', message: err }] };
      }
      if (parsed.category === 'agent') validateAgentMarkdown(parsed.content, parsed.slug);
      return { valid: true, errors: [] };
    } catch (error) {
      if (error instanceof ValidationError) {
        const details = error.details as { field?: string } | undefined;
        return { valid: false, errors: [{ field: details?.field ?? 'form', message: error.message }] };
      }
      if (error instanceof Error && 'issues' in error) {
        const issues = (error as { issues: Array<{ path: Array<string | number>; message: string }> }).issues;
        return {
          valid: false,
          errors: issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })),
        };
      }
      return { valid: false, errors: [{ field: 'form', message: 'Invalid input' }] };
    }
  }

  archiveItem(itemId: string, expectedToken?: string): ItemDetail {
    const row = this.itemRow(itemId);
    if (row.archived_at) throw validation('Item is already archived');
    if (expectedToken !== undefined) {
      const currentToken = this.tokenFor(itemId);
      if (expectedToken !== currentToken) throw staleState({ currentToken });
    }
    const refs = this.references(itemId);
    if (refs.profileIds.length > 0 || refs.projectIds.length > 0) {
      throw new AppError(
        'validation_failed',
        `Cannot archive item while referenced by ${refs.profileIds.length} profile(s) and ${refs.projectIds.length} project(s)`,
        409,
        refs,
      );
    }
    return this.database.transaction(() => {
      const now = nowIso();
      this.database.db.prepare('UPDATE items SET archived_at = ? WHERE id = ?').run(now, itemId);
      this.revisions.append({
        kind: 'item.archived',
        itemId,
        payload: { category: row.category, slug: row.slug },
      });
      return this.getItem(itemId);
    });
  }

  /** Restore an older immutable version as a new latest version with provenance preserved. */
  restoreItemVersion(itemId: string, versionId: string, expectedToken?: string): ItemDetail {
    const row = this.itemRow(itemId);
    if (row.archived_at) throw validation('Archived items cannot be restored');
    if (expectedToken !== undefined) {
      const currentToken = this.tokenFor(itemId);
      if (expectedToken !== currentToken) throw staleState({ currentToken });
    }
    const oldVersion = this.versions.getById(versionId);
    if (!oldVersion || oldVersion.resourceType !== 'item' || oldVersion.resourceId !== itemId) {
      throw new NotFoundError('Item version not found');
    }
    const oldMeta = oldVersion.metadata as unknown as VersionContent;
    if (row.category === 'config') {
      const key = oldMeta.configKey;
      if (!key) throw validation('Restored config block is missing its key');
      const err = validateConfigKey(key);
      if (err) throw validation(err);
    }
    const nowDisplayName = row.display_name;
    const metadata: VersionContent = {
      ...oldMeta,
      category: row.category as ItemCategory,
      displayName: nowDisplayName,
      ...(row.description ? { description: row.description } : {}),
    };
    const result = this.database.transaction(() => {
      const version = this.versions.append({
        resourceType: 'item',
        resourceId: itemId,
        contentHash: oldVersion.contentHash,
        metadata: metadata as unknown as Record<string, unknown>,
        restoredFrom: oldVersion.id,
      });
      this.database.db
        .prepare('UPDATE items SET latest_version_id = ? WHERE id = ?')
        .run(version.id, itemId);
      this.revisions.append({
        kind: 'item.restored',
        itemId,
        restoredFrom: oldVersion.id,
        payload: {
          category: row.category,
          slug: row.slug,
          displayName: nowDisplayName,
          versionId: version.id,
          versionNumber: version.versionNumber,
          contentHash: oldVersion.contentHash,
          restoredFromVersionId: oldVersion.id,
        },
      });
      return this.getItem(itemId);
    });
    this.onChange?.({ type: 'item.versioned', itemId });
    return result;
  }

  itemRevisionHistory(itemId: string, limit = 50, offset = 0) {
    this.itemRow(itemId);
    return this.revisions.listForItem(itemId, { limit, offset });
  }

  /** Internal helper for skill/import services and restore flows. */
  appendVersionFromContent(
    itemId: string,
    input: {
      displayName?: string;
      description?: string | null;
      contentHash: string;
      metadata: VersionContent;
      kind?: 'item.versioned' | 'item.restored';
      restoredFrom?: string;
    },
  ): ItemDetail {
    const row = this.itemRow(itemId);
    if (row.archived_at) throw validation('Archived items cannot gain versions');
    const displayName = input.displayName ?? row.display_name;
    const description = input.description === undefined ? row.description : input.description;
    const result = this.database.transaction(() => {
      const version = this.versions.append({
        resourceType: 'item',
        resourceId: itemId,
        contentHash: input.contentHash,
        metadata: { ...input.metadata, displayName, ...(description ? { description } : {}) } as unknown as Record<
          string,
          unknown
        >,
        ...(input.restoredFrom ? { restoredFrom: input.restoredFrom } : {}),
      });
      this.database.db
        .prepare('UPDATE items SET display_name = ?, description = ?, latest_version_id = ? WHERE id = ?')
        .run(displayName, description ?? null, version.id, itemId);
      this.revisions.append({
        kind: input.kind ?? 'item.versioned',
        itemId,
        ...(input.restoredFrom ? { restoredFrom: input.restoredFrom } : {}),
        payload: {
          category: row.category,
          slug: row.slug,
          displayName,
          versionId: version.id,
          versionNumber: version.versionNumber,
          contentHash: input.contentHash,
        },
      });
      return this.getItem(itemId);
    });
    this.onChange?.({ type: 'item.versioned', itemId });
    return result;
  }

  /** Create an item whose content (e.g., skill bundle manifest) was prepared by another service. */
  createPreparedItem(input: {
    category: ItemCategory;
    slug: string;
    displayName: string;
    description?: string;
    contentHash: string;
    metadata: VersionContent;
    provenance: Provenance;
  }): ItemDetail {
    const slugCheck = SlugSchema.safeParse(input.slug);
    if (!slugCheck.success) throw validation('Invalid slug', { field: 'slug' });
    const existing = this.database.db
      .prepare('SELECT id FROM items WHERE category = ? AND slug = ?')
      .get(input.category, input.slug);
    if (existing) {
      throw new AppError('validation_failed', `A ${categoryLabel(input.category)} with slug "${input.slug}" already exists`, 409, {
        field: 'slug',
      });
    }
    const now = nowIso();
    const id = randomUUID();
    const metadata: VersionContent = {
      ...input.metadata,
      category: input.category,
      displayName: input.displayName,
      ...(input.description ? { description: input.description } : {}),
      provenance: input.provenance,
    };
    return this.database.transaction(() => {
      this.database.db
        .prepare(
          `INSERT INTO items (id, category, slug, display_name, description, created_at, archived_at, latest_version_id)
           VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
        )
        .run(id, input.category, input.slug, input.displayName, input.description ?? null, now);
      const version = this.versions.append({
        resourceType: 'item',
        resourceId: id,
        contentHash: input.contentHash,
        metadata: metadata as unknown as Record<string, unknown>,
      });
      this.database.db.prepare('UPDATE items SET latest_version_id = ? WHERE id = ?').run(version.id, id);
      this.revisions.append({
        kind: 'item.created',
        itemId: id,
        payload: {
          category: input.category,
          slug: input.slug,
          displayName: input.displayName,
          versionId: version.id,
          versionNumber: version.versionNumber,
          contentHash: input.contentHash,
        },
      });
      return this.getItem(id);
    });
  }

  /** Append a new version to an existing item using prepared content metadata. */
  updatePreparedItem(
    itemId: string,
    input: {
      expectedToken: string;
      contentHash: string;
      metadata: VersionContent;
      displayName?: string;
      description?: string | null;
    },
  ): ItemDetail {
    const row = this.itemRow(itemId);
    if (row.archived_at) throw validation('Archived items cannot be edited');
    const currentToken = this.tokenFor(itemId);
    if (input.expectedToken !== currentToken) throw staleState({ currentToken });
    const displayName = input.displayName ?? row.display_name;
    const description = input.description === undefined ? row.description : input.description;
    const metadata: VersionContent = {
      ...input.metadata,
      displayName,
      ...(description ? { description } : {}),
    };
    const result = this.database.transaction(() => {
      const version = this.versions.append({
        resourceType: 'item',
        resourceId: itemId,
        contentHash: input.contentHash,
        metadata: metadata as unknown as Record<string, unknown>,
      });
      this.database.db
        .prepare('UPDATE items SET display_name = ?, description = ?, latest_version_id = ? WHERE id = ?')
        .run(displayName, description ?? null, version.id, itemId);
      this.revisions.append({
        kind: 'item.versioned',
        itemId,
        payload: {
          category: row.category,
          slug: row.slug,
          displayName,
          versionId: version.id,
          versionNumber: version.versionNumber,
          contentHash: input.contentHash,
        },
      });
      return this.getItem(itemId);
    });
    this.onChange?.({ type: 'item.versioned', itemId });
    return result;
  }

  latestVersionForInternal(itemId: string): StoredItemVersion {
    const row = this.itemRow(itemId);
    const version = this.versions.getById(row.latest_version_id ?? '');
    if (!version) throw new AppError('content_missing', 'Item latest version is missing', 500);
    return {
      ...version,
      metadata: version.metadata as unknown as VersionContent & Record<string, unknown>,
    };
  }

  rowForInternal(itemId: string): ItemRow {
    return this.itemRow(itemId);
  }

  /** Concatenate unresolved template text of the latest version for credential trigger scans. */
  templateTextForItem(itemId: string): string {
    const row = this.itemRow(itemId);
    const latest = this.latestVersionForInternal(itemId);
    const meta = latest.metadata;
    if (row.category === 'config') {
      return JSON.stringify(JSON.parse(this.loadContentBlob(latest)) as JsonValue);
    }
    if (row.category === 'context' || row.category === 'agent') {
      return this.loadContentBlob(latest);
    }
    if (row.category === 'skill') {
      const chunks: string[] = [];
      for (const file of meta.skillFiles ?? []) {
        if (file.binary) continue;
        const data = this.blobs.get(file.hash);
        if (data) chunks.push(data.toString('utf8'));
      }
      return chunks.join('\n');
    }
    return '';
  }

  itemExists(itemId: string): boolean {
    return Boolean(this.database.db.prepare('SELECT 1 FROM items WHERE id = ?').get(itemId));
  }

  getItemRowForInternal(itemId: string): ItemRow {
    return this.itemRow(itemId);
  }

  isArchived(itemId: string): boolean {
    return Boolean(this.itemRow(itemId).archived_at);
  }
}

