import type { FastifyInstance } from 'fastify';
import { ApplyProfileRequestSchema, ApplyRequestSchema, RestoreRequestSchema } from '@changent/shared';
import { ValidationError } from '../errors.js';
import type { AppServices } from '../services.js';

function idempotencyKeyFrom(request: { headers: Record<string, unknown> }, bodyKey?: string): string {
  const header = request.headers['idempotency-key'];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  const key = (typeof fromHeader === 'string' && fromHeader.trim()) || bodyKey?.trim();
  if (!key) throw new ValidationError('Idempotency-Key header or idempotencyKey body field is required', { field: 'idempotencyKey' });
  return key;
}

export function registerApplyRoutes(app: FastifyInstance, services: AppServices): void {
  app.post<{ Params: { projectId: string } }>('/api/projects/:projectId/apply', async (request) => {
    const body = ApplyRequestSchema.parse(request.body ?? {});
    const key = idempotencyKeyFrom(request, body.idempotencyKey);
    return services.applyEngine.applyProject(request.params.projectId, {
      idempotencyKey: key,
      ...(body.takeoverConfig ? { takeoverConfig: true } : {}),
    });
  });

  app.post<{ Params: { projectId: string; profileId: string } }>(
    '/api/projects/:projectId/profile-apply/:profileId',
    async (request) => {
      const body = ApplyProfileRequestSchema.parse(request.body ?? {});
      const key = idempotencyKeyFrom(request, body.idempotencyKey);
      return services.applyEngine.applyProfile(request.params.projectId, request.params.profileId, {
        idempotencyKey: key,
        ...(body.confirmReplace ? { confirmReplace: true } : {}),
        ...(body.takeoverConfig ? { takeoverConfig: true } : {}),
      });
    },
  );

  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/apply-status', async (request) => {
    return services.applyEngine.getStatus(request.params.projectId);
  });

  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/snapshots', async (request) => {
    const query = request.query as { limit?: string; offset?: string };
    return services.applyEngine.listSnapshots(request.params.projectId, {
      ...(query.limit !== undefined ? { limit: Number(query.limit) } : {}),
      ...(query.offset !== undefined ? { offset: Number(query.offset) } : {}),
    });
  });

  app.get<{ Params: { projectId: string; snapshotId: string } }>(
    '/api/projects/:projectId/snapshots/:snapshotId',
    async (request) => {
      return services.applyEngine.getSnapshotDetail(request.params.projectId, request.params.snapshotId);
    },
  );

  app.post<{ Params: { projectId: string } }>('/api/projects/:projectId/restore', async (request) => {
    const body = RestoreRequestSchema.parse(request.body ?? {});
    const key = idempotencyKeyFrom(request, body.idempotencyKey);
    return services.applyEngine.restoreProject(request.params.projectId, body.snapshotId, {
      idempotencyKey: key,
      ...(body.takeoverConfig ? { takeoverConfig: true } : {}),
    });
  });

  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/history', async (request) => {
    const query = request.query as { limit?: string; offset?: string };
    return services.applyEngine.listHistory(request.params.projectId, {
      ...(query.limit !== undefined ? { limit: Number(query.limit) } : {}),
      ...(query.offset !== undefined ? { offset: Number(query.offset) } : {}),
    });
  });

  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/operations', async (request) => {
    const query = request.query as { limit?: string; offset?: string };
    return services.applyEngine.listOperations(request.params.projectId, {
      ...(query.limit !== undefined ? { limit: Number(query.limit) } : {}),
      ...(query.offset !== undefined ? { offset: Number(query.offset) } : {}),
    });
  });
}
