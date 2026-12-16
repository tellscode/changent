export const SECRET_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
export const SECRET_NAME_MAX = 128;
export const SECRET_PREFIX = '{{secret:';

export type PlaceholderSegment =
  | { kind: 'text'; value: string }
  | { kind: 'secret'; name: string }
  | { kind: 'escaped'; name: string; raw: string };

export interface PlaceholderProblem {
  kind: 'malformed' | 'unclosed';
  message: string;
  position: number;
  name?: string;
}

export interface ParsedTemplate {
  segments: PlaceholderSegment[];
  references: string[];
  problems: PlaceholderProblem[];
}

const VALID_TOKEN_RE = /^\{\{secret:([A-Za-z][A-Za-z0-9_.-]{0,127})\}\}/;
const ESCAPED_TOKEN_RE = /^\{\{\{\{secret:([A-Za-z][A-Za-z0-9_.-]{0,127})\}\}\}\}/;
const SECRET_LIKE_RE = /^\{\{\s*secret\s*:/;

/**
 * Parse the unambiguous credential placeholder grammar. Parsing is pure and
 * single-pass; escaped literals become ordinary `escaped` segments that are
 * never rescanned.
 */
export function parseTemplate(template: string): ParsedTemplate {
  const segments: PlaceholderSegment[] = [];
  const references: string[] = [];
  const problems: PlaceholderProblem[] = [];
  let buffer = '';
  const flushText = () => {
    if (buffer.length > 0) {
      segments.push({ kind: 'text', value: buffer });
      buffer = '';
    }
  };
  let i = 0;
  while (i < template.length) {
    const idx = template.indexOf('{{', i);
    if (idx < 0) {
      buffer += template.slice(i);
      break;
    }
    buffer += template.slice(i, idx);
    const rest = template.slice(idx);
    // Escaped literal: {{{{secret:name}}}}
    if (rest.startsWith('{{{{secret:')) {
      const match = ESCAPED_TOKEN_RE.exec(rest);
      if (match) {
        flushText();
        const name = match[1]!;
        segments.push({ kind: 'escaped', name, raw: match[0] });
        i = idx + match[0].length;
        continue;
      }
      flushText();
      const end = rest.indexOf('}}}}');
      problems.push({
        kind: end >= 0 ? 'malformed' : 'unclosed',
        message: end >= 0 ? 'Malformed escaped credential placeholder' : 'Unclosed escaped credential placeholder',
        position: idx,
      });
      i = end >= 0 ? idx + end + 4 : template.length;
      continue;
    }
    if (SECRET_LIKE_RE.test(rest)) {
      flushText();
      const match = VALID_TOKEN_RE.exec(rest);
      if (match) {
        const name = match[1]!;
        if (!references.includes(name)) references.push(name);
        segments.push({ kind: 'secret', name });
        i = idx + match[0].length;
        continue;
      }
      const end = rest.indexOf('}}');
      if (end >= 0) {
        const candidate = rest.slice(2, end);
        const namePart = candidate.replace(/^\s*secret\s*:\s*/, '');
        problems.push({
          kind: 'malformed',
          message: 'Malformed credential placeholder',
          position: idx,
          ...(SECRET_NAME_RE.test(namePart) ? { name: namePart } : {}),
        });
        i = idx + end + 2;
      } else {
        const candidate = rest.replace(/^\{\{\s*secret\s*:/, '').trim();
        problems.push({
          kind: 'unclosed',
          message: 'Unclosed credential placeholder',
          position: idx,
          ...(SECRET_NAME_RE.test(candidate) ? { name: candidate } : {}),
        });
        i = template.length;
      }
      continue;
    }
    // Ordinary braces that do not start a credential placeholder.
    buffer += '{{';
    i = idx + 2;
  }
  flushText();
  return { segments, references, problems };
}

/** Substitute segments using a lookup. Missing names are returned separately. */
export function renderParsedTemplate(
  parsed: ParsedTemplate,
  lookup: (name: string) => string | null,
): { text: string; missing: string[]; secretBearing: boolean } {
  let text = '';
  let secretBearing = false;
  const missing: string[] = [];
  for (const segment of parsed.segments) {
    if (segment.kind === 'text') text += segment.value;
    else if (segment.kind === 'escaped') text += `{{secret:${segment.name}}}`;
    else {
      const value = lookup(segment.name);
      if (value === null) {
        if (!missing.includes(segment.name)) missing.push(segment.name);
      } else {
        text += value;
        secretBearing = true;
      }
    }
  }
  return { text, missing, secretBearing };
}

/** Escape a literal that looks like a credential placeholder for authoring. */
export function escapeSecretLiteral(name: string): string {
  return `{{{{secret:${name}}}}}`;
}

export function findCredentialNames(template: string): string[] {
  return parseTemplate(template).references;
}
