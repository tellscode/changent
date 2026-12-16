import { z } from 'zod';

export const ProfileEnabledSchema = z.object({
  config: z.array(z.string()).default([]),
  context: z.array(z.string()).default([]),
  skill: z.array(z.string()).default([]),
  agent: z.array(z.string()).default([]),
});
export type ProfileEnabled = z.infer<typeof ProfileEnabledSchema>;

export const ProfileNameSchema = z.string().trim().min(1).max(120);

export const CreateProfileSchema = z.object({
  name: ProfileNameSchema,
  description: z.string().max(1000).optional(),
  enabled: ProfileEnabledSchema.optional(),
});
export type CreateProfileInput = z.infer<typeof CreateProfileSchema>;

export const UpdateProfileSchema = z.object({
  expectedToken: z.string(),
  name: ProfileNameSchema.optional(),
  description: z.string().max(1000).nullable().optional(),
});
export type UpdateProfileInput = z.infer<typeof UpdateProfileSchema>;

export const ToggleProfileItemSchema = z.object({
  expectedToken: z.string(),
  itemId: z.string().min(1),
  enabled: z.boolean(),
});
export type ToggleProfileItemInput = z.infer<typeof ToggleProfileItemSchema>;

export const CloneProfileSchema = z.object({
  expectedToken: z.string(),
  name: ProfileNameSchema,
});
export type CloneProfileInput = z.infer<typeof CloneProfileSchema>;

export const ProfileSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  enabled: ProfileEnabledSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable(),
  token: z.string(),
  revisionCount: z.number().int().nonnegative(),
});
export type ProfileSummary = z.infer<typeof ProfileSummarySchema>;

export const RestoreProfileRequestSchema = z.object({
  expectedToken: z.string(),
  revisionId: z.string().min(1),
});
export type RestoreProfileRequest = z.infer<typeof RestoreProfileRequestSchema>;

export const RestoreItemRequestSchema = z.object({
  expectedToken: z.string(),
  versionId: z.string().min(1),
});
export type RestoreItemRequest = z.infer<typeof RestoreItemRequestSchema>;
