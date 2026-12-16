import { z } from 'zod';

export * from './revisions.js';

export const APP_NAME = 'Changent';
export const PINNED_OPENCODE_VERSION = '1.19.6';
export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const HealthResponseSchema = z.object({
  status: z.literal('ok'),
  name: z.literal('Changent'),
  version: z.string(),
  opencodeVersion: z.string(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export function createHealthResponse(version: string): HealthResponse {
  return HealthResponseSchema.parse({
    status: 'ok',
    name: 'Changent',
    version,
    opencodeVersion: PINNED_OPENCODE_VERSION,
  });
}

export const RuntimeProjectSchema = z.object({
  id: z.string().regex(UUID_RE),
  name: z.string().min(1),
  slug: z.string().regex(SLUG_RE),
  containerTargetPath: z.string(),
});
export type RuntimeProject = z.infer<typeof RuntimeProjectSchema>;

export const RuntimeManifestSchema = z.object({
  schemaVersion: z.literal(1),
  projects: z.array(RuntimeProjectSchema),
});
export type RuntimeManifest = z.infer<typeof RuntimeManifestSchema>;

export const BootstrapResponseSchema = z.object({
  csrfToken: z.string(),
  version: z.string(),
  opencodeVersion: z.string(),
  projects: z.array(RuntimeProjectSchema),
  vault: z.object({ status: z.enum(['available', 'unavailable']) }),
});
export type BootstrapResponse = z.infer<typeof BootstrapResponseSchema>;

export const ErrorResponseSchema = z.object({
  code: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
  requestId: z.string(),
});
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

export function makeErrorResponse(
  code: string,
  message: string,
  requestId: string,
  details?: unknown,
): ErrorResponse {
  return { code, message, requestId, ...(details === undefined ? {} : { details }) };
}

export const ERROR_CODES = [
  'validation_failed',
  'not_found',
  'forbidden',
  'csrf_invalid',
  'host_rejected',
  'origin_rejected',
  'stale_state',
  'config_conflict',
  'secret_missing',
  'vault_unavailable',
  'drift_detected',
  'unmanaged_collision',
  'target_unavailable',
  'recovery_required',
  'import_failed',
  'single_instance',
  'internal_error',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
