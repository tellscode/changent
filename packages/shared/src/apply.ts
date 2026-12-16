import { z } from 'zod';

export const ApplyTriggerSchema = z.enum(['manual', 'auto', 'profile', 'restore']);
export type ApplyTrigger = z.infer<typeof ApplyTriggerSchema>;

export const ResolvedItemVersionSchema = z.object({
  category: z.string(),
  itemId: z.string(),
  versionId: z.string(),
  versionNumber: z.number().int().positive(),
  versionContentHash: z.string(),
  slug: z.string(),
});
export type ResolvedItemVersion = z.infer<typeof ResolvedItemVersionSchema>;

export const SnapshotFileSchema = z.object({
  path: z.string(),
  contentHash: z.string(),
  logicalHash: z.string(),
  templateBlobHash: z.string().optional(),
  mode: z.number().int(),
  secretBearing: z.boolean(),
  binary: z.boolean(),
});
export type SnapshotFile = z.infer<typeof SnapshotFileSchema>;

export const SnapshotDirectorySchema = z.object({
  path: z.string(),
  mode: z.number().int(),
  secretBearing: z.boolean(),
});

export const ApplySnapshotSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  currentSeq: z.number().int().nonnegative(),
  trigger: ApplyTriggerSchema,
  sourceProfileId: z.string().nullable(),
  createdAt: z.string(),
  resolvedItemVersions: z.array(ResolvedItemVersionSchema),
  files: z.array(SnapshotFileSchema),
  directories: z.array(SnapshotDirectorySchema),
  preimageIds: z.array(z.string()),
  configManagedNext: z.boolean(),
});
export type ApplySnapshot = z.infer<typeof ApplySnapshotSchema>;

export const ApplyOperationSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: z.string(),
  trigger: ApplyTriggerSchema.nullable(),
  status: z.enum(['succeeded', 'failed', 'blocked', 'cancelled']),
  idempotencyKey: z.string().nullable(),
  snapshotId: z.string().nullable(),
  revisionSeq: z.number().int().positive().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  durationMs: z.number().int().nonnegative(),
});
export type ApplyOperation = z.infer<typeof ApplyOperationSchema>;

export const ApplyResultSchema = z.object({
  snapshot: ApplySnapshotSchema,
  operation: ApplyOperationSchema,
  revisionId: z.string(),
  revisionSeq: z.number().int().positive(),
  replayed: z.boolean(),
});
export type ApplyResult = z.infer<typeof ApplyResultSchema>;

export const ApplyStatusSchema = z.object({
  projectId: z.string(),
  state: z.enum(['applied', 'pending', 'blocked', 'drifted', 'recovery_required', 'target_unavailable']),
  code: z.string().nullable(),
  message: z.string().nullable(),
  details: z.unknown().optional(),
  pendingChanges: z.boolean(),
  lastSnapshotId: z.string().nullable(),
  lastAppliedAt: z.string().nullable(),
});
export type ApplyStatus = z.infer<typeof ApplyStatusSchema>;

export const ApplyRequestSchema = z.object({
  idempotencyKey: z.string().min(1).max(128).optional(),
  takeoverConfig: z.boolean().optional(),
});
export type ApplyRequest = z.infer<typeof ApplyRequestSchema>;

export const ApplyProfileRequestSchema = z.object({
  idempotencyKey: z.string().min(1).max(128).optional(),
  confirmReplace: z.boolean().optional(),
  takeoverConfig: z.boolean().optional(),
});
export type ApplyProfileRequest = z.infer<typeof ApplyProfileRequestSchema>;

export const SnapshotLogicalFileSchema = z.object({
  path: z.string(),
  mode: z.number().int(),
  secretBearing: z.boolean(),
  binary: z.boolean(),
  logicalHash: z.string(),
  logicalTemplate: z.string().optional(),
  contentHash: z.string().optional(),
});
export type SnapshotLogicalFile = z.infer<typeof SnapshotLogicalFileSchema>;

export const SnapshotLogicalDiffSchema = z.object({
  added: z.array(SnapshotLogicalFileSchema),
  removed: z.array(SnapshotLogicalFileSchema),
  changed: z.array(
    z.object({
      path: z.string(),
      before: SnapshotLogicalFileSchema,
      after: SnapshotLogicalFileSchema,
    }),
  ),
});
export type SnapshotLogicalDiff = z.infer<typeof SnapshotLogicalDiffSchema>;

export const SnapshotDetailSchema = ApplySnapshotSchema.extend({
  logicalFiles: z.array(SnapshotLogicalFileSchema),
  logicalDiff: SnapshotLogicalDiffSchema,
});
export type SnapshotDetail = z.infer<typeof SnapshotDetailSchema>;

export const RestoreResultSchema = ApplyResultSchema.extend({
  restoredFrom: z.string(),
  currentRevisionId: z.string(),
  currentRevisionSeq: z.number().int().positive(),
  pinnedRefs: z.array(z.object({ itemId: z.string(), versionId: z.string() })),
});
export type RestoreResult = z.infer<typeof RestoreResultSchema>;

export const ProjectHistoryEntrySchema = z.object({
  id: z.string(),
  seq: z.number().int().positive(),
  timestamp: z.string(),
  kind: z.string(),
  summary: z.string(),
  snapshotId: z.string().nullable(),
  restoredFrom: z.string().nullable(),
  trigger: z.string().nullable(),
  resolvedItemVersions: z.array(ResolvedItemVersionSchema).default([]),
  managedPaths: z.array(z.string()).default([]),
  logicalDiff: SnapshotLogicalDiffSchema.optional(),
});
export type ProjectHistoryEntry = z.infer<typeof ProjectHistoryEntrySchema>;

export const ProjectHistoryResponseSchema = z.object({
  entries: z.array(ProjectHistoryEntrySchema),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
});
export type ProjectHistoryResponse = z.infer<typeof ProjectHistoryResponseSchema>;

export const RestoreRequestSchema = z.object({
  snapshotId: z.string().min(1),
  idempotencyKey: z.string().min(1).max(128).optional(),
  takeoverConfig: z.boolean().optional(),
});
export type RestoreRequest = z.infer<typeof RestoreRequestSchema>;
