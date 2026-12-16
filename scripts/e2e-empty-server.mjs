#!/usr/bin/env node
/** Local server with zero authorized projects for first-run onboarding tests. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = Number(process.env.E2E_PORT ?? '3199');
const workspace = mkdtempSync(join(tmpdir(), 'changent-e2e-empty-'));
const dataDir = join(workspace, 'data');
const targetsRoot = join(workspace, 'targets');
mkdirSync(dataDir, { recursive: true });
mkdirSync(targetsRoot, { recursive: true });
const manifestPath = join(workspace, 'access.json');
writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, projects: [] }), { mode: 0o600 });
const masterKeyPath = join(workspace, 'master.key');
writeFileSync(masterKeyPath, randomBytes(32), { mode: 0o600 });
chmodSync(masterKeyPath, 0o600);
const { buildApp } = await import('../packages/server/dist/app.js');
const config = { port, host: '127.0.0.1', dataDir, targetsRoot, manifestPath, masterKeyPath, allowedHosts: [], version: '1.0.0' };
const app = await buildApp({ config, dataDir, acquireLock: true, logger: false });
await app.listen({ port, host: '127.0.0.1' });
process.stdout.write(`Empty E2E server listening on ${port}\n`);
async function shutdown() {
  await app.close().catch(() => undefined);
  try {
    rmSync(workspace, { recursive: true, force: true });
  } catch {
    // ignore
  }
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
