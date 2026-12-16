import type { FastifyInstance } from 'fastify';
import {
  CloneProfileSchema,
  CreateProfileSchema,
  RestoreProfileRequestSchema,
  ToggleProfileItemSchema,
  UpdateProfileSchema,
} from '@changent/shared';
import type { AppServices } from '../services.js';

export function registerProfileRoutes(app: FastifyInstance, services: AppServices): void {
  app.get('/api/profiles', async (request) => {
    const query = request.query as { includeArchived?: string };
    return { profiles: services.profiles.listProfiles(query.includeArchived === 'true') };
  });

  app.post('/api/profiles', async (request, reply) => {
    const input = CreateProfileSchema.parse(request.body);
    return reply.code(201).send(services.profiles.createProfile(input));
  });

  app.get<{ Params: { profileId: string } }>('/api/profiles/:profileId', async (request) => {
    const query = request.query as { view?: string };
    return query.view === 'false'
      ? services.profiles.getProfile(request.params.profileId, false)
      : services.profiles.getProfile(request.params.profileId, true);
  });

  app.patch<{ Params: { profileId: string } }>('/api/profiles/:profileId', async (request) => {
    const input = UpdateProfileSchema.parse(request.body);
    return services.profiles.updateProfile(request.params.profileId, input);
  });

  app.post<{ Params: { profileId: string } }>('/api/profiles/:profileId/items', async (request) => {
    const input = ToggleProfileItemSchema.parse(request.body);
    return services.profiles.toggleItem(request.params.profileId, input);
  });

  app.post<{ Params: { profileId: string } }>('/api/profiles/:profileId/clone', async (request, reply) => {
    const input = CloneProfileSchema.parse(request.body);
    return reply.code(201).send(services.profiles.cloneProfile(request.params.profileId, input));
  });

  app.post<{ Params: { profileId: string } }>('/api/profiles/:profileId/restore', async (request) => {
    const input = RestoreProfileRequestSchema.parse(request.body);
    return services.profiles.restoreProfileRevision(request.params.profileId, input);
  });

  app.post<{ Params: { profileId: string } }>('/api/profiles/:profileId/archive', async (request) => {
    const body = (request.body ?? {}) as { expectedToken?: string };
    return services.profiles.archiveProfile(request.params.profileId, body.expectedToken);
  });

  app.get<{ Params: { profileId: string } }>('/api/profiles/:profileId/history', async (request) => {
    const query = request.query as { limit?: string; offset?: string };
    const limit = query.limit !== undefined ? Number(query.limit) : 50;
    const offset = query.offset !== undefined ? Number(query.offset) : 0;
    return services.profiles.revisionHistory(request.params.profileId, limit, offset);
  });
}
