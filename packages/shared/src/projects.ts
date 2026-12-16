import { z } from 'zod';
import { ItemCategorySchema } from './items.js';

export const CurrentRefSchema = z.object({
  itemId: z.string().min(1),
  versionId: z.string().nullable().optional(),
});
export type CurrentRef = z.infer<typeof CurrentRefSchema>;

export const ProjectRefStateSchema = z.object({
  itemId: z.string(),
  category: ItemCategorySchema,
  displayName: z.string(),
  slug: z.string(),
  pinned: z.boolean(),
  versionId: z.string().nullable(),
  latestVersionId: z.string(),
  latestVersionNumber: z.number().int().positive(),
  baselineVersionId: z.string().nullable(),
  pendingUpdate: z.boolean(),
  archived: z.boolean(),
});
export type ProjectRefState = z.infer<typeof ProjectRefStateSchema>;

export const ProjectStateSchema = z.object({
  projectId: z.string(),
  name: z.string(),
  slug: z.string(),
  current: z.object({ refs: z.array(CurrentRefSchema) }),
  refStates: z.array(ProjectRefStateSchema),
  token: z.string(),
  autoApply: z.boolean(),
  matchedProfileId: z.string().nullable(),
  matchedProfileName: z.string().nullable(),
  matchingProfileIds: z.array(z.string()),
  headless: z.boolean(),
  pinnedCount: z.number().int().nonnegative(),
  pendingUpdateCount: z.number().int().nonnegative(),
});
export type ProjectState = z.infer<typeof ProjectStateSchema>;

export const ToggleCurrentItemSchema = z.object({
  expectedToken: z.string(),
  itemId: z.string().min(1),
  enabled: z.boolean(),
});
export type ToggleCurrentItemInput = z.infer<typeof ToggleCurrentItemSchema>;

export const PinCurrentItemSchema = z.object({
  expectedToken: z.string(),
  itemId: z.string().min(1),
  versionId: z.string().nullable(),
});
export type PinCurrentItemInput = z.infer<typeof PinCurrentItemSchema>;

export const SetAutoApplySchema = z.object({
  expectedToken: z.string(),
  autoApply: z.boolean(),
});
export type SetAutoApplyInput = z.infer<typeof SetAutoApplySchema>;

export const SaveCurrentAsProfileSchema = z.object({
  expectedToken: z.string(),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1000).optional(),
});
export type SaveCurrentAsProfileInput = z.infer<typeof SaveCurrentAsProfileSchema>;

export const ProfileApplyPreviewSchema = z.object({
  projectId: z.string(),
  profileId: z.string(),
  profileName: z.string(),
  requiresConfirmation: z.boolean(),
  currentIsHeadless: z.boolean(),
  currentEnabled: z.record(z.array(z.string())),
  desiredEnabled: z.record(z.array(z.string())),
});
export type ProfileApplyPreview = z.infer<typeof ProfileApplyPreviewSchema>;
