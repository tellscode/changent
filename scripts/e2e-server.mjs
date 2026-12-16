#!/usr/bin/env node
/**
 * Deterministic local server for Playwright application tests.
 * Creates an isolated temp workspace with two authorized projects and a test key.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = Number(process.env.E2E_PORT ?? '3100');
const workspace = mkdtempSync(join(tmpdir(), 'changent-e2e-'));
const dataDir = join(workspace, 'data');
const targetsRoot = join(workspace, 'targets');
mkdirSync(dataDir, { recursive: true });
const projects = [
  { id: '11111111-1111-4111-8111-111111111111', name: 'alpha', slug: 'alpha' },
  { id: '22222222-2222-4222-8222-222222222222', name: 'beta', slug: 'beta' },
];
for (const p of projects) {
  mkdirSync(join(targetsRoot, p.id, '.opencode'), { recursive: true });
}
const manifestPath = join(workspace, 'access.json');
writeFileSync(
  manifestPath,
  JSON.stringify({
    schemaVersion: 1,
    projects: projects.map((p) => ({
      id: p.id,
      name: p.name,
      slug: p.slug,
      containerTargetPath: `/targets/${p.id}/.opencode`,
    })),
  }),
  { mode: 0o600 },
);
const masterKeyPath = join(workspace, 'master.key');
writeFileSync(masterKeyPath, randomBytes(32), { mode: 0o600 });
chmodSync(masterKeyPath, 0o600);

const { buildApp } = await import('../packages/server/dist/app.js');
const config = {
  port,
  host: '127.0.0.1',
  dataDir,
  targetsRoot,
  manifestPath,
  masterKeyPath,
  allowedHosts: [],
  version: '1.0.0',
};
const app = await buildApp({ config, dataDir, acquireLock: true, logger: false });
await app.listen({ port, host: '127.0.0.1' });
process.stdout.write(`E2E server listening on ${port}\n`);

async function shutdown() {
  await app.close().catch(() => undefined);
  try {
    rmSync(workspace, { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
