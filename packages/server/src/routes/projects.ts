import type { FastifyInstance } from 'fastify';
import {
  PinCurrentItemSchema,
  SaveCurrentAsProfileSchema,
  SetAutoApplySchema,
  ToggleCurrentItemSchema,
} from '@changent/shared';
import { ValidationError } from '../errors.js';
import type { AppServices } from '../services.js';

export function registerProjectStateRoutes(app: FastifyInstance, services: AppServices): void {
  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId', async (request) => {
    return services.projects.getState(request.params.projectId);
  });

  app.post<{ Params: { projectId: string } }>('/api/projects/:projectId/current/toggle', async (request) => {
    const input = ToggleCurrentItemSchema.parse(request.body);
    const state = services.projects.toggleItem(request.params.projectId, input);
    if (state.autoApply) {
      await services.applyEngine.waitForProject(request.params.projectId);
      return services.projects.getState(request.params.projectId);
    }
    return state;
  });

  app.post<{ Params: { projectId: string } }>('/api/projects/:projectId/current/pin', async (request) => {
    const input = PinCurrentItemSchema.parse(request.body);
    const state = services.projects.setPin(request.params.projectId, input);
    if (state.autoApply) {
      await services.applyEngine.waitForProject(request.params.projectId);
      return services.projects.getState(request.params.projectId);
    }
    return state;
  });

  app.post<{ Params: { projectId: string } }>('/api/projects/:projectId/current/update-to-latest', async (request) => {
    const body = (request.body ?? {}) as { expectedToken?: string; itemId?: string };
    if (!body.expectedToken || !body.itemId) throw new ValidationError('expectedToken and itemId are required');
    const state = services.projects.updateToLatest(request.params.projectId, {
      expectedToken: body.expectedToken,
      itemId: body.itemId,
    });
    if (state.autoApply) {
      await services.applyEngine.waitForProject(request.params.projectId);
      return services.projects.getState(request.params.projectId);
    }
    return state;
  });

  app.post<{ Params: { projectId: string } }>('/api/projects/:projectId/auto-apply', async (request) => {
    const input = SetAutoApplySchema.parse(request.body);
    const result = services.projects.setAutoApply(request.params.projectId, input);
    if (input.autoApply) await services.applyEngine.waitForProject(request.params.projectId);
    return {
      ...result,
      state: services.projects.getState(request.params.projectId),
      status: services.applyEngine.getStatus(request.params.projectId),
    };
  });

  app.post<{ Params: { projectId: string } }>('/api/projects/:projectId/save-as-profile', async (request, reply) => {
    const input = SaveCurrentAsProfileSchema.parse(request.body);
    const result = services.projects.saveCurrentAsProfile(request.params.projectId, input);
    return reply.code(201).send(result);
  });

  app.get<{ Params: { projectId: string; profileId: string } }>(
    '/api/projects/:projectId/profile-apply/:profileId/preview',
    async (request) => {
      return services.projects.prepareProfileApply(request.params.projectId, request.params.profileId);
    },
  );
}
