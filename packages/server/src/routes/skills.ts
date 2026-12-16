import { basename } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { SkillBundleEditSchema, SkillUploadFieldsSchema } from '@changent/shared';
import { ValidationError } from '../errors.js';
import type { AppServices } from '../services.js';
import { normalizeBundlePath } from '../skill-ingest.js';

export function registerSkillRoutes(app: FastifyInstance, services: AppServices): void {
  app.post('/api/items/upload-skill', async (request, reply) => {
    if (!request.isMultipart()) {
      throw new ValidationError('Skill upload requires multipart/form-data', { field: 'file' });
    }
    const fields: Record<string, string> = {};
    let result: ReturnType<AppServices['skills']['createFromIngested']> | null = null;
    const folder = await services.skills.beginFolderUpload();
    let folderUsed = false;
    let zipAttempted = false;
    try {
      let partIndex = 0;
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          if (part.fieldname === 'file' && part.filename?.toLowerCase().endsWith('.zip') && partIndex === 0) {
            zipAttempted = true;
            const parsedFields = SkillUploadFieldsSchema.parse(fields);
            result = await services.skills.ingestZip(part.file, part.filename, parsedFields);
            partIndex += 1;
            continue;
          }
          if (partIndex === 0 && part.fieldname === 'file' && !part.filename?.toLowerCase().endsWith('.zip')) {
            // single raw SKILL.md? folder ingestion below handles one file under root
          }
          folderUsed = true;
          const rawPath = part.filename ?? part.fieldname;
          await services.ingestor.receiveFolderStream(folder.quarantine, rawPath, part.file, folder.state);
          partIndex += 1;
        } else {
          fields[part.fieldname] = String(part.value);
        }
      }
      if (!result) {
        const parsedFields = SkillUploadFieldsSchema.parse(fields);
        if (!folderUsed || folder.state.files === 0) {
          throw new ValidationError('Skill upload requires a ZIP archive or folder files', { field: 'file' });
        }
        result = services.skills.finalizeFolderUpload(folder, parsedFields);
      }
      return reply.code(201).send(result);
    } finally {
      folder.dispose();
      void zipAttempted;
    }
  });

  app.get<{ Params: { itemId: string } }>('/api/items/:itemId/files', async (request) => {
    const query = request.query as { versionId?: string };
    return { files: services.skills.listFiles(request.params.itemId, query.versionId) };
  });

  app.get<{ Params: { itemId: string; '*': string } }>('/api/items/:itemId/files/*', async (request, reply) => {
    const wildcard = request.params['*'];
    const normalized = normalizeBundlePath(wildcard);
    const query = request.query as { versionId?: string; download?: string };
    const file = services.skills.readFile(request.params.itemId, normalized, query.versionId);
    if (query.download === '1' || (file.binary && query.download !== '0' && request.headers.accept?.includes('application/json') !== true)) {
      reply.header('Content-Type', 'application/octet-stream');
      reply.header('Content-Disposition', `attachment; filename="${basename(normalized)}"`);
      reply.header('X-Content-Type-Options', 'nosniff');
      return reply.send(file.data);
    }
    return {
      path: file.path,
      size: file.size,
      mode: file.mode,
      executable: file.executable,
      binary: file.binary,
      hash: file.hash,
      ...(file.binary ? {} : { content: file.data.toString('utf8') }),
    };
  });

  app.post<{ Params: { itemId: string } }>('/api/items/:itemId/skill/edit', async (request) => {
    const input = SkillBundleEditSchema.parse(request.body);
    return services.skills.editBundle(request.params.itemId, input);
  });
}
