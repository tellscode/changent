import { z } from 'zod';

export const CREDENTIAL_NAME_MAX = 128;
export const CREDENTIAL_VALUE_MAX_BYTES = 64 * 1024;

export const CredentialNameSchema = z
  .string()
  .min(1)
  .max(CREDENTIAL_NAME_MAX)
  .regex(/^[A-Za-z][A-Za-z0-9_.-]*$/, 'Credential name must start with a letter and contain letters, digits, _, . or -');

export const CredentialScopeSchema = z.enum(['global', 'project']);
export type CredentialScope = z.infer<typeof CredentialScopeSchema>;

export const SetCredentialSchema = z
  .object({
    name: CredentialNameSchema,
    value: z.string().max(CREDENTIAL_VALUE_MAX_BYTES),
    scope: CredentialScopeSchema,
    projectId: z.string().min(1).optional(),
  })
  .refine((input) => (input.scope === 'project' ? Boolean(input.projectId) : true), {
    message: 'projectId is required for project-scoped credentials',
    path: ['projectId'],
  })
  .refine((input) => (input.scope === 'global' ? input.projectId === undefined : true), {
    message: 'projectId is only allowed for project-scoped credentials',
    path: ['projectId'],
  });
export type SetCredentialInput = z.infer<typeof SetCredentialSchema>;

export const CredentialUsageSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      displayName: z.string(),
      category: z.string(),
    }),
  ),
  projects: z.array(z.string()),
});
export type CredentialUsage = z.infer<typeof CredentialUsageSchema>;

export const CredentialSummarySchema = z.object({
  name: z.string(),
  scope: CredentialScopeSchema,
  projectId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  usage: CredentialUsageSchema,
});
export type CredentialSummary = z.infer<typeof CredentialSummarySchema>;

export const CredentialListResponseSchema = z.object({
  vault: z.object({
    status: z.enum(['available', 'unavailable']),
    reason: z.string().optional(),
  }),
  credentials: z.array(CredentialSummarySchema),
});
export type CredentialListResponse = z.infer<typeof CredentialListResponseSchema>;
