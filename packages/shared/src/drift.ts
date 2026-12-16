import { z } from 'zod';

export const DriftKindSchema = z.enum([
  'missing',
  'modified',
  'mode_changed',
  'added',
  'symlink',
  'type_changed',
]);
export type DriftKind = z.infer<typeof DriftKindSchema>;

export const DriftEntrySchema = z.object({
  path: z.string(),
  kind: DriftKindSchema,
  managedKind: z.enum(['file', 'dir', 'none']),
  expectedMode: z.number().int().optional(),
  actualMode: z.number().int().optional(),
  hasPreimage: z.boolean(),
  note: z.string().optional(),
});
export type DriftEntry = z.infer<typeof DriftEntrySchema>;

export const DriftReportSchema = z.object({
  projectId: z.string(),
  available: z.boolean(),
  drifted: z.boolean(),
  reason: z.string().optional(),
  paths: z.array(z.string()),
  entries: z.array(DriftEntrySchema),
});
export type DriftReport = z.infer<typeof DriftReportSchema>;

export const DriftActionSchema = z.enum(['overwrite', 'restore_last_applied', 'cancel', 'edit']);
export type DriftAction = z.infer<typeof DriftActionSchema>;

export const DriftResolveRequestSchema = z.object({
  action: DriftActionSchema,
  paths: z.array(z.string()).default([]),
  idempotencyKey: z.string().min(1).max(128).optional(),
});
export type DriftResolveRequest = z.infer<typeof DriftResolveRequestSchema>;

export const DriftResolutionResultSchema = z.object({
  projectId: z.string(),
  action: DriftActionSchema,
  paths: z.array(z.string()),
  preimages: z.array(
    z.object({
      id: z.string(),
      path: z.string(),
      kind: z.literal('drift'),
    }),
  ),
  operationId: z.string(),
  snapshotId: z.string().nullable(),
  revisionId: z.string().nullable(),
  revisionSeq: z.number().int().positive().nullable(),
  drift: DriftReportSchema,
});
export type DriftResolutionResult = z.infer<typeof DriftResolutionResultSchema>;
