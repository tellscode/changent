#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const features = JSON.parse(readFileSync('_plans/features.json', 'utf8'));
const progress = readFileSync('_plans/progress.md', 'utf8');
const ids = new Set();
const byId = new Map();
for (const f of features.features) {
  if (ids.has(f.id)) throw new Error(`Duplicate feature ID ${f.id}`);
  ids.add(f.id);
  byId.set(f.id, f);
  if (!['todo', 'in_progress', 'blocked', 'done'].includes(f.status)) throw new Error(`Invalid status ${f.status}`);
}
for (const f of features.features) {
  for (const dep of f.depends_on) {
    if (!byId.has(dep)) throw new Error(`Unknown dependency ${dep}`);
    if (byId.get(dep).status !== 'done') throw new Error(`${f.id} depends on incomplete ${dep}`);
  }
  if (f.id !== 'F-052' && f.status !== 'done') throw new Error(`${f.id} is ${f.status}`);
}
const done = features.features.filter((f) => f.status === 'done').length;
const phaseCounts = new Map();
for (const f of features.features) {
  phaseCounts.set(f.phase, (phaseCounts.get(f.phase) ?? 0) + (f.status === 'done' ? 1 : 0));
}
for (const phase of features.phases) {
  const row = progress.match(new RegExp(`^\\| ${phase.id} \\| ${phase.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\| (\\d+) \\| (\\d+) \\|$`, 'm'));
  if (!row) throw new Error(`Progress table missing phase ${phase.id}`);
  if (Number(row[1]) !== phaseCounts.get(phase.id)) throw new Error(`Phase ${phase.id} count mismatch progress vs features.json`);
}
if (!progress.includes(`**${done} / 35 features done**`)) throw new Error('Progress overall count mismatch');
if (progress.includes('## Blocked\n\n- ')) throw new Error('Open blocker exists');
if (!features.features.every((f) => f.id === 'F-052' || f.status === 'done')) throw new Error('Incomplete feature remains');

const gitTags = spawnSync('git', ['tag'], { encoding: 'utf8' }).stdout.trim();
if (gitTags) throw new Error(`Tags must not be created/pushed in unattended run: ${gitTags}`);
const log = spawnSync('git', ['log', '--oneline'], { encoding: 'utf8' }).stdout;
for (const need of ['feat(web): launch Changent promotional site', 'chore(release): add MIT license', 'test: close e2e security', 'feat(web): add history rollback']) {
  if (!log.includes(need)) throw new Error(`Missing completion commit for ${need}`);
}
const license = readFileSync('LICENSE', 'utf8');
if (!license.includes('MIT License') || !license.includes('Copyright (c) 2026 Changent contributors')) throw new Error('LICENSE invalid');
for (const p of ['package.json', 'packages/shared/package.json', 'packages/server/package.json', 'packages/web/package.json', 'web/next-app/package.json']) {
  if (JSON.parse(readFileSync(p, 'utf8')).license !== 'MIT') throw new Error(`${p} not MIT`);
}
const site = readFileSync('web/next-app/src/lib/site.ts', 'utf8');
if (!site.includes('https://github.com/tellscode/changent') || !site.includes('https://github.com/tellscode/changent/releases/latest')) throw new Error('Site URLs drifted');
if (!existsSync('web/next-app/public/screenshots/current-workspace.png')) throw new Error('Real app screenshot missing');
if (!existsSync('web/next-app/public/og.png') || !existsSync('web/next-app/public/favicon.svg')) throw new Error('Discovery assets missing');
for (const legacy of ['html5-qrcode', 'next-qrcode', 'quagga', 'react-barcode-scanner', 'framer-motion', 'my_network', 'ENV_VARIABLE']) {
  if (JSON.stringify(JSON.parse(readFileSync('web/next-app/package.json', 'utf8'))).includes(legacy)) throw new Error(`Legacy dependency ${legacy}`);
  if (readFileSync('web/next-app/package-lock.json', 'utf8').includes(`node_modules/${legacy}`)) throw new Error(`Legacy lock entry ${legacy}`);
}
const docs = readFileSync('web/next-app/src/content/docs.ts', 'utf8');
for (const topic of ['getting-started', 'install-and-first-run', 'projects-and-access', 'config-context-agents-skills', 'profiles-current-apply', 'secrets', 'uploads-and-github-imports', 'history-rollback-drift', 'security-model', 'data-backup-troubleshooting']) {
  if (!docs.includes(`slug: '${topic}'`)) throw new Error(`Missing docs slug ${topic}`);
}
// Mount contract generation audit in a temporary workspace
const tmp = spawnSync('mktemp', ['-d'], { encoding: 'utf8' }).stdout.trim();
const project = join(tmp, 'demo');
spawnSync('mkdir', ['-p', project]);
const out = spawnSync('python3', ['tools/access/cli.py', '--root', tmp, 'init'], { encoding: 'utf8' });
if (out.status !== 0) throw new Error(`access init failed: ${out.stderr}`);
const add = spawnSync('python3', ['tools/access/cli.py', '--root', tmp, 'add-project', '--name', 'demo', '--path', project], { encoding: 'utf8' });
if (add.status !== 0) throw new Error(`access add failed: ${add.stderr}`);
const compose = readFileSync(join(tmp, 'docker-compose.yaml'), 'utf8');
for (const required of ['./data:/data:rw', './generated/runtime-access.json:/app/config/access.json:ro', 'file: ./.secrets/master.key', 'read_only: true', 'no-new-privileges:true', 'cap_drop:', '127.0.0.1:${CHANGENT_PORT:-3000}:3000', '/targets/']) {
  if (!compose.includes(required)) throw new Error(`Generated compose missing ${required}`);
}
if (compose.includes('docker.sock')) throw new Error('Compose mounts Docker socket');
spawnSync('rm', ['-rf', tmp]);
const siteFiles = [];
const walk = (dir) => { for (const name of readdirSync(dir)) { if (name === 'node_modules' || name === '.next') continue; const p = join(dir, name); if (statSync(p).isDirectory()) walk(p); else siteFiles.push(p); } };
walk('web/next-app/src');
walk('web/next-app/public');
for (const file of siteFiles) {
  if (!/\.(tsx?|css|svg|png|mjs)$/.test(file)) continue;
  if (/\.(png)$/.test(file)) continue;
  const text = readFileSync(file, 'utf8');
  for (const forbidden of ['html5-qrcode', 'quagga', 'react-barcode-scanner', 'my_network']) {
    if (text.includes(forbidden)) throw new Error(`Legacy token ${forbidden} in ${file}`);
  }
}
console.log(`Final audit checks passed: ${done}/35 done, dependencies complete, counts consistent, no tags, license/URLs/docs/mounts/site assets verified.`);
