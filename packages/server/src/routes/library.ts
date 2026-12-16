import type { FastifyInstance } from 'fastify';
import {
  CreateItemSchema,
  ItemCategorySchema,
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

  app.post<{ Params: { itemId: string } }>('/api/items/:itemId/archive', async (request) => {
    const body = (request.body ?? {}) as { expectedToken?: string };
    return services.library.archiveItem(request.params.itemId, body.expectedToken);
  });
}
