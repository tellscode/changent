import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyMultipart from '@fastify/multipart';
import {
  BootstrapResponseSchema,
  PINNED_OPENCODE_VERSION,
  createHealthResponse,
  makeErrorResponse,
  type BootstrapResponse,
} from '@changent/shared';
import type { ServerConfig } from './config.js';
import { DataDirLock } from './lock.js';
import { registerErrorHandling, registerSecurity, createCsrfToken } from './security.js';
import { TargetResolver, TargetUnavailableError } from './targets.js';
import { createServices, type AppServices } from './services.js';
import { registerLibraryRoutes } from './routes/library.js';
import { registerSkillRoutes } from './routes/skills.js';
import { registerProfileRoutes } from './routes/profiles.js';
import { registerProjectStateRoutes } from './routes/projects.js';
import { registerSecretRoutes } from './routes/secrets.js';
import { registerCompileRoutes } from './routes/compile.js';
import { registerApplyRoutes } from './routes/apply.js';
import { registerDriftRoutes } from './routes/drift.js';
import { registerImportRoutes } from './routes/imports.js';

export interface AppOptions {
  version?: string;
  spaDir?: string;
  logger?: boolean;
  config?: ServerConfig;
  dataDir?: string;
  acquireLock?: boolean;
  vaultStatus?: 'available' | 'unavailable';
  services?: AppServices;
}

const PACKAGE_VERSION = '1.0.0';

function defaultSpaDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '../../web/dist');
}

function defaultConfig(): ServerConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    dataDir: resolve('/data'),
    targetsRoot: resolve('/targets'),
    manifestPath: resolve('/app/config/access.json'),
    masterKeyPath: resolve('/run/secrets/app_master_key'),
    allowedHosts: [],
    version: PACKAGE_VERSION,
  };
}

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  const config = options.config ?? defaultConfig();
  if (options.version) config.version = options.version;
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 12 * 1024 * 1024,
  });

  let lock: DataDirLock | undefined;
  if (options.acquireLock && options.dataDir) {
    lock = new DataDirLock(options.dataDir);
    lock.acquire();
    app.addHook('onClose', async () => {
      lock?.release();
    });
  }

  let services = options.services;
  if (!services && options.dataDir) {
    services = createServices(options.dataDir, config);
    app.addHook('onClose', async () => {
      services?.close();
    });
    const recovered = await services.materializer.recoverAll();
    const failed = recovered.filter((result) => result.required);
    if (failed.length > 0) {
      app.log.warn({ projects: failed.map((r) => r.projectId) }, 'some projects require recovery');
    }
    // Startup drift reconciliation: check every project without mutating target files.
    for (const project of services.resolver.listProjects()) {
      try {
        services.applyEngine.detectDrift(project.id);
      } catch {
        app.log.warn({ projectId: project.id }, 'project drift check failed');
      }
    }
  }

  await app.register(fastifyMultipart, {
    preservePath: true,
    limits: { fileSize: 30 * 1024 * 1024, files: 1002, fields: 20 },
  });
  const csrfToken = createCsrfToken();
  const resolver = services?.resolver ?? new TargetResolver(config.manifestPath, config.targetsRoot);
  registerSecurity(app, config, csrfToken);
  registerErrorHandling(app);

  app.get('/api/health', async () => createHealthResponse(options.version ?? config.version));
  app.get('/api/bootstrap', async (): Promise<BootstrapResponse> => {
    const vaultStatus = services ? services.vault.status() : { status: options.vaultStatus ?? 'unavailable' };
    return BootstrapResponseSchema.parse({
      csrfToken,
      version: options.version ?? config.version,
      opencodeVersion: PINNED_OPENCODE_VERSION,
      projects: resolver.listProjects(),
      vault: { status: vaultStatus.status },
    });
  });
  app.get('/api/projects', async () => ({
    projects: resolver.listProjects().map((project) => {
      const target = resolver.resolveProject(project.id);
      return {
        ...project,
        available: target.available,
        ...(target.reason ? { unavailableReason: target.reason } : {}),
      };
    }),
  }));
  if (services) {
    registerLibraryRoutes(app, services);
    registerSkillRoutes(app, services);
    registerProfileRoutes(app, services);
    registerProjectStateRoutes(app, services);
    registerSecretRoutes(app, services);
    registerCompileRoutes(app, services);
    registerApplyRoutes(app, services);
    registerDriftRoutes(app, services);
    registerImportRoutes(app, services);
  }

  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/target-status', async (request) => {
    const { projectId } = request.params;
    if (!/^[0-9a-f-]{36}$/i.test(projectId) || projectId.includes('..') || projectId.includes('%')) {
      throw new TargetUnavailableError('Unknown project target');
    }
    const resolution = resolver.resolveProject(projectId);
    return {
      id: resolution.project.id,
      slug: resolution.project.slug,
      available: resolution.available,
      ...(resolution.reason ? { reason: resolution.reason } : {}),
    };
  });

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
