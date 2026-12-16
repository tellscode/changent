import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  GitHubCommitRequestSchema,
  GitHubCommitResultSchema,
  GitHubPreviewRequestSchema,
  GitHubPreviewSchema,
  SLUG_RE,
  SkillMetadataSchema,
  type GitHubCandidate,
  type GitHubCommitResult,
  type GitHubPreview,
  type Provenance,
} from '@changent/shared';
import { parseFrontmatter, validateAgentMarkdown } from './agent-validation.js';
import { AppError } from './errors.js';
import type { LibraryService } from './library.js';
import type { SkillService } from './skill-service.js';
import type { BlobStore } from './storage/blobs.js';
import type { IngestedSkill, SkillIngestor } from './skill-ingest.js';

export const GITHUB_API_HOST = 'api.github.com';
export const GITHUB_ALLOWED_HOSTS = new Set([
  'api.github.com',
  'codeload.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'raw.githubusercontent.com',
]);
export const GITHUB_MAX_REDIRECTS = 4;
export const GITHUB_MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
export const GITHUB_TIMEOUT_MS = 10_000;

export interface GitHubResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: Buffer;
}

export interface GitHubTransport {
  fetch(url: string, options: { headers?: Record<string, string> }): Promise<GitHubResponse>;
}

export class NodeGitHubTransport implements GitHubTransport {
  constructor(private readonly options: { timeoutMs?: number; maxBytes?: number } = {}) {}

  async fetch(url: string, options: { headers?: Record<string, string> } = {}): Promise<GitHubResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs ?? GITHUB_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: options.headers,
        redirect: 'manual',
        signal: controller.signal,
      });
      const maxBytes = this.options.maxBytes ?? GITHUB_MAX_DOWNLOAD_BYTES;
      const chunks: Buffer[] = [];
      let total = 0;
      const reader = response.body?.getReader();
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error('GitHub response exceeded download limit');
          }
          chunks.push(Buffer.from(value));
        }
      }
      const headers: Record<string, string | undefined> = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      return { status: response.status, headers, body: Buffer.concat(chunks) };
    } finally {
      clearTimeout(timeout);
    }
  }
}

function importError(message: string, details?: unknown, statusCode = 400): AppError {
  return new AppError('import_failed', message, statusCode, details);
}

export function assertAllowedGitHubUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw importError('Invalid GitHub URL');
  }
  if (parsed.protocol !== 'https:') throw importError('GitHub requests must use HTTPS');
  if (parsed.username || parsed.password) throw importError('GitHub URL must not contain credentials');
  if (parsed.port && parsed.port !== '443') throw importError('GitHub URL must use the default HTTPS port');
  const host = parsed.hostname.toLowerCase();
  if (!GITHUB_ALLOWED_HOSTS.has(host)) {
    throw importError('Destination host is not an allowed GitHub host');
  }
  return parsed;
}

export function parseRepositoryInput(input: string): { owner: string; name: string } {
  const trimmed = input.trim();
  if (!trimmed) throw importError('Repository is required');
  let owner: string;
  let name: string;
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw importError('Invalid GitHub repository URL');
    }
    if (parsed.protocol !== 'https:') throw importError('GitHub URL must use HTTPS');
    if (parsed.hostname.toLowerCase() !== 'github.com' || parsed.port || parsed.username || parsed.password) {
      throw importError('Only public github.com repository URLs are supported');
    }
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length !== 2) {
      throw importError('GitHub URL must point to a repository root (https://github.com/owner/repo)');
    }
    owner = segments[0]!;
    name = segments[1]!.replace(/\.git$/i, '');
  } else {
    if (trimmed.includes('://') || trimmed.split('/').length !== 2) {
      throw importError('Repository must be owner/repo or https://github.com/owner/repo');
    }
    const [o, n] = trimmed.split('/');
    owner = o!;
    name = n!.replace(/\.git$/i, '');
  }
  const namePattern = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/;
  if (!namePattern.test(owner) || !namePattern.test(name) || owner === '.' || owner === '..' || name === '.' || name === '..') {
    throw importError('Invalid GitHub repository owner or name');
  }
  return { owner, name };
}

export function normalizeRepoSubpath(raw: string | undefined): string {
  if (raw === undefined || raw === '') return '';
  if (raw.includes('\\') || raw.includes('\0') || raw.startsWith('/')) {
    throw importError('Repository subpath must be a safe repository-relative path');
  }
  const parts = raw.split('/').filter((part) => part.length > 0);
  if (parts.length === 0) return '';
  if (parts.some((part) => part === '.' || part === '..')) {
    throw importError('Repository subpath must not contain traversal segments');
  }
  if (parts.length > 20) throw importError('Repository subpath is too deep');
  return parts.join('/').normalize('NFC');
}

function humanizeStem(stem: string): string {
  return stem
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, (c) => c.toUpperCase());
}

function slugify(input: string): string {
  const slug = input
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)
    .replace(/-+$/g, '');
  return slug && SLUG_RE.test(slug) ? slug : 'imported';
}

interface ArchiveFile {
  path: string;
  data: Buffer;
  mode: number;
  executable: boolean;
  binary: boolean;
}

interface EvaluatedCandidate {
  candidate: GitHubCandidate;
  files: Array<GitHubCandidate['files'][number] & { data: Buffer }>;
  metadata: Record<string, unknown>;
}

export interface GitHubImporterOptions {
  transport?: GitHubTransport;
  maxRedirects?: number;
  maxDownloadBytes?: number;
}

/**
 * Pinned public GitHub importer. All network access goes through an injectable
 * transport restricted to allowlisted GitHub HTTPS hosts after every redirect.
 */
export class GitHubImporter {
  private readonly transport: GitHubTransport;
  private readonly maxRedirects: number;
  private readonly maxDownloadBytes: number;

  constructor(
    private readonly library: LibraryService,
    private readonly skills: SkillService,
    private readonly blobs: BlobStore,
    private readonly ingestor: SkillIngestor,
    options: GitHubImporterOptions = {},
  ) {
    this.transport = options.transport ?? new NodeGitHubTransport();
    this.maxRedirects = options.maxRedirects ?? GITHUB_MAX_REDIRECTS;
    this.maxDownloadBytes = options.maxDownloadBytes ?? GITHUB_MAX_DOWNLOAD_BYTES;
  }

  private async request(url: string): Promise<GitHubResponse> {
    let current = assertAllowedGitHubUrl(url).toString();
    for (let redirects = 0; redirects <= this.maxRedirects; redirects += 1) {
      let response: GitHubResponse;
      try {
        response = await this.transport.fetch(current, {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'Changent/1.0',
          },
        });
      } catch (error) {
        if (error instanceof AppError) throw error;
        const message = error instanceof Error ? error.message : 'network error';
        if (/exceeded download limit/i.test(message)) {
          throw importError(`Downloaded GitHub content exceeds the ${this.maxDownloadBytes} byte limit`);
        }
        if (/abort|timeout/i.test(message)) {
          throw importError('GitHub request timed out; try again later');
        }
        throw importError('GitHub network access is unavailable; other features remain usable');
      }
      const status = response.status;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = response.headers.location ?? response.headers.Location;
        if (!location) throw importError('GitHub redirect was missing a Location header');
        if (redirects >= this.maxRedirects) throw importError('GitHub redirect limit exceeded');
        let next: string;
        try {
          next = new URL(location, current).toString();
        } catch {
          throw importError('GitHub redirect target is invalid');
        }
        const checked = assertAllowedGitHubUrl(next);
        current = checked.toString();
        continue;
      }
      if (status === 403 || status === 429) {
        throw importError('GitHub API rate limit exceeded or access is forbidden; try again later');
      }
      if (status === 404) {
        throw importError('GitHub resource not found or repository is private (only public repositories are supported)');
      }
      if (status === 422) throw importError('GitHub request was rejected (invalid ref or repository)');
      if (status < 200 || status >= 300) {
        throw importError(`GitHub API request failed with status ${status}`);
      }
      if (response.body.length > this.maxDownloadBytes) {
        throw importError(`Downloaded GitHub content exceeds the ${this.maxDownloadBytes} byte limit`);
      }
      return response;
    }
    throw importError('GitHub redirect limit exceeded');
  }

  private async resolveCommit(
    owner: string,
    name: string,
    requestedRef: string | undefined,
    explicitCommit?: string,
  ): Promise<{ sha: string; ref: string }> {
    if (explicitCommit) {
      if (!/^[0-9a-f]{40}$/.test(explicitCommit)) throw importError('Commit SHA must be a full 40-character hex SHA');
      return { sha: explicitCommit, ref: requestedRef ?? 'commit' };
    }
    const repoResponse = await this.request(`https://api.github.com/repos/${owner}/${name}`);
    let repoInfo: { default_branch?: unknown };
    try {
      repoInfo = JSON.parse(repoResponse.body.toString('utf8')) as { default_branch?: unknown };
    } catch {
      throw importError('GitHub returned an invalid repository response');
    }
    if (typeof repoInfo.default_branch !== 'string' || !repoInfo.default_branch) {
      throw importError('GitHub repository metadata is missing a default branch');
    }
    const ref = requestedRef ?? repoInfo.default_branch;
    if (!ref || ref.length > 200 || [...ref].some((c) => c.charCodeAt(0) <= 0x20 || c.charCodeAt(0) === 0x7f)) {
      throw importError('Invalid GitHub ref');
    }
    const commitResponse = await this.request(
      `https://api.github.com/repos/${owner}/${name}/commits/${encodeURIComponent(ref)}`,
    );
    let commitInfo: { sha?: unknown };
    try {
      commitInfo = JSON.parse(commitResponse.body.toString('utf8')) as { sha?: unknown };
    } catch {
      throw importError('GitHub returned an invalid commit response');
    }
    if (typeof commitInfo.sha !== 'string' || !/^[0-9a-f]{40}$/.test(commitInfo.sha)) {
      throw importError('GitHub did not return a full commit SHA for the requested ref');
    }
    return { sha: commitInfo.sha, ref };
  }

  private async downloadArchive(owner: string, name: string, sha: string): Promise<ArchiveFile[]> {
    const response = await this.request(`https://api.github.com/repos/${owner}/${name}/zipball/${sha}`);
    if (response.body.length > this.maxDownloadBytes) {
      throw importError(`Downloaded GitHub content exceeds the ${this.maxDownloadBytes} byte limit`);
    }
    const quarantine = this.ingestor.beginQuarantine();
    try {
      const zipPath = join(quarantine, 'github-archive.zip');
      writeFileSync(zipPath, response.body, { mode: 0o600 });
      const extracted = await this.ingestor.extractZip(zipPath, quarantine, 'github-archive.zip', false);
      if (extracted.files.length === 0) throw importError('GitHub archive contains no files');
      const firstSegments = new Set(extracted.files.map((f) => (f.path.includes('/') ? f.path.split('/')[0] : null)));
      const stripped: ArchiveFile[] = [];
      if (firstSegments.size === 1 && !firstSegments.has(null)) {
        const root = [...firstSegments][0]!;
        for (const file of extracted.files) {
          const rel = file.path.slice(root.length + 1);
          if (!rel) continue;
          stripped.push({
            path: rel,
            data: file.data,
            mode: file.mode,
            executable: file.executable,
            binary: file.binary,
          });
        }
      } else {
        for (const file of extracted.files) {
          stripped.push({
            path: file.path,
            data: file.data,
            mode: file.mode,
            executable: file.executable,
            binary: file.binary,
          });
        }
      }
      stripped.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return stripped;
    } finally {
      this.ingestor.disposeQuarantine(quarantine);
    }
  }

  private evaluateCandidates(files: ArchiveFile[]): {
    candidates: EvaluatedCandidate[];
    invalidSkills: Map<string, string>;
    invalidAgents: Map<string, string>;
  } {
    const byPath = new Map(files.map((f) => [f.path, f]));
    const skillRoots: string[] = [];
    const invalidSkills = new Map<string, string>();
    for (const file of files) {
      if (file.path === 'SKILL.md') {
        skillRoots.push('');
      } else if (file.path.endsWith('/SKILL.md')) {
        skillRoots.push(file.path.slice(0, -'/SKILL.md'.length));
      }
    }
    skillRoots.sort();
    const validSkillRoots: string[] = [];
    const candidates: EvaluatedCandidate[] = [];
    for (const root of skillRoots) {
      const skillMdPath = root ? `${root}/SKILL.md` : 'SKILL.md';
      const skillMd = byPath.get(skillMdPath);
      if (!skillMd) continue;
      if (skillMd.binary) {
        invalidSkills.set(root, 'SKILL.md must be UTF-8 text');
        continue;
      }
      try {
        const { metadata } = parseFrontmatter(skillMd.data.toString('utf8'), 'SKILL.md');
        const parsed = SkillMetadataSchema.safeParse(metadata);
        if (!parsed.success) {
          invalidSkills.set(root, 'SKILL.md frontmatter requires name and description');
          continue;
        }
        const prefix = root ? `${root}/` : '';
        const candidateFiles: EvaluatedCandidate['files'] = [];
        let totalBytes = 0;
        for (const file of files) {
          if (!file.path.startsWith(prefix)) continue;
          const rel = file.path.slice(prefix.length);
          if (!rel) continue;
          if (rel.endsWith('/')) continue;
          totalBytes += file.data.length;
          if (file.data.length > 10 * 1024 * 1024 || totalBytes > 25 * 1024 * 1024) {
            throw importError('Skill bundle exceeds size limits');
          }
          candidateFiles.push({
            path: rel,
            size: file.data.length,
            executable: file.executable,
            binary: file.binary,
            data: file.data,
          });
        }
        const nameValue = String(parsed.data.name);
        const candidate: GitHubCandidate = {
          type: 'skill',
          subpath: root,
          suggestedSlug: slugify(nameValue || (root ? root.split('/').pop()! : 'skill')),
          suggestedDisplayName: nameValue || humanizeStem(root ? root.split('/').pop()! : 'skill'),
          metadata: parsed.data as Record<string, unknown>,
          files: candidateFiles.map(({ path, size, executable, binary }) => ({ path, size, executable, binary })),
        };
        validSkillRoots.push(root);
        candidates.push({ candidate, files: candidateFiles, metadata: candidate.metadata });
      } catch (error) {
        invalidSkills.set(root, error instanceof Error ? error.message : 'Invalid SKILL.md');
      }
    }
    const invalidAgents = new Map<string, string>();
    const insideSkill = (path: string): boolean =>
      validSkillRoots.some((root) => (root === '' ? true : path === root || path.startsWith(`${root}/`)));
    for (const file of files) {
      if (!file.path.toLowerCase().endsWith('.md')) continue;
      if (file.path === 'SKILL.md' || file.path.endsWith('/SKILL.md')) continue;
      if (insideSkill(file.path)) continue;
      const filename = file.path.split('/').pop()!;
      const stem = filename.slice(0, -3);
      const slug = slugify(stem);
      try {
        if (file.data.length > 1024 * 1024) throw importError('Agent file exceeds 1 MiB');
        if (file.binary) throw importError('Agent file must be UTF-8 text');
        const validated = validateAgentMarkdown(file.data.toString('utf8'), slug);
        const { metadata } = parseFrontmatter(file.data.toString('utf8'), 'content');
        const candidate: GitHubCandidate = {
          type: 'agent',
          subpath: file.path,
          suggestedSlug: slug,
          suggestedDisplayName: humanizeStem(stem) || 'Imported Agent',
          metadata: { ...metadata, description: validated.description, mode: validated.mode },
          files: [
            {
              path: filename,
              size: file.data.length,
              executable: file.executable,
              binary: file.binary,
            },
          ],
        };
        candidates.push({
          candidate,
          files: [
            {
              path: filename,
              size: file.data.length,
              executable: file.executable,
              binary: file.binary,
              data: file.data,
            },
          ],
          metadata: candidate.metadata,
        });
      } catch (error) {
        invalidAgents.set(file.path, error instanceof Error ? error.message : 'Invalid agent markdown');
      }
    }
    candidates.sort((a, b) => (a.candidate.subpath < b.candidate.subpath ? -1 : a.candidate.subpath > b.candidate.subpath ? 1 : 0));
    return { candidates, invalidSkills, invalidAgents };
  }

  private async inspect(
    request: { repository: string; ref?: string; subpath?: string; resolvedCommit?: string },
  ): Promise<{
    owner: string;
    name: string;
    sha: string;
    ref: string;
    subpath: string | null;
    ambiguous: boolean;
    selected: EvaluatedCandidate | null;
    candidates: EvaluatedCandidate[];
  }> {
    const { owner, name } = parseRepositoryInput(request.repository);
    const { sha, ref } = await this.resolveCommit(owner, name, request.ref, request.resolvedCommit);
    const subpath = request.subpath === undefined ? null : normalizeRepoSubpath(request.subpath);
    let candidates: EvaluatedCandidate[];
    let invalidSkills: Map<string, string>;
    let invalidAgents: Map<string, string>;
    try {
      const files = await this.downloadArchive(owner, name, sha);
      const evaluated = this.evaluateCandidates(files);
      candidates = evaluated.candidates;
      invalidSkills = evaluated.invalidSkills;
      invalidAgents = evaluated.invalidAgents;
    } catch (error) {
      if (error instanceof AppError) {
        if (error.code === 'import_failed') throw error;
        throw importError(error.message, error.details);
      }
      throw importError('Failed to process GitHub archive');
    }
    if (subpath !== null) {
      const matched = candidates.find((candidate) => candidate.candidate.subpath === subpath);
      if (!matched) {
        const skillReason = invalidSkills.get(subpath);
        const agentReason = invalidAgents.get(subpath);
        if (skillReason) throw importError(`Invalid skill bundle at subpath "${subpath}": ${skillReason}`);
        if (agentReason) throw importError(`Invalid agent at subpath "${subpath}": ${agentReason}`);
        throw importError(`Subpath not found or not importable: ${subpath || '(repository root)'}`);
      }
      return { owner, name, sha, ref, subpath, ambiguous: false, selected: matched, candidates: [matched] };
    }
    if (candidates.length === 0) {
      throw importError('No importable skill bundle or agent Markdown file was found in the repository');
    }
    if (candidates.length > 1) {
      return { owner, name, sha, ref, subpath: null, ambiguous: true, selected: null, candidates };
    }
    return { owner, name, sha, ref, subpath: candidates[0]!.candidate.subpath, ambiguous: false, selected: candidates[0]!, candidates };
  }

  async preview(rawInput: unknown): Promise<GitHubPreview> {
    const input = GitHubPreviewRequestSchema.parse(rawInput);
    const inspected = await this.inspect(input);
    return GitHubPreviewSchema.parse({
      repository: {
        owner: inspected.owner,
        name: inspected.name,
        url: `https://github.com/${inspected.owner}/${inspected.name}`,
      },
      ref: inspected.ref,
      resolvedCommit: inspected.sha,
      subpath: inspected.subpath,
      ambiguous: inspected.ambiguous,
      selected: inspected.selected?.candidate ?? null,
      candidates: inspected.candidates.map((c) => c.candidate),
      files: inspected.selected?.candidate.files ?? [],
    });
  }

  async commit(rawInput: unknown): Promise<GitHubCommitResult> {
    const input = GitHubCommitRequestSchema.parse(rawInput);
    const inspected = await this.inspect({
      repository: input.repository,
      ...(input.ref ? { ref: input.ref } : {}),
      ...(input.resolvedCommit ? { resolvedCommit: input.resolvedCommit } : {}),
      ...(input.subpath !== undefined ? { subpath: input.subpath } : {}),
    });
    if (!inspected.selected) {
      const options = inspected.candidates.map((c) => ({
        type: c.candidate.type,
        subpath: c.candidate.subpath,
        suggestedSlug: c.candidate.suggestedSlug,
      }));
      throw importError('Repository contains multiple importable items; choose an explicit subpath', {
        ambiguous: true,
        candidates: options,
      });
    }
    const selected = inspected.selected;
    const candidate = selected.candidate;
    const subpath = candidate.subpath;
    const provenance: Provenance = {
      source: 'github',
      url: `https://github.com/${inspected.owner}/${inspected.name}`,
      importedAt: new Date().toISOString(),
      commitSha: inspected.sha,
      ref: inspected.ref,
      repoPath: subpath,
    };
    let result: { id: string; slug: string; category: 'skill' | 'agent' };
    let action: 'created' | 'updated';
    if (candidate.type === 'skill') {
      const ingested: IngestedSkill = {
        metadata: selected.metadata,
        files: selected.files.map((f) => ({
          path: f.path,
          hash: '',
          size: f.size,
          mode: f.executable ? 0o755 : 0o644,
          executable: f.executable,
          binary: f.binary,
          data: f.data,
        })),
        originalName: subpath || `${inspected.owner}-${inspected.name}-${inspected.sha.slice(0, 7)}`,
      };
      if (input.updateItemId) {
        const updated = this.skills.updateSkillFromIngested(
          input.updateItemId,
          input.expectedToken!,
          ingested,
          {
            ...(input.displayName ? { displayName: input.displayName } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
          },
          provenance,
        );
        result = { id: updated.id, slug: updated.slug, category: 'skill' };
        action = 'updated';
      } else {
        const slug = input.slug ?? candidate.suggestedSlug;
        const displayName = input.displayName ?? candidate.suggestedDisplayName;
        const created = this.skills.createFromIngested(
          ingested,
          {
            slug,
            displayName,
            ...(input.description !== undefined ? { description: input.description } : {}),
          },
          provenance,
        );
        result = { id: created.id, slug: created.slug, category: 'skill' };
        action = 'created';
      }
    } else {
      const file = selected.files[0]!;
      const content = file.data.toString('utf8');
      if (input.updateItemId) {
        const existing = this.library.getItem(input.updateItemId);
        if (existing.category !== 'agent') throw importError('Existing item is not an agent');
        if (existing.archivedAt) throw importError('Archived items cannot be updated');
        validateAgentMarkdown(content, existing.slug);
        const blob = this.blobs.put(content);
        const displayName = input.displayName ?? existing.displayName;
        const updated = this.library.updatePreparedItem(input.updateItemId, {
          expectedToken: input.expectedToken!,
          contentHash: blob.hash,
          metadata: {
            category: 'agent',
            displayName,
            description: input.description ?? existing.description ?? undefined,
            provenance,
          },
          ...(input.displayName ? { displayName: input.displayName } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
        });
        result = { id: updated.id, slug: updated.slug, category: 'agent' };
        action = 'updated';
      } else {
        const slug = input.slug ?? candidate.suggestedSlug;
        const displayName = input.displayName ?? candidate.suggestedDisplayName;
        const created = this.library.createItem(
          {
            category: 'agent',
            slug,
            displayName,
            ...(input.description !== undefined ? { description: input.description } : {}),
            content,
          },
          provenance,
        );
        result = { id: created.id, slug: created.slug, category: 'agent' };
        action = 'created';
      }
    }
    return GitHubCommitResultSchema.parse({
      itemId: result.id,
      category: result.category,
      action,
      slug: result.slug,
      resolvedCommit: inspected.sha,
      ref: inspected.ref,
      subpath,
      provenance,
    });
  }
}

