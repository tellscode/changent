#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const license = readFileSync('LICENSE', 'utf8');
if (!license.includes('MIT License') || !license.includes('Copyright (c) 2026 Changent contributors')) throw new Error('LICENSE text/copyright incorrect');
for (const file of ['package.json', 'packages/shared/package.json', 'packages/server/package.json', 'packages/web/package.json', 'web/next-app/package.json']) {
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  if (pkg.license !== 'MIT') throw new Error(`${file} is missing license: MIT`);
}
const readme = readFileSync('README.md', 'utf8');
for (const exact of ['https://github.com/tellscode/changent', 'https://github.com/tellscode/changent/releases/latest', 'MIT', 'LICENSE']) {
  if (!readme.includes(exact)) throw new Error(`README missing ${exact}`);
}
const siteConfig = readFileSync('web/next-app/src/lib/site.ts', 'utf8');
if (!siteConfig.includes('https://github.com/tellscode/changent') || !siteConfig.includes('https://github.com/tellscode/changent/releases/latest')) throw new Error('Site config URLs drifted');
const workflow = readFileSync('.github/workflows/release.yml', 'utf8');
if (!/tags:\s*\n\s*-\s*'v\*'/.test(workflow) || !workflow.includes('gh release upload') || !workflow.includes('npm run test:coverage')) throw new Error('Release workflow incomplete');
const releaseDoc = readFileSync('docs/release.md', 'utf8');
if (!releaseDoc.includes('git tag -a v1.0.0') || !releaseDoc.includes('releases/latest')) throw new Error('Release checklist incomplete');
for (const forbidden of ['data/', '.secrets', 'access.json', 'node_modules']) {
  const extracted = spawnSync('tar', ['-tzf', '/tmp/opencode/changent-release-dry-run/changent-v1.0.0.tar.gz'], { encoding: 'utf8' });
  if (extracted.stdout.split('\n').some((line) => line.split('/').includes(forbidden.replace(/\/$/, '')))) throw new Error(`Archive includes forbidden ${forbidden}`);
}
console.log('License, public URLs, release workflow, checklist, and archive checks passed.');
