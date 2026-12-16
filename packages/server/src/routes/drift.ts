import type { FastifyInstance } from 'fastify';
import { DriftResolveRequestSchema } from '@changent/shared';
import { randomUUID } from 'node:crypto';
import { ValidationError } from '../errors.js';
import type { AppServices } from '../services.js';

export function registerDriftRoutes(app: FastifyInstance, services: AppServices): void {
  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/drift', async (request) => {
    return services.applyEngine.detectDrift(request.params.projectId);
  });

  app.post<{ Params: { projectId: string } }>('/api/projects/:projectId/drift/resolve', async (request) => {
    const body = DriftResolveRequestSchema.parse(request.body ?? {});
    const header = request.headers['idempotency-key'];
    const fromHeader = Array.isArray(header) ? header[0] : header;
    let key = (typeof fromHeader === 'string' && fromHeader.trim()) || body.idempotencyKey?.trim();
    if (!key) {
      if (body.action === 'cancel' || body.action === 'edit') key = `drift-${randomUUID()}`;
      else throw new ValidationError('Idempotency-Key header or idempotencyKey body field is required', { field: 'idempotencyKey' });
    }
    return services.applyEngine.resolveDriftProject(request.params.projectId, { ...body, idempotencyKey: key });
  });
}
