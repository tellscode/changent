import { randomUUID } from 'node:crypto';
import {
  CloneProfileSchema,
  CreateProfileSchema,
  ProfileEnabledSchema,
  RevisionSchema,
  RestoreProfileRequestSchema,
  ToggleProfileItemSchema,
  UpdateProfileSchema,
  type ItemCategory,
  type ItemSummary,
  type ProfileEnabled,
  type ProfileSummary,
} from '@changent/shared';
import { AppError, NotFoundError } from './errors.js';
import { staleState, validation } from './http-errors.js';
import type { LibraryService } from './library.js';
import type { RevisionService } from './revisions.js';
import type { MetadataDatabase } from './storage/database.js';

interface ProfileRow {
  id: string;
  name: string;
  name_lower: string;
  description: string | null;
  enabled_json: string;
  created_at: string;
  archived_at: string | null;
  current_seq: number;
}

function emptyEnabled(): ProfileEnabled {
  return { config: [], context: [], skill: [], agent: [] };
}

function normalizeEnabled(raw: unknown): ProfileEnabled {
  const parsed = ProfileEnabledSchema.parse(raw ?? {});
  return {
    config: [...new Set(parsed.config)],
    context: [...new Set(parsed.context)],
    skill: [...new Set(parsed.skill)],
    agent: [...new Set(parsed.agent)],
  };
}

export interface ProfileView {
  profile: ProfileSummary;
  sections: Record<ItemCategory, { active: ItemSummary[]; inactive: ItemSummary[] }>;
  revisions: Array<{ id: string; seq: number; kind: string; timestamp: string }>;
}

/**
 * Saved profiles are global templates. Every mutation persists immediately
 * through an expected-state token and appends an immutable profile revision.
 */
export class ProfileService {
  constructor(
    private readonly database: MetadataDatabase,
    private readonly library: LibraryService,
    private readonly revisions: RevisionService,
  ) {}

  private row(profileId: string): ProfileRow {
    const row = this.database.db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId) as
      | ProfileRow
      | undefined;
    if (!row) throw new NotFoundError('Profile not found');
    return row;
  }

  private summary(row: ProfileRow): ProfileSummary {
    const count = this.database.db
      .prepare("SELECT COUNT(*) AS n FROM revisions WHERE profile_id = ? AND kind LIKE 'profile.%'")
      .get(row.id) as { n: number };
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      enabled: normalizeEnabled(JSON.parse(row.enabled_json)),
      createdAt: row.created_at,
      updatedAt:
        (this.database.db
          .prepare("SELECT MAX(timestamp) AS ts FROM revisions WHERE profile_id = ? AND kind LIKE 'profile.%'")
          .get(row.id) as { ts: string | null }).ts ?? row.created_at,
      archivedAt: row.archived_at,
      token: `rev:${row.current_seq}`,
      revisionCount: count.n,
    };
  }

  private nameTaken(name: string, exceptId?: string): boolean {
    const existing = this.database.db
      .prepare('SELECT id FROM profiles WHERE name_lower = ?')
      .get(name.toLowerCase()) as { id: string } | undefined;
    return Boolean(existing && existing.id !== exceptId);
  }

  private assertEditable(row: ProfileRow): void {
    if (row.archived_at) throw validation('Archived profiles cannot be edited, restored, or unarchived');
  }

  private checkToken(row: ProfileRow, expectedToken: string): void {
    const token = `rev:${row.current_seq}`;
    if (expectedToken !== token) throw staleState({ currentToken: token });
  }

  listProfiles(includeArchived = false): ProfileSummary[] {
    const rows = this.database.db
      .prepare(
        includeArchived
          ? 'SELECT * FROM profiles ORDER BY name_lower ASC'
          : 'SELECT * FROM profiles WHERE archived_at IS NULL ORDER BY name_lower ASC',
      )
      .all() as ProfileRow[];
    return rows.map((row) => this.summary(row));
  }

  getProfile(profileId: string, includeView?: true): ProfileView;
  getProfile(profileId: string, includeView: false): ProfileSummary;
  getProfile(profileId: string, includeView = true): ProfileSummary | ProfileView {
    const row = this.row(profileId);
    if (!includeView) return this.summary(row);
    return this.viewFor(row);
  }

  private viewFor(row: ProfileRow): ProfileView {
    const profile = this.summary(row);
    const allItems = this.library.listItems({ limit: 200, offset: 0 }).items;
    const sections = {} as ProfileView['sections'];
    for (const category of ['config', 'context', 'skill', 'agent'] as ItemCategory[]) {
      const enabledIds = new Set(profile.enabled[category]);
      const categoryItems = allItems.filter((item) => item.category === category);
      const active = categoryItems.filter((item) => enabledIds.has(item.id));
      const inactive = categoryItems.filter((item) => !enabledIds.has(item.id));
      sections[category] = { active, inactive };
    }
    const revisions = this.revisions
      .listForProfile(row.id, { limit: 50, offset: 0 })
      .items.map((rev) => ({ id: rev.id, seq: rev.seq, kind: rev.kind, timestamp: rev.timestamp }));
    return { profile, sections, revisions };
  }

  createProfile(rawInput: unknown): ProfileSummary {
    const input = CreateProfileSchema.parse(rawInput);
    if (this.nameTaken(input.name)) {
      throw new AppError('validation_failed', `A profile named "${input.name}" already exists`, 409, {
        field: 'name',
      });
    }
    const enabled = normalizeEnabled(input.enabled ?? emptyEnabled());
    for (const category of ['config', 'context', 'skill', 'agent'] as ItemCategory[]) {
      for (const itemId of enabled[category]) this.assertItemSelectable(itemId, category);
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    return this.database.transaction(() => {
      this.database.db
        .prepare(
          `INSERT INTO profiles (id, name, name_lower, description, enabled_json, created_at, archived_at, current_seq)
           VALUES (?, ?, ?, ?, ?, ?, NULL, 0)`,
        )
        .run(id, input.name, input.name.toLowerCase(), input.description ?? null, JSON.stringify(enabled), now);
      const rev = this.revisions.append({
        kind: 'profile.created',
        profileId: id,
        payload: { name: input.name, description: input.description ?? null, enabled },
      });
      this.database.db.prepare('UPDATE profiles SET current_seq = ? WHERE id = ?').run(rev.seq, id);
      return this.summary(this.row(id));
    });
  }

  private assertItemSelectable(itemId: string, category?: ItemCategory): ItemSummary {
    if (!this.library.itemExists(itemId)) throw validation('Library item not found', { field: 'itemId' });
    if (this.library.rowForInternal(itemId).category === undefined) {
      throw validation('Library item not found', { field: 'itemId' });
    }
    if (this.library.isArchived(itemId)) {
      throw validation('Archived items cannot be newly enabled', { field: 'itemId' });
    }
    const row = this.library.rowForInternal(itemId);
    if (category && row.category !== category) {
      throw validation('Item category does not match selection category', { field: 'itemId' });
    }
    return this.library.listItems({ includeArchived: true }).items.find((i) => i.id === itemId)!;
  }

  updateProfile(profileId: string, rawInput: unknown): ProfileSummary {
    const input = UpdateProfileSchema.parse(rawInput);
    const row = this.row(profileId);
    this.assertEditable(row);
    this.checkToken(row, input.expectedToken);
    const name = input.name ?? row.name;
    if (this.nameTaken(name, profileId)) {
      throw new AppError('validation_failed', `A profile named "${name}" already exists`, 409, {
        field: 'name',
      });
    }
    const description = input.description === undefined ? row.description : input.description;
    return this.database.transaction(() => {
      this.database.db
        .prepare('UPDATE profiles SET name = ?, name_lower = ?, description = ? WHERE id = ?')
        .run(name, name.toLowerCase(), description, profileId);
      const rev = this.revisions.append({
        kind: 'profile.updated',
        profileId,
        payload: { name, description, enabled: normalizeEnabled(JSON.parse(row.enabled_json)) },
      });
      this.database.db.prepare('UPDATE profiles SET current_seq = ? WHERE id = ?').run(rev.seq, profileId);
      return this.summary(this.row(profileId));
    });
  }

  toggleItem(profileId: string, rawInput: unknown): ProfileSummary {
    const input = ToggleProfileItemSchema.parse(rawInput);
    const row = this.row(profileId);
    this.assertEditable(row);
    this.checkToken(row, input.expectedToken);
    const enabled = normalizeEnabled(JSON.parse(row.enabled_json));
    const itemRow = this.library.itemExists(input.itemId) ? this.library.rowForInternal(input.itemId) : null;
    if (!itemRow) throw validation('Library item not found', { field: 'itemId' });
    const category = itemRow.category as ItemCategory;
    if (input.enabled) {
      if (this.library.isArchived(input.itemId)) {
        throw validation('Archived items cannot be newly enabled', { field: 'itemId' });
      }
      if (!enabled[category].includes(input.itemId)) enabled[category].push(input.itemId);
    } else {
      enabled[category] = enabled[category].filter((id) => id !== input.itemId);
    }
    enabled[category].sort();
    return this.database.transaction(() => {
      this.database.db.prepare('UPDATE profiles SET enabled_json = ? WHERE id = ?').run(JSON.stringify(enabled), profileId);
      const rev = this.revisions.append({
        kind: 'profile.updated',
        profileId,
        payload: {
          name: row.name,
          description: row.description,
          enabled,
          toggledItemId: input.itemId,
          action: input.enabled ? 'enabled' : 'disabled',
        },
      });
      this.database.db.prepare('UPDATE profiles SET current_seq = ? WHERE id = ?').run(rev.seq, profileId);
      return this.summary(this.row(profileId));
    });
  }

  cloneProfile(profileId: string, rawInput: unknown): ProfileSummary {
    const input = CloneProfileSchema.parse(rawInput);
    const row = this.row(profileId);
    this.assertEditable(row);
    this.checkToken(row, input.expectedToken);
    if (this.nameTaken(input.name)) {
      throw new AppError('validation_failed', `A profile named "${input.name}" already exists`, 409, {
        field: 'name',
      });
    }
    return this.createProfile({
      name: input.name,
      description: row.description ?? undefined,
      enabled: normalizeEnabled(JSON.parse(row.enabled_json)),
    });
  }

  archiveProfile(profileId: string, expectedToken?: string): ProfileSummary {
    const row = this.row(profileId);
    this.assertEditable(row);
    if (expectedToken !== undefined) this.checkToken(row, expectedToken);
    return this.database.transaction(() => {
      this.database.db
        .prepare('UPDATE profiles SET archived_at = ? WHERE id = ?')
        .run(new Date().toISOString(), profileId);
      const rev = this.revisions.append({
        kind: 'profile.archived',
        profileId,
        payload: { name: row.name },
      });
      this.database.db.prepare('UPDATE profiles SET current_seq = ? WHERE id = ?').run(rev.seq, profileId);
      return this.summary(this.row(profileId));
    });
  }

  /** Restore an older profile revision's selection as a new append-only profile revision. */
  restoreProfileRevision(profileId: string, rawInput: unknown): ProfileSummary {
    const input = RestoreProfileRequestSchema.parse(rawInput);
    const row = this.row(profileId);
    this.assertEditable(row);
    this.checkToken(row, input.expectedToken);
    const revision = this.revisions.get(input.revisionId);
    const parsedRevision = revision ? RevisionSchema.safeParse(revision) : null;
    if (!parsedRevision || !parsedRevision.success || parsedRevision.data.profileId !== profileId) {
      throw new NotFoundError('Profile revision not found');
    }
    const rev = parsedRevision.data;
    if (rev.kind === 'profile.archived') {
      throw validation('Archived profile revisions cannot be restored');
    }
    if (!rev.payload.enabled) {
      throw validation('Profile revision does not contain a restorable selection');
    }
    const enabled = normalizeEnabled(rev.payload.enabled);
    for (const category of ['config', 'context', 'skill', 'agent'] as ItemCategory[]) {
      for (const itemId of enabled[category]) {
        this.assertItemSelectable(itemId, category);
      }
    }
    return this.database.transaction(() => {
      this.database.db.prepare('UPDATE profiles SET enabled_json = ? WHERE id = ?').run(JSON.stringify(enabled), profileId);
      const newRev = this.revisions.append({
        kind: 'profile.restored',
        profileId,
        restoredFrom: rev.id,
        payload: {
          name: row.name,
          description: row.description,
          enabled,
          restoredFrom: rev.id,
        },
      });
      this.database.db.prepare('UPDATE profiles SET current_seq = ? WHERE id = ?').run(newRev.seq, profileId);
      return this.summary(this.row(profileId));
    });
  }

  getEnabled(profileId: string): ProfileEnabled {
    return normalizeEnabled(JSON.parse(this.row(profileId).enabled_json));
  }

  /** All non-archived library items of one category, as active/inactive ids. */
  deriveActiveInactive(profileId: string, category: ItemCategory): { active: string[]; inactive: string[] } {
    const enabled = this.getEnabled(profileId)[category];
    const all = this.library
      .listItems({ category, limit: 200, offset: 0 })
      .items.map((item) => item.id);
    return { active: enabled.filter((id) => all.includes(id)), inactive: all.filter((id) => !enabled.includes(id)) };
  }

  revisionHistory(profileId: string, limit = 50, offset = 0) {
    this.row(profileId);
    return this.revisions.listForProfile(profileId, { limit, offset });
  }
}
