import { parse as parseYaml } from 'yaml';
import { PINNED_OPENCODE_VERSION } from '@changent/shared';
import { ValidationError } from './errors.js';

/** Built-in OpenCode agent names that cannot be replaced as custom items. */
export const RESERVED_AGENT_NAMES = new Set([
  'build',
  'plan',
  'general',
  'explore',
  'compaction',
  'title',
  'summary',
]);

export interface FrontmatterResult {
  metadata: Record<string, unknown>;
  body: string;
}

/** Parse a Markdown file with required YAML frontmatter delimited by `---`. */
export function parseFrontmatter(content: string, label: string): FrontmatterResult {
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) {
    throw new ValidationError(`${label} must start with YAML frontmatter delimited by ---`, {
      field: label,
      issue: 'missing_frontmatter',
    });
  }
  const normalized = content.replace(/\r\n/g, '\n');
  const end = normalized.indexOf('\n---', 4);
  if (end < 0) {
    throw new ValidationError(`${label} frontmatter is missing a closing --- delimiter`, {
      field: label,
      issue: 'unclosed_frontmatter',
    });
  }
  const yamlText = normalized.slice(4, end);
  const body = normalized.slice(end + 4).replace(/^\n/, '');
  let metadata: unknown;
  try {
    metadata = parseYaml(yamlText);
  } catch (error) {
    throw new ValidationError(`${label} frontmatter is not valid YAML: ${(error as Error).message}`, {
      field: label,
      issue: 'malformed_yaml',
    });
  }
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new ValidationError(`${label} frontmatter must be a YAML mapping`, {
      field: label,
      issue: 'malformed_frontmatter',
    });
  }
  return { metadata: metadata as Record<string, unknown>, body };
}

export interface ValidatedAgent {
  description: string;
  mode: 'primary' | 'subagent' | 'all';
  metadata: Record<string, unknown>;
}

/**
 * Validate custom agent Markdown against the pinned OpenCode version's
 * project-local agent discovery shape (`.opencode/agents/<slug>.md`).
 */
export function validateAgentMarkdown(content: string, slug: string): ValidatedAgent {
  if (RESERVED_AGENT_NAMES.has(slug.toLowerCase())) {
    throw new ValidationError(`Agent name "${slug}" is reserved for an OpenCode built-in agent`, {
      field: 'slug',
      issue: 'reserved_agent_name',
    });
  }
  const prefix = 'content';
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new ValidationError('Agent content must not be empty', { field: prefix });
  }
  if (Buffer.byteLength(content, 'utf8') > 1024 * 1024) {
    throw new ValidationError('Agent content exceeds 1 MiB', { field: prefix, issue: 'too_large' });
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new ValidationError('Agent slug must be lower-case letters, digits, and single hyphens', {
      field: 'slug',
    });
  }
  const { metadata } = parseFrontmatter(content, prefix);
  const description = metadata.description;
  if (typeof description !== 'string' || description.trim().length === 0) {
    throw new ValidationError('Agent frontmatter requires a non-empty description', {
      field: 'content.description',
      issue: 'missing_description',
    });
  }
  if (description.length > 1024) {
    throw new ValidationError('Agent description is too long', {
      field: 'content.description',
      issue: 'description_too_long',
    });
  }
  const modeRaw = metadata.mode ?? 'all';
  if (modeRaw !== 'primary' && modeRaw !== 'subagent' && modeRaw !== 'all') {
    throw new ValidationError(
      `Agent mode must be one of: primary, subagent, all (OpenCode ${PINNED_OPENCODE_VERSION})`,
      { field: 'content.mode', issue: 'invalid_mode' },
    );
  }
  return { description, mode: modeRaw, metadata };
}
