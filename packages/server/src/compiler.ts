import { createHash } from 'node:crypto';
import {
  PINNED_OPENCODE_VERSION,
  SkillMetadataSchema,
  validateConfigKey,
  type CurrentRef,
  type ItemCategory,
  type JsonValue,
} from '@changent/shared';
import { parseFrontmatter, validateAgentMarkdown } from './agent-validation.js';
import { AppError } from './errors.js';
import type { ResolveProblem, SecretResolver } from './resolver.js';

export interface CompileSkillFile {
  path: string;
  hash: string;
  size: number;
  mode: number;
  executable: boolean;
  binary: boolean;
  data: Buffer;
}

export type CompileItemVersion =
  | {
      category: 'config';
      itemId: string;
      versionId: string;
      versionNumber: number;
      versionContentHash: string;
      slug: string;
      displayName: string;
      archived: boolean;
      configKey: string;
      value: JsonValue;
    }
  | {
      category: 'context';
      itemId: string;
      versionId: string;
      versionNumber: number;
      versionContentHash: string;
      slug: string;
      displayName: string;
      archived: boolean;
      body: string;
    }
  | {
      category: 'agent';
      itemId: string;
      versionId: string;
      versionNumber: number;
      versionContentHash: string;
      slug: string;
      displayName: string;
      archived: boolean;
      content: string;
    }
  | {
      category: 'skill';
      itemId: string;
      versionId: string;
      versionNumber: number;
      versionContentHash: string;
      slug: string;
      displayName: string;
      archived: boolean;
      skillMeta: Record<string, unknown>;
      files: CompileSkillFile[];
    };

export interface CompileRepository {
  resolveItemVersion(itemId: string, versionId?: string | null): CompileItemVersion;
  getManagedFiles(projectId: string): Array<{ path: string; contentHash: string }>;
}

export interface CompileRequest {
  projectId: string;
  refs: CurrentRef[];
  configPathManaged: boolean;
}

export interface CompiledFile {
  path: string;
  data: Buffer;
  contentHash: string;
  logicalHash: string;
  logicalTemplate?: string;
  binary: boolean;
  mode: number;
  secretBearing: boolean;
  sourceItemId?: string;
  sourceVersionId?: string;
}

export interface CompiledDirectory {
  path: string;
  mode: number;
  secretBearing: boolean;
}

export interface ResolvedItemVersionRecord {
  category: ItemCategory;
  itemId: string;
  versionId: string;
  versionNumber: number;
  versionContentHash: string;
  slug: string;
}

export interface CompiledManifest {
  projectId: string;
  files: CompiledFile[];
  directories: CompiledDirectory[];
  resolvedItemVersions: ResolvedItemVersionRecord[];
  configWillWrite: boolean;
  configManagedNext: boolean;
}

export interface CompileIssue {
  code: 'validation_failed' | 'config_conflict' | 'secret_missing' | 'vault_unavailable';
  message: string;
  itemId?: string;
  slug?: string;
  key?: string;
  name?: string;
  path?: string;
  displayName?: string;
}

export class CompilationError extends AppError {
  readonly issues: CompileIssue[];
  readonly conflicts?: Array<{ key: string; blocks: Array<{ itemId: string; slug: string; displayName: string }> }>;
  readonly missing?: string[];

  constructor(issues: CompileIssue[]) {
    const conflictsMap = new Map<string, Array<{ itemId: string; slug: string; displayName: string }>>();
    for (const issue of issues) {
      if (issue.code === 'config_conflict' && issue.key && issue.itemId && issue.slug) {
        const blocks = conflictsMap.get(issue.key) ?? [];
        if (!blocks.some((b) => b.itemId === issue.itemId)) {
          blocks.push({ itemId: issue.itemId, slug: issue.slug, displayName: issue.displayName ?? issue.slug });
        }
        conflictsMap.set(issue.key, blocks);
      }
    }
    const conflictDetails = [...conflictsMap.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([key, blocks]) => ({ key, blocks }));
    const missing = [...new Set(issues.filter((i) => i.code === 'secret_missing' && i.name).map((i) => i.name!))].sort();
    const code: CompileIssue['code'] = issues.some((i) => i.code === 'config_conflict')
      ? 'config_conflict'
      : issues.some((i) => i.code === 'vault_unavailable')
        ? 'vault_unavailable'
        : missing.length > 0
          ? 'secret_missing'
          : 'validation_failed';
    const message =
      code === 'config_conflict'
        ? 'Config blocks conflict on root key(s)'
        : code === 'vault_unavailable'
          ? 'Credential vault is unavailable'
          : code === 'secret_missing'
            ? `Missing credential${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}`
            : issues[0]?.message ?? 'Compilation failed';
    super(code, message, code === 'vault_unavailable' ? 503 : 409, {
      issues,
      ...(conflictDetails.length ? { conflicts: conflictDetails } : {}),
      ...(missing.length ? { missing } : {}),
    });
    this.issues = issues;
    this.conflicts = conflictDetails.length ? conflictDetails : undefined;
    this.missing = missing;
  }
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data).digest('hex');
}

/** Recursively sort object keys for deterministic JSON serialization. */
export function sortJsonKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map((item) => sortJsonKeys(item));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, JsonValue> = {};
    for (const key of Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      out[key] = sortJsonKeys((value as Record<string, JsonValue>)[key] as JsonValue);
    }
    return out;
  }
  return value;
}

function problemToIssue(problem: ResolveProblem, base: Partial<CompileIssue>): CompileIssue {
  if (problem.kind === 'missing') {
    return { code: 'secret_missing', name: problem.name, message: problem.message, ...base };
  }
  if (problem.kind === 'vault_unavailable') {
    return { code: 'vault_unavailable', message: problem.message, ...base };
  }
  return { code: 'validation_failed', message: problem.message, ...base };
}


export class Compiler {
  /** Compile a project Current snapshot into a fully resolved desired manifest. Pure: no writes. */
  compile(request: CompileRequest, repo: CompileRepository, resolver: SecretResolver): CompiledManifest {
    const issues: CompileIssue[] = [];
    const resolved: CompileItemVersion[] = [];
    const seenRefs = new Set<string>();
    for (const ref of request.refs) {
      if (seenRefs.has(ref.itemId)) {
        issues.push({ code: 'validation_failed', message: 'Duplicate item reference in Current', itemId: ref.itemId });
        continue;
      }
      seenRefs.add(ref.itemId);
      let version: CompileItemVersion;
      try {
        version = repo.resolveItemVersion(ref.itemId, ref.versionId ?? null);
      } catch (error) {
        issues.push({
          code: 'validation_failed',
          message: error instanceof Error ? error.message : 'Unable to resolve item version',
          itemId: ref.itemId,
        });
        continue;
      }
      if (version.archived) {
        issues.push({
          code: 'validation_failed',
          message: `Archived item cannot be compiled: ${version.slug}`,
          itemId: version.itemId,
          slug: version.slug,
        });
        continue;
      }
      resolved.push(version);
      this.validateItem(version, issues);
    }

    const configBlocks = resolved.filter((v): v is Extract<CompileItemVersion, { category: 'config' }> => v.category === 'config' && !issues.some((i) => i.itemId === v.itemId));
    const contexts = resolved.filter((v): v is Extract<CompileItemVersion, { category: 'context' }> => v.category === 'context' && !issues.some((i) => i.itemId === v.itemId));
    const agents = resolved.filter((v): v is Extract<CompileItemVersion, { category: 'agent' }> => v.category === 'agent' && !issues.some((i) => i.itemId === v.itemId));
    const skills = resolved.filter((v): v is Extract<CompileItemVersion, { category: 'skill' }> => v.category === 'skill' && !issues.some((i) => i.itemId === v.itemId));

    // Config block root-key conflicts (case-sensitive, no deep merge/last-wins).
    const blocksByKey = new Map<string, typeof configBlocks>();
    for (const block of configBlocks) {
      const list = blocksByKey.get(block.configKey) ?? [];
      list.push(block);
      blocksByKey.set(block.configKey, list);
    }
    for (const [key, blocks] of blocksByKey) {
      if (blocks.length > 1) {
        for (const block of blocks) {
          issues.push({
            code: 'config_conflict',
            key,
            itemId: block.itemId,
            slug: block.slug,
            displayName: block.displayName,
            message: `Conflicting config key "${key}" from ${blocks.length} blocks: ${blocks.map((b) => b.slug).join(', ')}`,
          });
        }
      }
    }
    const files: CompiledFile[] = [];
    // Context documents and generated instructions.
    const activeContexts = contexts
      .filter((c) => !issues.some((i) => i.itemId === c.itemId))
      .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
    const instructions = activeContexts.map((c) => `.opencode/context/${c.slug}.md`);

    const logicalConfig: Record<string, JsonValue> = {};
    const resolvedConfig: Record<string, JsonValue> = {};
    let configSecretBearing = false;
    for (const [key, blocks] of blocksByKey) {
      if (blocks.length !== 1) continue;
      const block = blocks[0]!;
      logicalConfig[key] = sortJsonKeys(block.value);
      const jsonResult = resolver.resolveJson(block.value, request.projectId);
      if (jsonResult.problems.length > 0) {
        for (const problem of jsonResult.problems) {
          issues.push(problemToIssue(problem, { itemId: block.itemId, slug: block.slug, ...(problem.path ? { path: `opencode.json#${key}${problem.path}` } : {}) }));
        }
      } else {
        resolvedConfig[key] = sortJsonKeys(jsonResult.value);
        if (jsonResult.secretBearing) configSecretBearing = true;
      }
    }
    if (instructions.length > 0) {
      logicalConfig.instructions = instructions;
      resolvedConfig.instructions = instructions;
    }
    const configWillWrite =
      configBlocks.length > 0 || contexts.length > 0 || request.configPathManaged;
    if (configWillWrite) {
      const sortedLogical = sortJsonKeys(logicalConfig);
      const sortedResolved = sortJsonKeys(resolvedConfig);
      const logicalText = `${JSON.stringify(sortedLogical, null, 2)}\n`;
      const resolvedText = `${JSON.stringify(sortedResolved, null, 2)}\n`;
      const data = Buffer.from(resolvedText, 'utf8');
      files.push({
        path: 'opencode.json',
        data,
        contentHash: sha256Hex(data),
        logicalHash: sha256Hex(logicalText),
        logicalTemplate: logicalText,
        binary: false,
        mode: configSecretBearing ? 0o600 : 0o644,
        secretBearing: configSecretBearing,
        ...(configBlocks.length > 0 ? { sourceItemId: configBlocks[0]!.itemId } : {}),
      });
    }

    for (const context of activeContexts) {
      const resolution = resolver.resolveText(context.body, request.projectId);
      if (resolution.problems.length > 0) {
        for (const problem of resolution.problems) {
          issues.push(
            problemToIssue(problem, {
              itemId: context.itemId,
              slug: context.slug,
              ...(problem.path ? { path: `context/${context.slug}.md` } : {}),
            }),
          );
        }
        continue;
      }
      const text = resolution.text ?? '';
      const data = Buffer.from(text, 'utf8');
      const logicalText = context.body;
      files.push({
        path: `context/${context.slug}.md`,
        data,
        contentHash: sha256Hex(data),
        logicalHash: sha256Hex(logicalText),
        logicalTemplate: logicalText,
        binary: false,
        mode: resolution.secretBearing ? 0o600 : 0o644,
        secretBearing: resolution.secretBearing,
        sourceItemId: context.itemId,
        sourceVersionId: context.versionId,
      });
    }

    for (const agent of agents) {
      if (issues.some((i) => i.itemId === agent.itemId)) continue;
      const resolution = resolver.resolveText(agent.content, request.projectId);
      if (resolution.problems.length > 0) {
        for (const problem of resolution.problems) {
          issues.push(
            problemToIssue(problem, {
              itemId: agent.itemId,
              slug: agent.slug,
              ...(problem.path ? { path: `agents/${agent.slug}.md` } : {}),
            }),
          );
        }
        continue;
      }
      const text = resolution.text ?? '';
      const data = Buffer.from(text, 'utf8');
      files.push({
        path: `agents/${agent.slug}.md`,
        data,
        contentHash: sha256Hex(data),
        logicalHash: sha256Hex(agent.content),
        logicalTemplate: agent.content,
        binary: false,
        mode: resolution.secretBearing ? 0o600 : 0o644,
        secretBearing: resolution.secretBearing,
        sourceItemId: agent.itemId,
        sourceVersionId: agent.versionId,
      });
    }

    for (const skill of skills) {
      if (issues.some((i) => i.itemId === skill.itemId)) continue;
      const seenPaths = new Set<string>();
      for (const file of [...skill.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
        if (seenPaths.has(file.path)) {
          issues.push({ code: 'validation_failed', message: 'Skill bundle contains duplicate file paths', itemId: skill.itemId, slug: skill.slug, path: file.path });
          continue;
        }
        seenPaths.add(file.path);
        const targetPath = `skills/${skill.slug}/${file.path}`;
        let data: Buffer;
        let logicalTemplate: string | undefined;
        let secretBearing = false;
        const binary = file.binary;
        if (binary) {
          data = file.data;
        } else {
          const resolution = resolver.resolveText(file.data.toString('utf8'), request.projectId);
          if (resolution.problems.length > 0) {
            for (const problem of resolution.problems) {
              issues.push(problemToIssue(problem, { itemId: skill.itemId, slug: skill.slug, path: targetPath }));
            }
            continue;
          }
          data = Buffer.from(resolution.text ?? '', 'utf8');
          logicalTemplate = file.data.toString('utf8');
          secretBearing = resolution.secretBearing;
        }
        const baseExecutable = file.executable;
        const mode = secretBearing ? 0o600 : baseExecutable ? 0o755 : 0o644;
        files.push({
          path: targetPath,
          data,
          contentHash: sha256Hex(data),
          logicalHash: sha256Hex(binary ? data : (logicalTemplate ?? '')),
          ...(logicalTemplate !== undefined ? { logicalTemplate } : {}),
          binary,
          mode,
          secretBearing,
          sourceItemId: skill.itemId,
          sourceVersionId: skill.versionId,
        });
      }
    }

    if (issues.length > 0) {
      throw new CompilationError(issues);
    }

    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const dirMap = new Map<string, boolean>();
    for (const file of files) {
      const parts = file.path.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        const dir = parts.slice(0, i).join('/');
        const current = dirMap.get(dir) ?? false;
        dirMap.set(dir, current || file.secretBearing);
      }
    }
    const directories: CompiledDirectory[] = [...dirMap.entries()]
      .map(([path, secretBearing]) => ({
        path,
        mode: secretBearing ? 0o700 : 0o755,
        secretBearing,
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const resolvedItemVersions: ResolvedItemVersionRecord[] = resolved
      .map((v) => ({
        category: v.category,
        itemId: v.itemId,
        versionId: v.versionId,
        versionNumber: v.versionNumber,
        versionContentHash: v.versionContentHash,
        slug: v.slug,
      }))
      .sort((a, b) =>
        a.category === b.category
          ? a.slug < b.slug
            ? -1
            : a.slug > b.slug
              ? 1
              : 0
          : a.category < b.category
            ? -1
            : 1,
      );

    return {
      projectId: request.projectId,
      files,
      directories,
      resolvedItemVersions,
      configWillWrite,
      configManagedNext: request.configPathManaged || configWillWrite,
    };
  }

  private validateItem(version: CompileItemVersion, issues: CompileIssue[]): void {
    if (version.category === 'config') {
      const err = validateConfigKey(version.configKey);
      if (err) {
        issues.push({ code: 'validation_failed', message: err, itemId: version.itemId, slug: version.slug, key: version.configKey });
      }
      return;
    }
    if (version.category === 'agent') {
      try {
        validateAgentMarkdown(version.content, version.slug);
      } catch (error) {
        issues.push({
          code: 'validation_failed',
          message: error instanceof Error ? error.message : 'Agent validation failed',
          itemId: version.itemId,
          slug: version.slug,
        });
      }
      return;
    }
    if (version.category === 'skill') {
      const skillMd = version.files.find((f) => f.path === 'SKILL.md');
      if (!skillMd) {
        issues.push({ code: 'validation_failed', message: 'Skill bundle is missing SKILL.md', itemId: version.itemId, slug: version.slug });
        return;
      }
      if (skillMd.binary) {
        issues.push({ code: 'validation_failed', message: 'SKILL.md must be UTF-8 text', itemId: version.itemId, slug: version.slug });
        return;
      }
      try {
        const { metadata } = parseFrontmatter(skillMd.data.toString('utf8'), 'SKILL.md');
        const parsed = SkillMetadataSchema.safeParse(metadata);
        if (!parsed.success) {
          issues.push({ code: 'validation_failed', message: 'SKILL.md frontmatter requires name and description', itemId: version.itemId, slug: version.slug });
        }
      } catch (error) {
        issues.push({
          code: 'validation_failed',
          message: error instanceof Error ? error.message : 'SKILL.md validation failed',
          itemId: version.itemId,
          slug: version.slug,
        });
      }
      for (const file of version.files) {
        const badPath = file.path.startsWith('/') || file.path.includes('\\') || file.path.split('/').some((p) => p === '..' || p === '' || p === '.');
        if (badPath) {
          issues.push({ code: 'validation_failed', message: 'Skill file path is unsafe', itemId: version.itemId, slug: version.slug, path: file.path });
        }
      }
    }
  }
}

export interface PreviewFile {
  path: string;
  mode: number;
  secretBearing: boolean;
  binary: boolean;
  logicalHash: string;
  contentHash?: string;
  logicalTemplate?: string;
  sourceItemId?: string;
  sourceVersionId?: string;
}

export interface CompilePreview {
  projectId: string;
  files: PreviewFile[];
  directories: CompiledDirectory[];
  resolvedItemVersions: ResolvedItemVersionRecord[];
  configWillWrite: boolean;
  configManagedNext: boolean;
  diff: { added: string[]; removed: string[]; changed: string[] };
  opencodeVersion: string;
}

/** Convert a compiled manifest into a logical preview with no resolved secret values or hashes. */
export function buildPreview(
  manifest: CompiledManifest,
  previousManaged: Array<{ path: string; contentHash: string }> = [],
): CompilePreview {
  const previousByPath = new Map(previousManaged.map((file) => [file.path, file.contentHash]));
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  const nextPaths = new Set(manifest.files.map((f) => f.path));
  for (const file of manifest.files) {
    const prev = previousByPath.get(file.path);
    if (prev === undefined) added.push(file.path);
    else if (prev !== file.contentHash) changed.push(file.path);
  }
  for (const prev of previousManaged) {
    if (!nextPaths.has(prev.path)) removed.push(prev.path);
  }
  const files: PreviewFile[] = manifest.files.map((file) => ({
    path: file.path,
    mode: file.mode,
    secretBearing: file.secretBearing,
    binary: file.binary,
    logicalHash: file.logicalHash,
    ...(file.secretBearing ? {} : { contentHash: file.contentHash }),
    ...(file.logicalTemplate !== undefined ? { logicalTemplate: file.logicalTemplate } : {}),
    ...(file.sourceItemId ? { sourceItemId: file.sourceItemId } : {}),
    ...(file.sourceVersionId ? { sourceVersionId: file.sourceVersionId } : {}),
  }));
  return {
    projectId: manifest.projectId,
    files,
    directories: manifest.directories,
    resolvedItemVersions: manifest.resolvedItemVersions,
    configWillWrite: manifest.configWillWrite,
    configManagedNext: manifest.configManagedNext,
    diff: {
      added: added.sort(),
      removed: removed.sort(),
      changed: changed.sort(),
    },
    opencodeVersion: PINNED_OPENCODE_VERSION,
  };
}

