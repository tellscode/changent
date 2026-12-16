import { isUtf8 } from 'node:buffer';
import { parseTemplate, renderParsedTemplate, type JsonValue } from '@changent/shared';
import { AppError } from './errors.js';

export interface SecretLookup {
  resolveValue(name: string, projectId?: string | null): string | null;
}

export interface ResolveProblem {
  kind: 'malformed' | 'unclosed' | 'missing' | 'vault_unavailable';
  message: string;
  name?: string;
  position?: number;
  path?: string;
}

export interface TextResolution {
  text: string | null;
  secretBearing: boolean;
  references: string[];
  problems: ResolveProblem[];
}

export interface JsonResolution {
  value: JsonValue;
  secretBearing: boolean;
  references: string[];
  problems: ResolveProblem[];
}

export interface BinaryResolution {
  bytes: Buffer;
  secretBearing: boolean;
  references: string[];
  problems: ResolveProblem[];
}

function errorForProblems(problems: ResolveProblem[]): AppError {
  if (problems.some((p) => p.kind === 'vault_unavailable')) {
    return new AppError('vault_unavailable', 'Credential vault is unavailable', 503, { problems });
  }
  const missing = [...new Set(problems.filter((p) => p.kind === 'missing' && p.name).map((p) => p.name!))].sort();
  if (missing.length > 0) {
    return new AppError('secret_missing', `Missing credential${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}`, 409, {
      missing,
      problems,
    });
  }
  return new AppError('validation_failed', 'Malformed or unclosed credential placeholder', 400, {
    problems,
  });
}

/**
 * Server-side placeholder resolver. Resolution is single-pass, non-recursive,
 * and diagnostics never include credential values.
 */
export class SecretResolver {
  constructor(private readonly lookup: SecretLookup) {}

  resolveText(template: string, projectId?: string | null): TextResolution {
    const parsed = parseTemplate(template);
    const problems: ResolveProblem[] = parsed.problems.map((problem) => ({
      kind: problem.kind,
      message: problem.message,
      ...(problem.name ? { name: problem.name } : {}),
      position: problem.position,
    }));
    const values = new Map<string, string | null>();
    let vaultUnavailable = false;
    for (const name of parsed.references) {
      if (values.has(name)) continue;
      try {
        values.set(name, this.lookup.resolveValue(name, projectId));
      } catch (error) {
        if (error instanceof AppError && (error as AppError).code === 'vault_unavailable') {
          vaultUnavailable = true;
          values.set(name, null);
        } else {
          throw error;
        }
      }
    }
    if (vaultUnavailable) {
      problems.push({ kind: 'vault_unavailable', message: 'Credential vault is unavailable' });
    }
    const missing: string[] = [];
    if (!vaultUnavailable) {
      for (const name of parsed.references) {
        if (!values.has(name) || values.get(name) === null) {
          if (!missing.includes(name)) missing.push(name);
        }
      }
      for (const name of missing) {
        problems.push({ kind: 'missing', name, message: `Missing credential: ${name}` });
      }
    }
    if (problems.length > 0) {
      return {
        text: null,
        secretBearing: parsed.references.length > 0,
        references: parsed.references,
        problems,
      };
    }
    const rendered = renderParsedTemplate(parsed, (name) => values.get(name) ?? null);
    return {
      text: rendered.text,
      secretBearing: rendered.secretBearing,
      references: parsed.references,
      problems: [],
    };
  }

  resolveTextStrict(template: string, projectId?: string | null): { text: string; secretBearing: boolean; references: string[] } {
    const result = this.resolveText(template, projectId);
    if (result.problems.length > 0 || result.text === null) throw errorForProblems(result.problems);
    return { text: result.text, secretBearing: result.secretBearing, references: result.references };
  }

  resolveJson(value: JsonValue, projectId?: string | null): JsonResolution {
    const problems: ResolveProblem[] = [];
    const references = new Set<string>();
    let secretBearing = false;
    const walk = (node: JsonValue, path: string): JsonValue => {
      if (typeof node === 'string') {
        const resolved = this.resolveText(node, projectId);
        for (const ref of resolved.references) references.add(ref);
        if (resolved.secretBearing) secretBearing = true;
        for (const problem of resolved.problems) {
          problems.push({ ...problem, path });
        }
        return resolved.text ?? node;
      }
      if (Array.isArray(node)) {
        return node.map((child, index) => walk(child, `${path}[${index}]`));
      }
      if (node !== null && typeof node === 'object') {
        const out: Record<string, JsonValue> = {};
        for (const [key, childNode] of Object.entries(node)) {
          const keyResolved = this.resolveText(key, projectId);
          for (const ref of keyResolved.references) references.add(ref);
          if (keyResolved.secretBearing) secretBearing = true;
          for (const problem of keyResolved.problems) problems.push({ ...problem, path: `${path}.<key>` });
          const resolvedKey = keyResolved.text ?? key;
          if (Object.prototype.hasOwnProperty.call(out, resolvedKey)) {
            problems.push({ kind: 'malformed', message: 'Credential substitution produced a duplicate JSON object key', path });
          }
          out[resolvedKey] = walk(childNode, path ? `${path}.${key}` : key);
        }
        return out;
      }
      return node;
    };
    const resolvedValue = walk(value, '');
    if (problems.length > 0) {
      return { value, secretBearing, references: [...references].sort(), problems };
    }
    return { value: resolvedValue, secretBearing, references: [...references].sort(), problems: [] };
  }

  resolveJsonStrict(value: JsonValue, projectId?: string | null): { value: JsonValue; secretBearing: boolean; references: string[] } {
    const result = this.resolveJson(value, projectId);
    if (result.problems.length > 0) throw errorForProblems(result.problems);
    return { value: result.value, secretBearing: result.secretBearing, references: result.references };
  }

  resolveBuffer(input: { bytes: Buffer; binary: boolean }, projectId?: string | null): BinaryResolution {
    if (input.binary) {
      return { bytes: input.bytes, secretBearing: false, references: [], problems: [] };
    }
    if (!isUtf8(input.bytes)) {
      return {
        bytes: input.bytes,
        secretBearing: false,
        references: [],
        problems: [{ kind: 'malformed', message: 'Text file is not valid UTF-8' }],
      };
    }
    const result = this.resolveText(input.bytes.toString('utf8'), projectId);
    return {
      bytes: result.text === null ? input.bytes : Buffer.from(result.text, 'utf8'),
      secretBearing: result.secretBearing,
      references: result.references,
      problems: result.problems,
    };
  }

  resolveBufferStrict(input: { bytes: Buffer; binary: boolean }, projectId?: string | null): { bytes: Buffer; secretBearing: boolean } {
    const result = this.resolveBuffer(input, projectId);
    if (result.problems.length > 0) throw errorForProblems(result.problems);
    return { bytes: result.bytes, secretBearing: result.secretBearing };
  }
}

export function collectResolutionErrors(problems: Array<ResolveProblem & { source?: string }>): AppError {
  return errorForProblems(problems);
}
