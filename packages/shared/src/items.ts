import { z } from 'zod';
import { SLUG_RE } from './constants.js';

export const ITEM_CATEGORIES = ['config', 'context', 'skill', 'agent'] as const;
export type ItemCategory = (typeof ITEM_CATEGORIES)[number];

export const ItemCategorySchema = z.enum(ITEM_CATEGORIES);
export const SlugSchema = z.string().min(1).max(100).regex(SLUG_RE, 'Slug must be lower-case letters, digits, and single hyphens');
export const DisplayNameSchema = z.string().trim().min(1).max(120);
export const DescriptionSchema = z.string().max(1000);

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.string(), z.number().finite(), z.boolean(), z.null(), z.array(JsonValueSchema), z.record(JsonValueSchema)]),
);

export const CONFIG_KEY_MAX_LENGTH = 128;
export const RESERVED_CONFIG_KEY = 'instructions';
export const MAX_TEXT_ITEM_BYTES = 1024 * 1024;

/** Validate a config block root key per SPEC §6.2. Returns an error message or null. */
export function validateConfigKey(key: string): string | null {
  if (typeof key !== 'string' || key.length === 0) return 'Config key must not be empty';
  if (key.length > CONFIG_KEY_MAX_LENGTH) return `Config key must be at most ${CONFIG_KEY_MAX_LENGTH} characters`;
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return 'Config key must not contain control characters';
  }
  if (key === RESERVED_CONFIG_KEY) return 'Config key "instructions" is reserved for context documents';
  return null;
}

export const ProvenanceSchema = z.object({
  source: z.enum(['authored', 'upload', 'github']),
  originalName: z.string().max(255).optional(),
  url: z.string().max(500).optional(),
  importedAt: z.string().datetime(),
  commitSha: z.string().optional(),
  ref: z.string().optional(),
  repoPath: z.string().optional(),
});
export type Provenance = z.infer<typeof ProvenanceSchema>;

const baseInput = {
  slug: SlugSchema,
  displayName: DisplayNameSchema,
  description: DescriptionSchema.optional(),
};

export const CreateConfigBlockSchema = z.object({
  category: z.literal('config'),
  ...baseInput,
  configKey: z.string().max(128),
  value: JsonValueSchema,
});
export const CreateContextDocSchema = z.object({
  category: z.literal('context'),
  ...baseInput,
  body: z.string().max(MAX_TEXT_ITEM_BYTES),
});
export const CreateAgentSchema = z.object({
  category: z.literal('agent'),
  ...baseInput,
  content: z.string().max(MAX_TEXT_ITEM_BYTES),
});
export const CreateItemSchema = z.discriminatedUnion('category', [
  CreateConfigBlockSchema,
  CreateContextDocSchema,
  CreateAgentSchema,
]);
export type CreateItemInput = z.infer<typeof CreateItemSchema>;

export const UpdateItemSchema = z.object({
  expectedToken: z.string(),
  displayName: DisplayNameSchema.optional(),
  description: DescriptionSchema.optional(),
  configKey: z.string().max(128).optional(),
  value: JsonValueSchema.optional(),
  body: z.string().max(MAX_TEXT_ITEM_BYTES).optional(),
  content: z.string().max(MAX_TEXT_ITEM_BYTES).optional(),
});
export type UpdateItemInput = z.infer<typeof UpdateItemSchema>;

export const ItemVersionSummarySchema = z.object({
  id: z.string(),
  itemId: z.string(),
  versionNumber: z.number().int().positive(),
  contentHash: z.string(),
  createdAt: z.string(),
  restoredFrom: z.string().optional(),
  provenance: ProvenanceSchema.optional(),
  versionId: z.string().optional(),
});
export type ItemVersionSummary = z.infer<typeof ItemVersionSummarySchema>;

export const ItemReferenceSchema = z.object({
  profileIds: z.array(z.string()),
  projectIds: z.array(z.string()),
});

export const ItemSummarySchema = z.object({
  id: z.string(),
  category: ItemCategorySchema,
  slug: z.string(),
  displayName: z.string(),
  description: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable(),
  latestVersionId: z.string(),
  latestVersionNumber: z.number().int().positive(),
  contentHash: z.string(),
  provenance: ProvenanceSchema,
  configKey: z.string().optional(),
  referenceCount: z.number().int().nonnegative(),
  profileIds: z.array(z.string()),
  projectIds: z.array(z.string()),
  unattached: z.boolean(),
  token: z.string(),
});
export type ItemSummary = z.infer<typeof ItemSummarySchema>;

export const ItemDetailSchema = ItemSummarySchema.extend({
  content: z.record(z.unknown()),
  versions: z.array(ItemVersionSummarySchema),
});
export type ItemDetail = z.infer<typeof ItemDetailSchema>;

export const ItemListResponseSchema = z.object({
  items: z.array(ItemSummarySchema),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
});
export type ItemListResponse = z.infer<typeof ItemListResponseSchema>;
