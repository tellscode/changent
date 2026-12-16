import { basename } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ValidationError } from '../errors.js';
import {
  CreateItemSchema,
  ItemCategorySchema,
  RestoreItemRequestSchema,
  UpdateItemSchema,
} from '@changent/shared';
import type { AppServices } from '../services.js';

export function registerLibraryRoutes(app: FastifyInstance, services: AppServices): void {
  app.get('/api/items', async (request) => {
    const query = request.query as Record<string, string | undefined>;
    const category = query.category ? ItemCategorySchema.parse(query.category) : undefined;
    const limit = query.limit !== undefined ? Number(query.limit) : undefined;
    const offset = query.offset !== undefined ? Number(query.offset) : undefined;
    return services.library.listItems({
      ...(category ? { category } : {}),
      ...(query.q ? { q: query.q } : {}),
      includeArchived: query.includeArchived === 'true',
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
    });
  });

  app.get<{ Params: { itemId: string } }>('/api/items/:itemId', async (request) => {
    return services.library.getItem(request.params.itemId);
  });

  app.post('/api/items/validate', async (request) => {
    return services.library.validateDraft(request.body);
  });

  app.post('/api/items', async (request, reply) => {
    const input = CreateItemSchema.parse(request.body);
    const item = services.library.createItem(input);
    return reply.code(201).send(item);
  });

  app.patch<{ Params: { itemId: string } }>('/api/items/:itemId', async (request) => {
    const input = UpdateItemSchema.parse(request.body);
    return services.library.updateItem(request.params.itemId, input);
  });

  app.get<{ Params: { itemId: string } }>('/api/items/:itemId/versions', async (request) => {
    const query = request.query as { limit?: string; offset?: string };
    const limit = query.limit !== undefined ? Number(query.limit) : 50;
    const offset = query.offset !== undefined ? Number(query.offset) : 0;
    return { versions: services.library.listVersions(request.params.itemId, limit, offset) };
  });

  app.get<{ Params: { itemId: string; versionId: string } }>(
    '/api/items/:itemId/versions/:versionId',
    async (request) => {
      const result = services.library.getVersion(request.params.itemId, request.params.versionId);
      return {
        version: {
          id: result.version.id,
          itemId: result.version.resourceId,
          versionNumber: result.version.versionNumber,
          contentHash: result.version.contentHash,
          createdAt: result.version.createdAt,
          ...(result.version.restoredFrom ? { restoredFrom: result.version.restoredFrom } : {}),
        },
        content: result.content,
      };
    },
  );


  app.post('/api/items/upload-agent', async (request, reply) => {
    if (!request.isMultipart()) {
      throw new ValidationError('Agent upload requires multipart/form-data', { field: 'file' });
    }
    const fields: Record<string, string> = {};
    let content: Buffer | null = null;
    let originalName = '';
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        if (part.fieldname !== 'file') {
          part.file.resume();
          continue;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of part.file) {
          total += chunk.length;
          if (total > 1024 * 1024) {
            throw new ValidationError('Agent file exceeds 1 MiB', { field: 'file', issue: 'too_large' });
          }
          chunks.push(Buffer.from(chunk));
        }
        if (part.file.truncated) {
          throw new ValidationError('Agent file exceeds 1 MiB', { field: 'file', issue: 'too_large' });
        }
        originalName = basename(part.filename ?? 'agent.md');
        content = Buffer.concat(chunks);
      } else {
        fields[part.fieldname] = String(part.value);
      }
    }
    if (!content) throw new ValidationError('Agent file is required', { field: 'file' });
    if (!originalName.toLowerCase().endsWith('.md')) {
      throw new ValidationError('Agent upload must be a .md file', { field: 'file' });
    }
    if (!fields.slug || !fields.displayName) {
      throw new ValidationError('slug and displayName fields are required', { field: 'slug' });
    }
    const item = services.library.createItem(
      {
        category: 'agent',
        slug: fields.slug,
        displayName: fields.displayName,
        content: content.toString('utf8'),
      },
      { source: 'upload', originalName, importedAt: new Date().toISOString() },
    );
    return reply.code(201).send(item);
  });

  app.get<{ Params: { itemId: string } }>('/api/items/:itemId/revisions', async (request) => {
    const query = request.query as { limit?: string; offset?: string };
    return services.library.itemRevisionHistory(
      request.params.itemId,
      query.limit !== undefined ? Number(query.limit) : 50,
      query.offset !== undefined ? Number(query.offset) : 0,
    );
  });

  app.post<{ Params: { itemId: string } }>('/api/items/:itemId/restore', async (request) => {
    const input = RestoreItemRequestSchema.parse(request.body);
    return services.library.restoreItemVersion(request.params.itemId, input.versionId, input.expectedToken);
  });

  app.post<{ Params: { itemId: string } }>('/api/items/:itemId/archive', async (request) => {
    const body = (request.body ?? {}) as { expectedToken?: string };
    return services.library.archiveItem(request.params.itemId, body.expectedToken);
  });
}
