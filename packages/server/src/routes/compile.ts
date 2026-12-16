import type { FastifyInstance } from 'fastify';
import type { AppServices } from '../services.js';

export function registerCompileRoutes(app: FastifyInstance, services: AppServices): void {
  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/compile-preview', async (request) => {
    const query = request.query as { configManaged?: string };
    return services.compiler.previewProject(request.params.projectId, {
      ...(query.configManaged === 'true' ? { configPathManaged: true } : {}),
    });
  });
}
