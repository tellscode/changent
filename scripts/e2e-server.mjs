#!/usr/bin/env node
/**
 * Deterministic local server for Playwright application tests.
 * Creates an isolated temp workspace with two authorized projects, a test key,
 * and a fake GitHub transport so import flows never touch the network.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as yazl from 'yazl';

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
writeFileSync('/tmp/opencode/changent-e2e-workspace.json', JSON.stringify({ workspace, dataDir, targetsRoot, manifestPath, masterKeyPath }), { mode: 0o644 });

function makeZip(entries) {
  return new Promise((resolvePromise, rejectPromise) => {
    const zip = new yazl.ZipFile();
    for (const entry of entries) {
      zip.addBuffer(typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data, entry.path, {
        ...(entry.mode ? { mode: entry.mode } : {}),
      });
    }
    const chunks = [];
    zip.outputStream.on('data', (chunk) => chunks.push(chunk));
    zip.outputStream.on('error', rejectPromise);
    zip.outputStream.on('end', () => resolvePromise(Buffer.concat(chunks)));
    zip.end();
  });
}

const SHA1 = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const SHA3 = 'c'.repeat(40);
const SHA4 = 'd'.repeat(40);
const wrapper = (repo, sha) => `${repo}-${sha.slice(0, 7)}`;
const skillMd = (version) => `---\nname: demo-skill\ndescription: Demo GitHub skill ${version}\n---\n\n# Demo ${version}\n\nUse {{secret:DEMO_KEY}}.\n`;
const zipV1 = await makeZip([
  { path: `${wrapper('skills', SHA1)}/skills/demo/SKILL.md`, data: skillMd('v1') },
  { path: `${wrapper('skills', SHA1)}/skills/demo/notes.txt`, data: 'notes v1\n' },
  { path: `${wrapper('skills', SHA1)}/skills/demo/scripts/run.sh`, data: '#!/bin/sh\necho demo\n', mode: 0o100755 },
  { path: `${wrapper('skills', SHA1)}/skills/demo/assets/logo.bin`, data: Buffer.from([0, 1, 2, 255, 0]) },
]);
const zipV2 = await makeZip([
  { path: `${wrapper('skills-v2', SHA2)}/skills/demo/SKILL.md`, data: skillMd('v2') },
  { path: `${wrapper('skills-v2', SHA2)}/skills/demo/notes.txt`, data: 'notes v2\n' },
]);
const agentZip = await makeZip([
  {
    path: `${wrapper('agents', SHA3)}/agents/helper.md`,
    data: '---\ndescription: GitHub helper agent\nmode: subagent\n---\nHelpful agent body.\n',
  },
]);
const multiZip = await makeZip([
  { path: `${wrapper('multi', SHA4)}/skills/alpha/SKILL.md`, data: '---\nname: alpha-skill\ndescription: Alpha\n---\nAlpha\n' },
  { path: `${wrapper('multi', SHA4)}/skills/beta/SKILL.md`, data: '---\nname: beta-skill\ndescription: Beta\n---\nBeta\n' },
  {
    path: `${wrapper('multi', SHA4)}/agents/helper.md`,
    data: '---\ndescription: Multi agent\nmode: subagent\n---\nAgent body\n',
  },
]);

const repoInfo = {
  'fixture/skills': { sha: SHA1, zip: zipV1 },
  'fixture/skills-v2': { sha: SHA2, zip: zipV2 },
  'fixture/agents': { sha: SHA3, zip: agentZip },
  'fixture/multi': { sha: SHA4, zip: multiZip },
};
const fixtureTransport = {
  async fetch(url) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'api.github.com') {
      return { status: 404, headers: {}, body: Buffer.from('{}') };
    }
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts[0] === 'repos' && parts[1] === 'fixture' && parts[2] && parts.length === 3) {
      if (repoInfo[`fixture/${parts[2]}`]) {
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ default_branch: 'main' })) };
      }
      return { status: 404, headers: {}, body: Buffer.from(JSON.stringify({ message: 'Not Found' })) };
    }
    if (parts[0] === 'repos' && parts[1] === 'fixture' && parts[2] && parts[3] === 'commits' && parts.length === 5) {
      const repo = repoInfo[`fixture/${parts[2]}`];
      const ref = decodeURIComponent(parts[4]);
      if (repo && ref === 'main') {
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ sha: repo.sha })) };
      }
      return { status: 422, headers: {}, body: Buffer.from(JSON.stringify({ message: 'No commit' })) };
    }
    if (parts[0] === 'repos' && parts[1] === 'fixture' && parts[2] && parts[3] === 'zipball' && parts.length === 5) {
      const repo = repoInfo[`fixture/${parts[2]}`];
      if (repo && parts[4] === repo.sha) {
        return { status: 200, headers: {}, body: repo.zip };
      }
      return { status: 404, headers: {}, body: Buffer.from('{}') };
    }
    return { status: 404, headers: {}, body: Buffer.from('{}') };
  },
};

const { createServices } = await import('../packages/server/dist/services.js');
const { GitHubImporter } = await import('../packages/server/dist/github-import.js');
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
const services = createServices(dataDir, config);
services.githubImporter = new GitHubImporter(services.library, services.skills, services.blobs, services.ingestor, {
  transport: fixtureTransport,
});
const app = await buildApp({ config, dataDir, acquireLock: true, logger: false, services });
await app.listen({ port, host: '127.0.0.1' });
process.stdout.write(`E2E server listening on ${port}\n`);

async function shutdown() {
  await app.close().catch(() => undefined);
  services.close();
  try {
    rmSync(workspace, { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
