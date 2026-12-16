import { z } from 'zod';

export const APP_NAME = 'Changent';
export const PINNED_OPENCODE_VERSION = '1.19.6';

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
