import {
  ApplyOperationSchema,
  ApplyResultSchema,
  ApplySnapshotSchema,
  ApplyStatusSchema,
  ApplyProfileRequestSchema,
  ApplyRequestSchema,
  BootstrapResponseSchema,
  CreateItemSchema,
  CreateProfileSchema,
  DriftReportSchema,
  DriftResolutionResultSchema,
  DriftResolveRequestSchema,
  GitHubCommitRequestSchema,
  GitHubCommitResultSchema,
  GitHubPreviewRequestSchema,
  GitHubPreviewSchema,
  HealthResponseSchema,
  ItemDetailSchema,
  ItemListResponseSchema,
  ProfileApplyPreviewSchema,
  ProfileSummarySchema,
  ProjectHistoryResponseSchema,
  ProjectStateSchema,
  RestoreRequestSchema,
  RestoreProfileRequestSchema,
  RestoreItemRequestSchema,
  SetCredentialSchema,
  SkillBundleEditSchema,
  ToggleProfileItemSchema,
  ToggleCurrentItemSchema,
  PinCurrentItemSchema,
  SetAutoApplySchema,
  SaveCurrentAsProfileSchema,
  SnapshotDetailSchema,
  UpdateItemSchema,
  UpdateProfileSchema,
  CloneProfileSchema,
  CredentialScopeSchema,
  type ApplyOperation,
  type ApplyResult,
  type ApplySnapshot,
  type ApplyStatus,
  type BootstrapResponse,
  type CredentialSummary,
  type DriftReport,
  type DriftResolutionResult,
  type GitHubCommitResult,
  type GitHubPreview,
  type HealthResponse,
  type ItemDetail,
  type ItemListResponse,
  type ItemSummary,
  type ProfileApplyPreview,
  type ProjectHistoryResponse,
  type ProjectRefState,
  type ProjectState,
  type RestoreResult,
  type SnapshotDetail,
  type ProfileSummary,
  type SkillFile,
} from '@changent/shared';
import { z } from 'zod';

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details?: unknown,
    readonly requestId?: string,
    readonly serverMessage?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const FRIENDLY_MESSAGES: Record<string, string> = {
  validation_failed: 'Some input could not be accepted. Check the highlighted fields and try again.',
  not_found: 'That resource no longer exists. It may have been archived or removed.',
  forbidden: 'This action is not allowed.',
  csrf_invalid: 'Your session changed. Reload the page and try again.',
  host_rejected: 'This request was blocked because the server address is not allowed.',
  origin_rejected: 'Cross-origin requests are not allowed.',
  stale_state: 'Someone else changed this state since you loaded it. Refresh and try again.',
  config_conflict: 'Two or more config blocks use the same root key. Resolve the conflict before continuing.',
  secret_missing: 'One or more required credentials are missing. Add them on the Secrets page.',
  vault_unavailable: 'The credential vault is unavailable. Check the host master key and restart.',
  drift_detected: 'External changes were detected in the project files. Resolve drift first.',
  unmanaged_collision: 'An unmanaged file blocks this change. Rename or resolve it on the host first.',
  target_unavailable: 'The project target is unavailable. Check that the host mount exists.',
  recovery_required: 'This project needs recovery before more changes can be applied.',
  import_failed: 'The import could not be completed.',
  single_instance: 'Another Changent instance is using this data directory.',
  internal_error: 'The server could not complete the request. No changes were reported as successful.',
  network_error: 'Cannot reach the Changent server. Check that it is running and try again.',
};

export function friendlyErrorMessage(error: ApiError): string {
  const mapped = FRIENDLY_MESSAGES[error.code];
  if (
    error.code === 'validation_failed' &&
    error.serverMessage &&
    !(error.details as { issues?: unknown } | undefined)?.issues
  ) {
    return error.serverMessage;
  }
  if ((error.code === 'not_found' || error.code === 'import_failed') && error.serverMessage) return error.serverMessage;
  if (error.code === 'secret_missing') {
    const missing = (error.details as { missing?: string[] } | undefined)?.missing;
    if (missing && missing.length > 0) return `Missing credential${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}`;
  }
  if (error.code === 'config_conflict') {
    const conflicts = (error.details as { conflicts?: Array<{ key: string }> } | undefined)?.conflicts;
    if (conflicts && conflicts.length > 0) {
      return `Config key conflict: ${conflicts.map((c) => c.key).join(', ')}`;
    }
  }
  if (error.code === 'unmanaged_collision') {
    const path = (error.details as { path?: string } | undefined)?.path;
    if (path) return `Unmanaged path blocks this change: ${path}`;
  }
  if (error.code === 'drift_detected') {
    const paths = (error.details as { paths?: string[] } | undefined)?.paths;
    if (paths && paths.length > 0) return `External changes detected at: ${paths.join(', ')}`;
  }
  return mapped ?? 'The request could not be completed. Try again.';
}

const ProfileListSchema = z.object({ profiles: z.array(ProfileSummarySchema) });
const ItemVersionsSchema = z.object({ versions: z.array(z.unknown()) });
const RevisionHistorySchema = z.object({ items: z.array(z.unknown()), total: z.number(), nextOffset: z.number().nullable() });
const SecretListSchema = z.object({
  vault: z.object({ status: z.enum(['available', 'unavailable']), reason: z.string().optional() }),
  credentials: z.array(
    z.object({
      name: z.string(),
      scope: z.enum(['global', 'project']),
      projectId: z.string().nullable(),
      createdAt: z.string(),
      updatedAt: z.string(),
      usage: z.object({
        items: z.array(z.object({ id: z.string(), displayName: z.string(), category: z.string() })),
        projects: z.array(z.string()),
      }),
    }),
  ),
});
const SkillFileListSchema = z.object({ files: z.array(z.unknown()) });
const SnapshotListSchema = z.object({
  snapshots: z.array(ApplySnapshotSchema),
  total: z.number(),
  limit: z.number(),
  offset: z.number(),
  nextOffset: z.number().nullable(),
});
const OperationListSchema = z.object({
  operations: z.array(ApplyOperationSchema),
  total: z.number(),
  limit: z.number(),
  offset: z.number(),
  nextOffset: z.number().nullable(),
});
const ProjectAvailabilityListSchema = z.object({
  projects: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      slug: z.string(),
      containerTargetPath: z.string(),
      available: z.boolean(),
      unavailableReason: z.string().optional(),
    }),
  ),
});

export interface ProjectSummaryWithAvailability {
  id: string;
  name: string;
  slug: string;
  containerTargetPath: string;
  available: boolean;
  unavailableReason?: string;
}

export interface SkillFileText {
  path: string;
  size: number;
  mode: number;
  executable: boolean;
  binary: boolean;
  hash: string;
  content?: string;
}

export interface ItemVersionSummary {
  id: string;
  itemId: string;
  versionNumber: number;
  contentHash: string;
  createdAt: string;
  restoredFrom?: string;
  provenance?: Record<string, unknown>;
}

export class ApiClient {
  csrfToken = '';

  private async parseError(response: Response): Promise<ApiError> {
    let payload: { code?: string; message?: string; details?: unknown; requestId?: string } = {};
    try {
      payload = (await response.json()) as typeof payload;
    } catch {
      // keep empty
    }
    const code = payload.code ?? 'internal_error';
    const error = new ApiError(
      code,
      FRIENDLY_MESSAGES[code] ?? 'The request could not be completed.',
      response.status,
      payload.details,
      payload.requestId,
      payload.message,
    );
    return error;
  }

  private async request<T>(
    method: string,
    path: string,
    options: { body?: unknown; schema?: z.ZodType<T>; headers?: Record<string, string>; rawBody?: BodyInit; retryCsrf?: boolean } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json', ...(options.headers ?? {}) };
    if (method !== 'GET' && this.csrfToken) headers['x-changent-csrf'] = this.csrfToken;
    let body: BodyInit | undefined;
    if (options.rawBody !== undefined) {
      body = options.rawBody;
    } else if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    let response: Response;
    try {
      response = await fetch(path, { method, headers, ...(body !== undefined ? { body } : {}) });
    } catch {
      throw new ApiError('network_error', 'Cannot reach the Changent server. Check that it is running and try again.', 0);
    }
    if (response.status === 403) {
      const error = await this.parseError(response.clone());
      if (error.code === 'csrf_invalid' && options.retryCsrf !== false) {
        await this.bootstrap();
        return this.request<T>(method, path, { ...options, retryCsrf: false });
      }
      throw error;
    }
    if (!response.ok) throw await this.parseError(response);
    if (options.schema) {
      const json = (await response.json()) as unknown;
      try {
        return options.schema.parse(json);
      } catch {
        throw new ApiError('internal_error', 'The server returned an unexpected response shape.', response.status);
      }
    }
    return (await response.json()) as T;
  }

  async bootstrap(): Promise<BootstrapResponse> {
    const result = await this.request('GET', '/api/bootstrap', { schema: BootstrapResponseSchema });
    this.csrfToken = result.csrfToken;
    return result;
  }

  async health(): Promise<HealthResponse> {
    return this.request('GET', '/api/health', { schema: HealthResponseSchema });
  }

  async listProjects(): Promise<ProjectSummaryWithAvailability[]> {
    const result = await this.request('GET', '/api/projects', { schema: ProjectAvailabilityListSchema });
    return result.projects;
  }

  async listItems(query: { category?: string; q?: string; includeArchived?: boolean; limit?: number; offset?: number } = {}): Promise<ItemListResponse> {
    const params = new URLSearchParams();
    if (query.category) params.set('category', query.category);
    if (query.q) params.set('q', query.q);
    if (query.includeArchived) params.set('includeArchived', 'true');
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.offset !== undefined) params.set('offset', String(query.offset));
    const suffix = params.toString();
    return this.request('GET', `/api/items${suffix ? `?${suffix}` : ''}`, { schema: ItemListResponseSchema });
  }

  async getItem(itemId: string): Promise<ItemDetail> {
    return this.request('GET', `/api/items/${encodeURIComponent(itemId)}`, { schema: ItemDetailSchema });
  }

  async createItem(input: unknown): Promise<ItemDetail> {
    return this.request('POST', '/api/items', { body: CreateItemSchema.parse(input), schema: ItemDetailSchema });
  }

  async updateItem(itemId: string, input: unknown): Promise<ItemDetail> {
    return this.request('PATCH', `/api/items/${encodeURIComponent(itemId)}`, {
      body: UpdateItemSchema.parse(input),
      schema: ItemDetailSchema,
    });
  }

  async archiveItem(itemId: string, expectedToken: string): Promise<ItemDetail> {
    return this.request('POST', `/api/items/${encodeURIComponent(itemId)}/archive`, {
      body: { expectedToken },
      schema: ItemDetailSchema,
    });
  }

  async restoreItemVersion(itemId: string, input: { versionId: string; expectedToken: string }): Promise<ItemDetail> {
    return this.request('POST', `/api/items/${encodeURIComponent(itemId)}/restore`, {
      body: RestoreItemRequestSchema.parse(input),
      schema: ItemDetailSchema,
    });
  }

  async listItemVersions(itemId: string): Promise<ItemVersionSummary[]> {
    const result = await this.request('GET', `/api/items/${encodeURIComponent(itemId)}/versions`, {
      schema: ItemVersionsSchema,
    });
    return result.versions as ItemVersionSummary[];
  }

  async itemRevisions(itemId: string): Promise<unknown[]> {
    const result = await this.request('GET', `/api/items/${encodeURIComponent(itemId)}/revisions`, {
      schema: RevisionHistorySchema,
    });
    return result.items;
  }

  async validateItem(input: unknown): Promise<{ valid: boolean; errors: Array<{ field: string; message: string }> }> {
    return this.request('POST', '/api/items/validate', { body: input });
  }

  async uploadAgent(form: FormData): Promise<ItemDetail> {
    return this.request('POST', '/api/items/upload-agent', { rawBody: form, schema: ItemDetailSchema });
  }

  async uploadSkill(form: FormData): Promise<ItemDetail> {
    return this.request('POST', '/api/items/upload-skill', { rawBody: form, schema: ItemDetailSchema });
  }

  async listSkillFiles(itemId: string, versionId?: string): Promise<SkillFile[]> {
    const suffix = versionId ? `?versionId=${encodeURIComponent(versionId)}` : '';
    const result = await this.request('GET', `/api/items/${encodeURIComponent(itemId)}/files${suffix}`, {
      schema: SkillFileListSchema,
    });
    return result.files as SkillFile[];
  }

  async readSkillFile(itemId: string, path: string, versionId?: string): Promise<SkillFileText> {
    const params = new URLSearchParams();
    if (versionId) params.set('versionId', versionId);
    params.set('download', '0');
    const encodedPath = path.split('/').map(encodeURIComponent).join('/');
    return this.request(
      'GET',
      `/api/items/${encodeURIComponent(itemId)}/files/${encodedPath}?${params.toString()}`,
      { headers: { Accept: 'application/json' } },
    );
  }

  skillDownloadUrl(itemId: string, path: string, versionId?: string): string {
    const encodedPath = path.split('/').map(encodeURIComponent).join('/');
    const query = new URLSearchParams({ download: '1' });
    if (versionId) query.set('versionId', versionId);
    return `/api/items/${encodeURIComponent(itemId)}/files/${encodedPath}?${query.toString()}`;
  }

  async editSkillBundle(itemId: string, input: z.input<typeof SkillBundleEditSchema>): Promise<ItemDetail> {
    return this.request('POST', `/api/items/${encodeURIComponent(itemId)}/skill/edit`, {
      body: SkillBundleEditSchema.parse(input),
      schema: ItemDetailSchema,
    });
  }

  async githubPreview(input: z.input<typeof GitHubPreviewRequestSchema>): Promise<GitHubPreview> {
    return this.request('POST', '/api/imports/github/preview', {
      body: GitHubPreviewRequestSchema.parse(input),
      schema: GitHubPreviewSchema,
    });
  }

  async githubCommit(input: z.input<typeof GitHubCommitRequestSchema>): Promise<GitHubCommitResult> {
    return this.request('POST', '/api/imports/github/commit', {
      body: GitHubCommitRequestSchema.parse(input),
      schema: GitHubCommitResultSchema,
    });
  }

  async listProfiles(includeArchived = false): Promise<ProfileSummary[]> {
    const result = await this.request('GET', `/api/profiles${includeArchived ? '?includeArchived=true' : ''}`, {
      schema: ProfileListSchema,
    });
    return result.profiles as unknown as ProfileSummary[];
  }

  async getProfile(profileId: string): Promise<{ profile: ProfileSummary; sections: Record<string, { active: ItemSummary[]; inactive: ItemSummary[] }>; revisions: Array<{ id: string; seq: number; kind: string; timestamp: string }> }> {
    return this.request('GET', `/api/profiles/${encodeURIComponent(profileId)}`);
  }

  async createProfile(input: z.input<typeof CreateProfileSchema>): Promise<ProfileSummary> {
    return (await this.request('POST', '/api/profiles', {
      body: CreateProfileSchema.parse(input),
      schema: ProfileSummarySchema,
    })) as unknown as ProfileSummary;
  }

  async updateProfile(profileId: string, input: z.input<typeof UpdateProfileSchema>): Promise<ProfileSummary> {
    return this.request('PATCH', `/api/profiles/${encodeURIComponent(profileId)}`, {
      body: UpdateProfileSchema.parse(input),
      schema: ProfileSummarySchema,
    }) as unknown as Promise<ProfileSummary>;
  }

  async toggleProfileItem(profileId: string, input: z.input<typeof ToggleProfileItemSchema>): Promise<ProfileSummary> {
    return this.request('POST', `/api/profiles/${encodeURIComponent(profileId)}/items`, {
      body: ToggleProfileItemSchema.parse(input),
      schema: ProfileSummarySchema,
    }) as unknown as Promise<ProfileSummary>;
  }

  async cloneProfile(profileId: string, input: z.input<typeof CloneProfileSchema>): Promise<ProfileSummary> {
    return this.request('POST', `/api/profiles/${encodeURIComponent(profileId)}/clone`, {
      body: CloneProfileSchema.parse(input),
      schema: ProfileSummarySchema,
    }) as unknown as Promise<ProfileSummary>;
  }

  async archiveProfile(profileId: string, expectedToken: string): Promise<ProfileSummary> {
    return this.request('POST', `/api/profiles/${encodeURIComponent(profileId)}/archive`, {
      body: { expectedToken },
      schema: ProfileSummarySchema,
    }) as unknown as Promise<ProfileSummary>;
  }

  async restoreProfileRevision(profileId: string, input: z.input<typeof RestoreProfileRequestSchema>): Promise<ProfileSummary> {
    return this.request('POST', `/api/profiles/${encodeURIComponent(profileId)}/restore`, {
      body: RestoreProfileRequestSchema.parse(input),
      schema: ProfileSummarySchema,
    }) as unknown as Promise<ProfileSummary>;
  }

  async profileHistory(profileId: string): Promise<{ items: unknown[]; total: number; nextOffset: number | null }> {
    return this.request('GET', `/api/profiles/${encodeURIComponent(profileId)}/history`, {
      schema: RevisionHistorySchema,
    });
  }

  async getProjectState(projectId: string): Promise<ProjectState> {
    return this.request('GET', `/api/projects/${encodeURIComponent(projectId)}`, { schema: ProjectStateSchema });
  }

  async toggleCurrentItem(projectId: string, input: z.input<typeof ToggleCurrentItemSchema>): Promise<ProjectState> {
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/current/toggle`, {
      body: ToggleCurrentItemSchema.parse(input),
      schema: ProjectStateSchema,
    });
  }

  async setCurrentPin(projectId: string, input: z.input<typeof PinCurrentItemSchema>): Promise<ProjectState> {
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/current/pin`, {
      body: PinCurrentItemSchema.parse(input),
      schema: ProjectStateSchema,
    });
  }

  async updateToLatest(projectId: string, expectedToken: string, itemId: string): Promise<ProjectState> {
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/current/update-to-latest`, {
      body: { expectedToken, itemId },
      schema: ProjectStateSchema,
    });
  }

  async setAutoApply(projectId: string, input: z.input<typeof SetAutoApplySchema>): Promise<{ state: ProjectState; pendingChanges: boolean; status?: ApplyStatus }> {
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/auto-apply`, {
      body: SetAutoApplySchema.parse(input),
    });
  }

  async saveCurrentAsProfile(projectId: string, input: z.input<typeof SaveCurrentAsProfileSchema>): Promise<{ profileId: string; name: string; state: ProjectState }> {
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/save-as-profile`, {
      body: SaveCurrentAsProfileSchema.parse(input),
    });
  }

  async profileApplyPreview(projectId: string, profileId: string): Promise<ProfileApplyPreview> {
    return this.request(
      'GET',
      `/api/projects/${encodeURIComponent(projectId)}/profile-apply/${encodeURIComponent(profileId)}/preview`,
      { schema: ProfileApplyPreviewSchema },
    );
  }

  async compilePreview(projectId: string): Promise<Record<string, unknown>> {
    return this.request('GET', `/api/projects/${encodeURIComponent(projectId)}/compile-preview`);
  }

  async applyProject(projectId: string, input: z.input<typeof ApplyRequestSchema>, idempotencyKey: string): Promise<ApplyResult> {
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/apply`, {
      body: ApplyRequestSchema.parse(input),
      schema: ApplyResultSchema,
      headers: { 'Idempotency-Key': idempotencyKey },
    });
  }

  async applyProfile(projectId: string, profileId: string, input: z.input<typeof ApplyProfileRequestSchema>, idempotencyKey: string): Promise<ApplyResult> {
    return this.request(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/profile-apply/${encodeURIComponent(profileId)}`,
      {
        body: ApplyProfileRequestSchema.parse(input),
        schema: ApplyResultSchema,
        headers: { 'Idempotency-Key': idempotencyKey },
      },
    );
  }

  async applyStatus(projectId: string): Promise<ApplyStatus> {
    return this.request('GET', `/api/projects/${encodeURIComponent(projectId)}/apply-status`, {
      schema: ApplyStatusSchema,
    });
  }

  async listSnapshots(projectId: string, query: { limit?: number; offset?: number } = {}): Promise<{ snapshots: ApplySnapshot[]; total: number; nextOffset: number | null }> {
    const params = new URLSearchParams();
    if (query.limit) params.set('limit', String(query.limit));
    if (query.offset) params.set('offset', String(query.offset));
    const suffix = params.toString();
    return this.request('GET', `/api/projects/${encodeURIComponent(projectId)}/snapshots${suffix ? `?${suffix}` : ''}`, {
      schema: SnapshotListSchema,
    });
  }

  async getSnapshotDetail(projectId: string, snapshotId: string): Promise<SnapshotDetail> {
    return this.request(
      'GET',
      `/api/projects/${encodeURIComponent(projectId)}/snapshots/${encodeURIComponent(snapshotId)}`,
      { schema: SnapshotDetailSchema },
    );
  }

  async restoreProject(projectId: string, input: z.input<typeof RestoreRequestSchema>, idempotencyKey: string): Promise<RestoreResult> {
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/restore`, {
      body: RestoreRequestSchema.parse(input),
      headers: { 'Idempotency-Key': idempotencyKey },
    });
  }

  async projectHistory(projectId: string, query: { limit?: number; offset?: number } = {}): Promise<ProjectHistoryResponse> {
    const params = new URLSearchParams();
    if (query.limit) params.set('limit', String(query.limit));
    if (query.offset) params.set('offset', String(query.offset));
    const suffix = params.toString();
    const result = await this.request('GET', `/api/projects/${encodeURIComponent(projectId)}/history${suffix ? `?${suffix}` : ''}`, {
      schema: ProjectHistoryResponseSchema,
    });
    return result as unknown as ProjectHistoryResponse;
  }

  async listOperations(projectId: string, query: { limit?: number; offset?: number } = {}): Promise<{ operations: ApplyOperation[]; total: number; nextOffset: number | null }> {
    const params = new URLSearchParams();
    if (query.limit) params.set('limit', String(query.limit));
    if (query.offset) params.set('offset', String(query.offset));
    const suffix = params.toString();
    return this.request('GET', `/api/projects/${encodeURIComponent(projectId)}/operations${suffix ? `?${suffix}` : ''}`, {
      schema: OperationListSchema,
    });
  }

  async getDrift(projectId: string): Promise<DriftReport> {
    return this.request('GET', `/api/projects/${encodeURIComponent(projectId)}/drift`, { schema: DriftReportSchema });
  }

  async resolveDrift(projectId: string, input: z.input<typeof DriftResolveRequestSchema>, idempotencyKey: string): Promise<DriftResolutionResult> {
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/drift/resolve`, {
      body: DriftResolveRequestSchema.parse(input),
      schema: DriftResolutionResultSchema,
      headers: { 'Idempotency-Key': idempotencyKey },
    });
  }

  async listSecrets(query: { scope?: string; projectId?: string } = {}): Promise<{ vault: { status: 'available' | 'unavailable'; reason?: string }; credentials: CredentialSummary[] }> {
    const params = new URLSearchParams();
    if (query.scope) params.set('scope', query.scope);
    if (query.projectId) params.set('projectId', query.projectId);
    const suffix = params.toString();
    return this.request('GET', `/api/secrets${suffix ? `?${suffix}` : ''}`, { schema: SecretListSchema });
  }

  async setSecret(input: z.input<typeof SetCredentialSchema>): Promise<CredentialSummary> {
    return this.request('POST', '/api/secrets', { body: SetCredentialSchema.parse(input) });
  }

  async deleteSecret(name: string, scope: 'global' | 'project', projectId?: string): Promise<{ name: string; scope: string; projectId: string | null; usage: { items: Array<{ id: string; displayName: string; category: string }>; projects: string[] } }> {
    const params = new URLSearchParams({ scope });
    if (projectId) params.set('projectId', projectId);
    return this.request('DELETE', `/api/secrets/${encodeURIComponent(name)}?${params.toString()}`);
  }

  async secretUsage(name: string): Promise<{ items: Array<{ id: string; displayName: string; category: string }>; projects: string[] }> {
    return this.request('GET', `/api/secrets/usage/${encodeURIComponent(name)}`);
  }
}

export const api = new ApiClient();
export { CredentialScopeSchema };
export type {
  ApplyOperation,
  ApplyResult,
  ApplySnapshot,
  ApplyStatus,
  BootstrapResponse,
  CredentialSummary,
  DriftReport,
  DriftResolutionResult,
  GitHubCommitResult,
  GitHubPreview,
  ItemDetail,
  ItemListResponse,
  ItemSummary,
  ProfileApplyPreview,
  ProfileSummary,
  ProjectHistoryResponse,
  ProjectRefState,
  ProjectState,
  RestoreResult,
  SkillFile,
  SnapshotDetail,
};
