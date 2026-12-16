import { z } from 'zod';

export const REVISION_KINDS = [
  'item.created',
  'item.versioned',
  'item.archived',
  'item.restored',
  'profile.created',
  'profile.updated',
  'profile.archived',
  'profile.restored',
  'current.updated',
  'current.auto_apply_changed',
  'project.restored',
  'credential.set',
  'credential.deleted',
  'apply.succeeded',
  'apply.failed',
  'drift.resolved',
  'system',
] as const;
export type RevisionKind = (typeof REVISION_KINDS)[number];

export const RevisionIdSchema = z.string().min(1).max(128);
export const RevisionTimestampSchema = z.string().datetime();

export const RevisionSchema = z.object({
  id: RevisionIdSchema,
  seq: z.number().int().positive(),
  timestamp: RevisionTimestampSchema,
  kind: z.enum(REVISION_KINDS),
  projectId: z.string().optional(),
  itemId: z.string().optional(),
  profileId: z.string().optional(),
  credentialId: z.string().optional(),
  parentSeq: z.number().int().positive().nullable().optional(),
  restoredFrom: z.string().optional(),
  payload: z.record(z.unknown()),
});
export type Revision = z.infer<typeof RevisionSchema>;

export const RevisionListQuerySchema = z.object({
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0),
});
export type RevisionListQuery = z.infer<typeof RevisionListQuerySchema>;

export class RevisionRedactionError extends Error {
  constructor(readonly fieldPath: string) {
    super(`Revision payload field is not allowed to carry credential material: ${fieldPath}`);
    this.name = 'RevisionRedactionError';
  }
}

const FORBIDDEN_KEYS = new Set([
  'secretvalue',
  'credentialvalue',
  'plaintextsecret',
  'resolvedvalue',
  'resolvedsecret',
  'secretbody',
  'credentialbody',
  'password',
  'apikey',
  'rawsecret',
]);

function isForbiddenPath(path: string[]): boolean {
  const key = (path[path.length - 1] ?? '').toLowerCase();
  if (FORBIDDEN_KEYS.has(key)) return true;
  const parent = (path[path.length - 2] ?? '').toLowerCase();
  if (
    (parent.includes('secret') || parent.includes('credential')) &&
    ['value', 'values', 'plaintext', 'body', 'token'].includes(key)
  ) {
    return true;
  }
  if (path.length >= 3) {
    const grandparent = (path[path.length - 3] ?? '').toLowerCase();
    if (
      (parent === 'credential' || parent === 'secret') &&
      (grandparent === 'value' || grandparent === 'body')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Shared validator ensuring revision payloads never carry credential values.
 * It rejects credential-like field names anywhere in the payload tree.
 */
export function validateRevisionPayload(payload: unknown, path: string[] = []): void {
  if (payload === null || typeof payload !== 'object') return;
  if (Array.isArray(payload)) {
    payload.forEach((entry, index) => validateRevisionPayload(entry, [...path, String(index)]));
    return;
  }
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    const nextPath = [...path, key];
    if (isForbiddenPath(nextPath)) throw new RevisionRedactionError(nextPath.join('.'));
    validateRevisionPayload(value, nextPath);
  }
}

export const RevisionInputSchema = z.object({
  kind: z.enum(REVISION_KINDS),
  projectId: z.string().optional(),
  itemId: z.string().optional(),
  profileId: z.string().optional(),
  credentialId: z.string().optional(),
  parentSeq: z.number().int().positive().nullable().optional(),
  restoredFrom: z.string().optional(),
  payload: z.record(z.unknown()).default({}),
});
export type RevisionInput = z.infer<typeof RevisionInputSchema>;

export function assertStateToken(actualSeq: number, expectedToken: string | undefined): void {
  if (expectedToken === undefined) return;
  if (expectedToken !== `rev:${actualSeq}`) {
    throw new StateTokenMismatchError(actualSeq);
  }
}

export class StateTokenMismatchError extends Error {
  readonly code = 'stale_state';
  constructor(readonly currentSeq: number) {
    super('The resource changed since it was loaded');
    this.name = 'StateTokenMismatchError';
  }
}

export function stateTokenFor(seq: number): string {
  return `rev:${seq}`;
}
