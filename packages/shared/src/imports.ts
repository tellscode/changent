import { z } from 'zod';

export const GitHubPreviewRequestSchema = z.object({
  repository: z.string().min(3).max(200),
  ref: z.string().min(1).max(200).optional(),
  subpath: z.string().max(1000).optional(),
});
export type GitHubPreviewRequest = z.infer<typeof GitHubPreviewRequestSchema>;

export const GitHubCandidateSchema = z.object({
  type: z.enum(['skill', 'agent']),
  subpath: z.string(),
  suggestedSlug: z.string(),
  suggestedDisplayName: z.string(),
  metadata: z.record(z.unknown()),
  files: z.array(
    z.object({
      path: z.string(),
      size: z.number().int().nonnegative(),
      executable: z.boolean(),
      binary: z.boolean(),
    }),
  ),
});
export type GitHubCandidate = z.infer<typeof GitHubCandidateSchema>;

export const GitHubPreviewSchema = z.object({
  repository: z.object({ owner: z.string(), name: z.string(), url: z.string() }),
  ref: z.string(),
  resolvedCommit: z.string().regex(/^[0-9a-f]{40}$/),
  subpath: z.string().nullable(),
  ambiguous: z.boolean(),
  selected: GitHubCandidateSchema.nullable(),
  candidates: z.array(GitHubCandidateSchema),
  files: z.array(
    z.object({
      path: z.string(),
      size: z.number().int().nonnegative(),
      executable: z.boolean(),
      binary: z.boolean(),
    }),
  ),
});
export type GitHubPreview = z.infer<typeof GitHubPreviewSchema>;

export const GitHubCommitRequestSchema = z
  .object({
    repository: z.string().min(3).max(200),
    ref: z.string().min(1).max(200).optional(),
    resolvedCommit: z.string().regex(/^[0-9a-f]{40}$/).optional(),
    subpath: z.string().max(1000).optional(),
    slug: z.string().max(100).optional(),
    displayName: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(1000).optional(),
    updateItemId: z.string().min(1).optional(),
    expectedToken: z.string().min(1).optional(),
  })
  .refine((value) => !value.updateItemId || Boolean(value.expectedToken), {
    message: 'expectedToken is required when updating an existing item',
    path: ['expectedToken'],
  });
export type GitHubCommitRequest = z.infer<typeof GitHubCommitRequestSchema>;

export const GitHubCommitResultSchema = z.object({
  itemId: z.string(),
  category: z.enum(['skill', 'agent']),
  action: z.enum(['created', 'updated']),
  slug: z.string(),
  resolvedCommit: z.string().regex(/^[0-9a-f]{40}$/),
  ref: z.string(),
  subpath: z.string(),
  provenance: z.object({
    source: z.literal('github'),
    url: z.string(),
    importedAt: z.string(),
    commitSha: z.string(),
    ref: z.string(),
    repoPath: z.string(),
  }),
});
export type GitHubCommitResult = z.infer<typeof GitHubCommitResultSchema>;
