import type { FastifyInstance } from 'fastify';
import { GitHubCommitRequestSchema, GitHubPreviewRequestSchema } from '@changent/shared';
import type { AppServices } from '../services.js';

export function registerImportRoutes(app: FastifyInstance, services: AppServices): void {
  app.post('/api/imports/github/preview', async (request) => {
    const input = GitHubPreviewRequestSchema.parse(request.body);
    return services.githubImporter.preview(input);
  });

  app.post('/api/imports/github/commit', async (request, reply) => {
    const input = GitHubCommitRequestSchema.parse(request.body);
    const result = await services.githubImporter.commit(input);
    return reply.code(result.action === 'created' ? 201 : 200).send(result);
  });
}
