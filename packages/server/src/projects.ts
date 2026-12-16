import {
  PinCurrentItemSchema,
  SaveCurrentAsProfileSchema,
  SetAutoApplySchema,
  ToggleCurrentItemSchema,
  type CurrentRef,
  type ItemCategory,
  type ProfileApplyPreview,
  type ProfileEnabled,
  type ProjectRefState,
  type ProjectState,
  type RuntimeProject,
} from '@changent/shared';
import { AppError } from './errors.js';
import { staleState, validation } from './http-errors.js';
import type { LibraryService } from './library.js';
import type { ProfileService } from './profiles.js';
import type { RevisionService } from './revisions.js';
import type { MetadataDatabase } from './storage/database.js';
import type { ApplyTriggerEvent } from './apply-events.js';

interface ProjectStateRow {
  project_id: string;
  current_json: string;
  auto_apply: number;
  current_seq: number;
  updated_at: string;
  baseline_json: string;
}

interface CurrentJson {
  refs: CurrentRef[];
}

const CATEGORIES: ItemCategory[] = ['config', 'context', 'skill', 'agent'];

function emptyEnabled(): ProfileEnabled {
  return { config: [], context: [], skill: [], agent: [] };
}

const SECRET_TOKEN_RE = /\{\{secret:([A-Za-z][A-Za-z0-9_.-]{0,127})\}\}/g;

export function extractCredentialNames(template: string): string[] {
  const names = new Set<string>();
  // Strip escaped literal braces before scanning.
  const unescaped = template.replace(/\{\{\{\{secret:[^}]*\}\}\}\}/g, '');
  for (const match of unescaped.matchAll(SECRET_TOKEN_RE)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names].sort();
}

export class ProjectService {
  onChange?: (event: ApplyTriggerEvent) => void;

  constructor(
    private readonly database: MetadataDatabase,
    private readonly revisions: RevisionService,
    private readonly library: LibraryService,
    private readonly profiles: ProfileService,
    private readonly knownProjects: () => RuntimeProject[],
  ) {}

  private projectInfo(projectId: string): RuntimeProject {
    const project = this.knownProjects().find((p) => p.id === projectId);
    if (!project) throw new AppError('target_unavailable', 'Project is not authorized in the runtime manifest', 409);
    return project;
  }

  private ensureRow(projectId: string): ProjectStateRow {
    let row = this.database.db
      .prepare('SELECT * FROM project_states WHERE project_id = ?')
      .get(projectId) as ProjectStateRow | undefined;
    if (!row) {
      const now = new Date().toISOString();
      this.database.db
        .prepare(
          `INSERT INTO project_states (project_id, current_json, auto_apply, current_seq, updated_at, baseline_json)
           VALUES (?, '{"refs":[]}', 0, 0, ?, '{}')`,
        )
        .run(projectId, now);
      row = this.database.db.prepare('SELECT * FROM project_states WHERE project_id = ?').get(projectId) as ProjectStateRow;
    }
    return row;
  }

  private parseRefs(row: ProjectStateRow): CurrentRef[] {
    const parsed = JSON.parse(row.current_json) as CurrentJson;
    return parsed.refs ?? [];
  }

  private parseBaseline(row: ProjectStateRow): Record<string, string> {
    return JSON.parse(row.baseline_json || '{}') as Record<string, string>;
  }

  private refCategory(ref: CurrentRef): ItemCategory | null {
    if (!this.library.itemExists(ref.itemId)) return null;
    return this.library.rowForInternal(ref.itemId).category as ItemCategory;
  }

  private currentEnabled(refs: CurrentRef[]): ProfileEnabled {
    const enabled = emptyEnabled();
    for (const ref of refs) {
      const category = this.refCategory(ref);
      if (!category) continue;
      if (!enabled[category].includes(ref.itemId)) enabled[category].push(ref.itemId);
    }
    for (const category of CATEGORIES) enabled[category].sort();
    return enabled;
  }

  private matchingProfiles(refs: CurrentRef[]): { ids: string[]; names: string[] } {
    const hasPins = refs.some((ref) => Boolean(ref.versionId));
    if (hasPins) return { ids: [], names: [] };
    const current = this.currentEnabled(refs);
    const ids: string[] = [];
    const names: string[] = [];
    for (const profile of this.profiles.listProfiles()) {
      const same = CATEGORIES.every((category) => {
        const a = [...current[category]].sort();
        const b = [...profile.enabled[category]].sort();
        return a.length === b.length && a.every((value, index) => value === b[index]);
      });
      if (same) {
        ids.push(profile.id);
        names.push(profile.name);
      }
    }
    return { ids, names };
  }

  private buildState(project: RuntimeProject, row: ProjectStateRow): ProjectState {
    const refs = this.parseRefs(row);
    const baseline = this.parseBaseline(row);
    const refStates: ProjectRefState[] = [];
    for (const ref of refs) {
      if (!this.library.itemExists(ref.itemId)) continue;
      const item = this.library.getItem(ref.itemId);
      const pinned = Boolean(ref.versionId);
      const baselineVersionId = baseline[ref.itemId] ?? null;
      const pendingUpdate = !pinned && baselineVersionId !== null && baselineVersionId !== item.latestVersionId;
      refStates.push({
        itemId: ref.itemId,
        category: item.category,
        displayName: item.displayName,
        slug: item.slug,
        pinned,
        versionId: ref.versionId ?? null,
        latestVersionId: item.latestVersionId,
        latestVersionNumber: item.latestVersionNumber,
        baselineVersionId,
        pendingUpdate,
        archived: Boolean(item.archivedAt),
      });
    }
    const matched = this.matchingProfiles(refs);
    return {
      projectId: project.id,
      name: project.name,
      slug: project.slug,
      current: { refs },
      refStates,
      token: `rev:${row.current_seq}`,
      autoApply: Boolean(row.auto_apply),
      matchedProfileId: matched.ids[0] ?? null,
      matchedProfileName: matched.names[0] ?? null,
      matchingProfileIds: matched.ids,
      headless: matched.ids.length === 0,
      pinnedCount: refs.filter((ref) => Boolean(ref.versionId)).length,
      pendingUpdateCount: refStates.filter((ref) => ref.pendingUpdate).length,
    };
  }

  getState(projectId: string): ProjectState {
    const project = this.projectInfo(projectId);
    const row = this.ensureRow(projectId);
    return this.buildState(project, row);
  }

  private requireToken(row: ProjectStateRow, expectedToken: string): void {
    const current = `rev:${row.current_seq}`;
    if (expectedToken !== current) throw staleState({ currentToken: current });
  }

  private mutate(
    projectId: string,
    expectedToken: string,
    kind: 'current.updated' | 'current.auto_apply_changed',
    payload: Record<string, unknown>,
    updateSql: string,
    params: unknown[],
  ): ProjectState {
    const project = this.projectInfo(projectId);
    const row = this.ensureRow(projectId);
    this.requireToken(row, expectedToken);
    return this.database.transaction(() => {
      const rev = this.revisions.append({ kind, projectId, payload });
      this.database.db.prepare(updateSql).run(...params, rev.seq, projectId);
      return this.buildState(project, this.ensureRow(projectId));
    });
  }

  toggleItem(projectId: string, rawInput: unknown): ProjectState {
    const input = ToggleCurrentItemSchema.parse(rawInput);
    this.projectInfo(projectId);
    const row = this.ensureRow(projectId);
    this.requireToken(row, input.expectedToken);
    if (!this.library.itemExists(input.itemId)) throw validation('Library item not found', { field: 'itemId' });
    if (input.enabled && this.library.isArchived(input.itemId)) {
      throw validation('Archived items cannot be enabled in Current', { field: 'itemId' });
    }
    const refs = this.parseRefs(row);
    const baseline = this.parseBaseline(row);
    const existing = refs.find((ref) => ref.itemId === input.itemId);
    if (input.enabled) {
      if (!existing) refs.push({ itemId: input.itemId, versionId: null });
      const latest = this.library.getItem(input.itemId).latestVersionId;
      baseline[input.itemId] = latest;
    } else {
      const index = refs.findIndex((ref) => ref.itemId === input.itemId);
      if (index >= 0) refs.splice(index, 1);
      delete baseline[input.itemId];
    }
    const state = this.mutate(
      projectId,
      input.expectedToken,
      'current.updated',
      { action: input.enabled ? 'enabled' : 'disabled', itemId: input.itemId, current: { refs } },
      'UPDATE project_states SET current_json = ?, baseline_json = ?, updated_at = ?, current_seq = ? WHERE project_id = ?',
      [JSON.stringify({ refs }), JSON.stringify(baseline), new Date().toISOString()],
    );
    if (state.autoApply) this.onChange?.({ type: 'current.changed', projectId });
    return state;
  }

  setPin(projectId: string, rawInput: unknown): ProjectState {
    const input = PinCurrentItemSchema.parse(rawInput);
    this.projectInfo(projectId);
    const row = this.ensureRow(projectId);
    this.requireToken(row, input.expectedToken);
    const refs = this.parseRefs(row);
    const ref = refs.find((r) => r.itemId === input.itemId);
    if (!ref) throw validation('Item is not enabled in this project Current', { field: 'itemId' });
    if (input.versionId !== null) {
      try {
        this.library.getVersion(input.itemId, input.versionId);
      } catch {
        throw validation('Pinned version does not belong to this item', { field: 'versionId' });
      }
    }
    ref.versionId = input.versionId;
    const baseline = this.parseBaseline(row);
    baseline[input.itemId] =
      input.versionId ?? this.library.getItem(input.itemId).latestVersionId;
    const state = this.mutate(
      projectId,
      input.expectedToken,
      'current.updated',
      { action: input.versionId ? 'pinned' : 'updated_to_latest', itemId: input.itemId, versionId: input.versionId, current: { refs } },
      'UPDATE project_states SET current_json = ?, baseline_json = ?, updated_at = ?, current_seq = ? WHERE project_id = ?',
      [JSON.stringify({ refs }), JSON.stringify(baseline), new Date().toISOString()],
    );
    if (state.autoApply) this.onChange?.({ type: 'current.changed', projectId });
    return state;
  }

  updateToLatest(projectId: string, rawInput: { expectedToken: string; itemId: string }): ProjectState {
    return this.setPin(projectId, { ...rawInput, versionId: null });
  }

  setAutoApply(projectId: string, rawInput: unknown): { state: ProjectState; pendingChanges: boolean } {
    const input = SetAutoApplySchema.parse(rawInput);
    const state = this.mutate(
      projectId,
      input.expectedToken,
      'current.auto_apply_changed',
      { autoApply: input.autoApply },
      'UPDATE project_states SET auto_apply = ?, updated_at = ?, current_seq = ? WHERE project_id = ?',
      [input.autoApply ? 1 : 0, new Date().toISOString()],
    );
    const pendingChanges = state.pendingUpdateCount > 0 || (input.autoApply && state.current.refs.length > 0);
    if (input.autoApply) this.onChange?.({ type: 'auto_apply_enabled', projectId });
    return { state, pendingChanges };
  }

  saveCurrentAsProfile(projectId: string, rawInput: unknown): { profileId: string; name: string; state: ProjectState } {
    const input = SaveCurrentAsProfileSchema.parse(rawInput);
    this.projectInfo(projectId);
    const row = this.ensureRow(projectId);
    this.requireToken(row, input.expectedToken);
    const refs = this.parseRefs(row);
    const enabled = this.currentEnabled(refs);
    const profile = this.profiles.createProfile({
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
      enabled,
    });
    return { profileId: profile.id, name: profile.name, state: this.buildState(this.projectInfo(projectId), this.ensureRow(projectId)) };
  }

  prepareProfileApply(projectId: string, profileId: string): ProfileApplyPreview {
    this.projectInfo(projectId);
    const profile = this.profiles.getProfile(profileId, false);
    if (profile.archivedAt) throw validation('Archived profiles cannot be applied');
    const row = this.ensureRow(projectId);
    const refs = this.parseRefs(row);
    const currentEnabled = this.currentEnabled(refs);
    const hasPins = refs.some((ref) => Boolean(ref.versionId));
    const differs = CATEGORIES.some((category) => {
      const a = [...currentEnabled[category]].sort();
      const b = [...profile.enabled[category]].sort();
      return a.length !== b.length || a.some((value, index) => value !== b[index]);
    });
    const matched = this.matchingProfiles(refs);
    const currentIsHeadless = matched.ids.length === 0;
    return {
      projectId,
      profileId,
      profileName: profile.name,
      requiresConfirmation: differs || hasPins || currentIsHeadless,
      currentIsHeadless,
      currentEnabled,
      desiredEnabled: profile.enabled,
    };
  }

  /** Replace Current with the profile's latest-version references; call after preflight. */
  replaceCurrentWithProfile(projectId: string, profileId: string): ProjectState {
    void this.projectInfo(projectId);
    const profile = this.profiles.getProfile(profileId, false);
    if (profile.archivedAt) throw validation('Archived profiles cannot be applied');
    const refs: CurrentRef[] = [];
    const baseline: Record<string, string> = {};
    for (const category of CATEGORIES) {
      for (const itemId of profile.enabled[category]) {
        if (!this.library.itemExists(itemId)) continue;
        if (this.library.isArchived(itemId)) {
          throw validation('Profile references an archived item', { field: 'itemId', itemId });
        }
        refs.push({ itemId, versionId: null });
        baseline[itemId] = this.library.getItem(itemId).latestVersionId;
      }
    }
    this.ensureRow(projectId);
    return this.database.transaction(() => {
      const rev = this.revisions.append({
        kind: 'current.updated',
        projectId,
        payload: { action: 'profile_applied', sourceProfileId: profileId, current: { refs } },
      });
      this.database.db
        .prepare(
          'UPDATE project_states SET current_json = ?, baseline_json = ?, updated_at = ?, current_seq = ? WHERE project_id = ?',
        )
        .run(JSON.stringify({ refs }), JSON.stringify(baseline), new Date().toISOString(), rev.seq, projectId);
      return this.buildState(this.projectInfo(projectId), this.ensureRow(projectId));
    });
  }

  /** Record resolved versions as the latest baseline after a successful apply. */
  recordAppliedVersions(projectId: string, resolved: Record<string, string>): void {
    const row = this.ensureRow(projectId);
    const baseline = { ...this.parseBaseline(row), ...resolved };
    this.database.db
      .prepare('UPDATE project_states SET baseline_json = ? WHERE project_id = ?')
      .run(JSON.stringify(baseline), projectId);
  }

  /** Projects affected by an item version change (only unpinned references). */
  affectedByItemChange(itemId: string): Array<{ projectId: string; autoApply: boolean }> {
    const rows = this.database.db.prepare('SELECT * FROM project_states').all() as ProjectStateRow[];
    return rows
      .filter((row) => this.parseRefs(row).some((ref) => ref.itemId === itemId && !ref.versionId))
      .map((row) => ({ projectId: row.project_id, autoApply: Boolean(row.auto_apply) }))
      .sort((a, b) => a.projectId.localeCompare(b.projectId));
  }

  /** Projects affected by a credential value change (Current references items using the name). */
  affectedByCredentialChange(name: string): Array<{ projectId: string; autoApply: boolean }> {
    const rows = this.database.db.prepare('SELECT * FROM project_states').all() as ProjectStateRow[];
    const users = new Map<string, boolean>();
    for (const row of rows) {
      const refs = this.parseRefs(row);
      const uses = refs.some((ref) => {
        if (!this.library.itemExists(ref.itemId)) return false;
        return extractCredentialNames(this.library.templateTextForItem(ref.itemId)).includes(name);
      });
      if (uses) users.set(row.project_id, Boolean(row.auto_apply));
    }
    return [...users.entries()]
      .map(([projectId, autoApply]) => ({ projectId, autoApply }))
      .sort((a, b) => a.projectId.localeCompare(b.projectId));
  }

  /** Projects affected by a Current change (just that project). */
  affectedByCurrentChange(projectId: string): Array<{ projectId: string; autoApply: boolean }> {
    const row = this.database.db.prepare('SELECT * FROM project_states WHERE project_id = ?').get(projectId) as
      | ProjectStateRow
      | undefined;
    if (!row) return [];
    return [{ projectId, autoApply: Boolean(row.auto_apply) }];
  }
}

