import { mkdirSync } from 'node:fs';
import { loadConfig } from './config.js';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { SingleInstanceError } from './errors.js';

const config = loadConfig();
mkdirSync(config.dataDir, { recursive: true });

let app: FastifyInstance;
try {
  app = await buildApp({
    config,
    dataDir: config.dataDir,
    acquireLock: true,
    logger: true,
  });
} catch (error) {
  if (error instanceof SingleInstanceError) {
    console.error(`error: ${error.message}`);
    process.exit(1);
  }
  console.error(error instanceof Error ? error.message : 'Failed to start Changent');
  process.exit(1);
}

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

try {
  await app.listen({ port: config.port, host: config.host });
} catch (error) {
  app.log.error(error);
  await app.close();
  process.exit(1);
}
