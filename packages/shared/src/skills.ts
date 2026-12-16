import { z } from 'zod';
import { SLUG_RE } from './constants.js';

export const SKILL_LIMITS = {
  maxFiles: 1000,
  maxDepth: 10,
  maxFileBytes: 10 * 1024 * 1024,
  maxBundleBytes: 25 * 1024 * 1024,
} as const;

export const SkillMetadataSchema = z.object({
  name: z.string().trim().min(1).max(128),
  description: z.string().trim().min(1).max(1024),
}).passthrough();
export type SkillMetadata = z.infer<typeof SkillMetadataSchema>;

export const SkillFileSchema = z.object({
  path: z.string().min(1),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().nonnegative(),
  mode: z.number().int(),
  executable: z.boolean(),
  binary: z.boolean(),
});
export type SkillFile = z.infer<typeof SkillFileSchema>;

export const SkillFileTextResponseSchema = z.object({
  path: z.string(),
  size: z.number().int().nonnegative(),
  mode: z.number().int(),
  executable: z.boolean(),
  binary: z.boolean(),
  content: z.string().optional(),
  hash: z.string(),
});
export type SkillFileTextResponse = z.infer<typeof SkillFileTextResponseSchema>;

export const SkillBundleEditSchema = z.object({
  expectedToken: z.string(),
  displayName: z.string().trim().min(1).max(120).optional(),
  upserts: z
    .array(
      z.object({
        path: z.string().min(1),
        content: z.string().max(SKILL_LIMITS.maxFileBytes),
        executable: z.boolean().optional(),
      }),
    )
    .max(SKILL_LIMITS.maxFiles)
    .default([]),
  deletes: z.array(z.string().min(1)).max(SKILL_LIMITS.maxFiles).default([]),
});
export type SkillBundleEditInput = z.infer<typeof SkillBundleEditSchema>;

export const SkillUploadFieldsSchema = z.object({
  slug: z.string().regex(SLUG_RE),
  displayName: z.string().trim().min(1).max(120),
  description: z.string().max(1000).optional(),
});
export type SkillUploadFields = z.infer<typeof SkillUploadFieldsSchema>;
