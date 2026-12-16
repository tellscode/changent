import type { FastifyInstance } from 'fastify';
import { CredentialScopeSchema, SetCredentialSchema } from '@changent/shared';
import type { AppServices } from '../services.js';

export function registerSecretRoutes(app: FastifyInstance, services: AppServices): void {
  app.get('/api/secrets', async (request) => {
    const query = request.query as { scope?: string; projectId?: string };
    const scope = query.scope ? CredentialScopeSchema.parse(query.scope) : undefined;
    const status = services.vault.status();
    return {
      vault: status,
      credentials: services.vault.listCredentials({
        ...(scope ? { scope } : {}),
        ...(query.projectId ? { projectId: query.projectId } : {}),
      }),
    };
  });

  app.post('/api/secrets', async (request, reply) => {
    const input = SetCredentialSchema.parse(request.body);
    const summary = services.vault.setCredential(input);
    return reply.code(201).send(summary);
  });

  app.get<{ Params: { name: string } }>('/api/secrets/usage/:name', async (request) => {
    return { usage: services.vault.usageFor(request.params.name) };
  });

  app.delete<{ Params: { name: string } }>('/api/secrets/:name', async (request) => {
    const query = request.query as { scope?: string; projectId?: string };
    const scope = query.scope ? CredentialScopeSchema.parse(query.scope) : 'global';
    return services.vault.deleteCredential({
      name: request.params.name,
      scope,
      ...(query.projectId ? { projectId: query.projectId } : {}),
    });
  });
}
