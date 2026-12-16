#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(process.cwd());
const args = process.argv.slice(2);
let outDir = join(root, 'release');
let version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--out') outDir = resolve(args[++i]);
  else if (args[i] === '--version') version = args[++i];
}
const allowRoots = [
  'README.md', 'LICENSE', 'Makefile', '.gitignore', 'package.json', 'package-lock.json', 'tsconfig.base.json',
  'eslint.config.mjs', 'Dockerfile', '.dockerignore', 'playwright.config.ts', '.github',
  'packages', 'tools', 'scripts', 'docs', 'e2e', 'web',
];
const forbiddenNames = new Set(['node_modules', '.next', 'dist', 'coverage', 'test-results', 'playwright-report', '.git', 'data', '.secrets', 'generated', 'release', 'releases', '.opencode', 'access.json', 'docker-compose.yaml', 'runtime-access.json', 'next-env.d.ts']);
const forbiddenFilePatterns = [/^\.env$/, /^\.env\.(?!example$)/, /\.sqlite3(-wal|-shm)?$/, /\.tsbuildinfo$/, /\.log$/];
const files = [];
function addPath(absPath) {
  const rel = relative(root, absPath).split('\\').join('/');
  const parts = rel.split('/');
  if (parts.some((part) => forbiddenNames.has(part))) return;
  const base = parts[parts.length - 1];
  if (forbiddenFilePatterns.some((re) => re.test(base))) return;
  if (base === '.env.example' || base === 'env.example') files.push(rel);
  else files.push(rel);
}
function walk(absDir) {
  const name = absDir.split('/').pop();
  if (forbiddenNames.has(name)) return;
  for (const entry of readdirSync(absDir).sort()) {
    const abs = join(absDir, entry);
    const st = statSync(abs);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walk(abs);
    else if (!forbiddenFilePatterns.some((re) => re.test(entry))) files.push(relative(root, abs).split('\\').join('/'));
  }
}
for (const item of allowRoots) {
  const abs = join(root, item);
  if (!existsSync(abs)) continue;
  const st = statSync(abs);
  if (st.isDirectory()) walk(abs);
  else addPath(abs);
}
files.sort();
mkdirSync(outDir, { recursive: true });
const stage = join(outDir, `.stage-${process.pid}`);
mkdirSync(stage, { recursive: true });
for (const rel of files) {
  const dest = join(stage, rel);
  mkdirSync(join(dest, '..'), { recursive: true });
  writeFileSync(dest, readFileSync(join(root, rel)));
}
const archive = join(outDir, `changent-v${version}.tar.gz`);
const tar = spawnSync('tar', ['-czf', archive, '-C', stage, '.'], { encoding: 'utf8' });
if (tar.status !== 0) throw new Error(`tar failed: ${tar.stderr}`);
spawnSync('rm', ['-rf', stage]);
chmodSync(archive, 0o644);
const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
const checksum = join(outDir, `changent-v${version}.tar.gz.sha256`);
writeFileSync(checksum, `${digest}  changent-v${version}.tar.gz\n`);
console.log(`Built ${archive} (${files.length} files) and ${checksum}`);
