#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const outDir = resolve(process.argv[2] ?? join(process.cwd(), 'release'));
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const archive = join(outDir, `changent-v${version}.tar.gz`);
const checksumFile = join(outDir, `changent-v${version}.tar.gz.sha256`);
if (!existsSync(archive) || !existsSync(checksumFile)) throw new Error('Release archive or checksum missing');
const expected = readFileSync(checksumFile, 'utf8').trim().split(/\s+/)[0];
const actual = createHash('sha256').update(readFileSync(archive)).digest('hex');
if (expected !== actual) throw new Error('Checksum mismatch');
const list = spawnSync('tar', ['-tzf', archive], { encoding: 'utf8' });
if (list.status !== 0) throw new Error('tar list failed');
const entries = list.stdout.split('\n').filter(Boolean).map((e) => e.replace(/^\.\//, ''));
for (const required of ['README.md', 'LICENSE', 'Makefile', 'package.json', 'packages/server/src/index.ts', 'web/next-app/src/app/page.tsx', 'web/next-app/prod.Dockerfile', 'docs/operator.md', 'tools/access/core.py']) {
  if (!entries.includes(required)) throw new Error(`Archive missing required file ${required}`);
}
for (const entry of entries) {
  const parts = entry.split('/');
  for (const forbidden of ['.git', 'node_modules', '.next', 'data', '.secrets', 'generated', 'release', 'coverage', 'playwright-report', 'test-results']) {
    if (parts.includes(forbidden)) throw new Error(`Archive contains forbidden path ${entry}`);
  }
  if (/(^|\/)\.env(\.|$)/.test(entry) && !entry.endsWith('.env.example')) throw new Error(`Archive contains secret env file ${entry}`);
  if (/(^|\/)(access\.json|docker-compose\.yaml|runtime-access\.json|master\.key)$/.test(entry)) throw new Error(`Archive contains runtime artifact ${entry}`);
  if (/\.sqlite3(-wal|-shm)?$/.test(entry)) throw new Error(`Archive contains database ${entry}`);
}
const extract = spawnSync('tar', ['-xzf', archive, '-O', './package.json'], { encoding: 'utf8' });
if (extract.status !== 0) throw new Error('Unable to read package.json from archive');
console.log(`Release archive verification passed (${entries.length} entries, SHA-256 ${actual.slice(0, 12)}…).`);
