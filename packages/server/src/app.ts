import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { createHealthResponse, makeErrorResponse } from '@changent/shared';

export interface AppOptions {
  version?: string;
  spaDir?: string;
  logger?: boolean;
}

const PACKAGE_VERSION = '1.0.0';

function defaultSpaDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // dist/app.js -> packages/server/dist -> repo root -> packages/web/dist
  return resolve(here, '../../web/dist');
}

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 12 * 1024 * 1024,
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    reply.header('Cache-Control', 'no-store');
  });

  app.get('/api/health', async () => createHealthResponse(options.version ?? PACKAGE_VERSION));

  const spaDir = options.spaDir ?? defaultSpaDir();
  const hasSpa = existsSync(join(spaDir, 'index.html'));
  if (hasSpa) {
    await app.register(fastifyStatic, {
      root: spaDir,
      prefix: '/',
      wildcard: false,
    });
  }

  app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply
        .code(404)
        .send(makeErrorResponse('not_found', 'API route not found', String(request.id)));
    }
    reply.header('Cache-Control', 'no-cache');
    if (hasSpa) return reply.sendFile('index.html');
    return reply.code(200).type('text/html').send(PLACEHOLDER_HTML);
  });

  return app;
}

const PLACEHOLDER_HTML = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Changent</title></head>
  <body><div id="root"><main><h1>Changent</h1><p>Build the web package to see the application.</p></main></div></body>
</html>`;
