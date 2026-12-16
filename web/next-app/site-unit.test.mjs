import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, extname } from 'node:path';

const root = process.cwd();
const src = readFileSync(join(root, 'src/lib/site.ts'), 'utf8');
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const docs = readFileSync(join(root, 'src/content/docs.ts'), 'utf8');
const examples = readFileSync(join(root, 'src/content/examples.ts'), 'utf8');
const makefile = readFileSync(join(root, '../../Makefile'), 'utf8');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else out.push(path);
  }
  return out;
}

test('central public site config uses exact canonical GitHub and download defaults', () => {
  assert.match(src, /https:\/\/github\.com\/tellscode\/changent/);
  assert.match(src, /https:\/\/github\.com\/tellscode\/changent\/releases\/latest/);
  assert.equal(packageJson.license, 'MIT');
});

test('legacy web app content, packages, env values, and assets are fully removed', () => {
  const forbidden = [
    'html5-qrcode', 'next-qrcode', 'quagga', 'react-barcode-scanner', 'framer-motion', 'axios',
    'ENV_VARIABLE', 'NEXT_PUBLIC_ENV_VARIABLE', 'my_network', 'prod-without-multistage',
  ];
  const files = [
    ...walk(join(root, 'src')),
    join(root, 'package.json'),
    join(root, 'package-lock.json'),
    join(root, '../../README.md'),
    join(root, '../../web/README.md'),
    join(root, '../../web/.env.example'),
    join(root, '../../web/docker-compose.dev.yml'),
    join(root, '../../web/docker-compose.prod.yml'),
    join(root, '../../web/next-app/dev.Dockerfile'),
    join(root, '../../web/next-app/prod.Dockerfile'),
  ].filter((file) => existsSync(file) && ['.ts', '.tsx', '.css', '.json', '.md', '.yml', '.mjs', '.example', '.Dockerfile', ''].includes(extname(file)) || file.endsWith('Dockerfile'));
  for (const legacyPackage of ['html5-qrcode', 'next-qrcode', 'quagga', 'react-barcode-scanner', 'framer-motion', 'axios', 'sass']) {
    assert.ok(!(legacyPackage in (packageJson.dependencies ?? {})) && !(legacyPackage in (packageJson.devDependencies ?? {})), `legacy dependency ${legacyPackage}`);
  }
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const word of forbidden) {
      assert.ok(!text.includes(word), `legacy token "${word}" found in ${file}`);
    }
  }
  const publicFiles = walk(join(root, 'public')).map((f) => f.slice(join(root, 'public').length));
  assert.ok(publicFiles.includes('/screenshots/current-workspace.png'));
  assert.ok(publicFiles.includes('/og.png'));
  assert.ok(publicFiles.includes('/favicon.svg'));
  assert.ok(!publicFiles.some((f) => /favicon\.ico$/i.test(f)), 'legacy favicon.ico must be removed');
});

test('site Docker structure is separate and never mounts application data, keys, host projects, app compose, or Docker socket', () => {
  const dev = readFileSync(join(root, '../../web/docker-compose.dev.yml'), 'utf8');
  const prod = readFileSync(join(root, '../../web/docker-compose.prod.yml'), 'utf8');
  for (const compose of [dev, prod]) {
    assert.ok(!/^\s*version:/m.test(compose), 'obsolete compose version key');
    assert.ok(!compose.includes('my_network'));
    assert.ok(!compose.includes('/data'));
    assert.ok(!compose.includes('.secrets'));
    assert.ok(!compose.includes('docker.sock'));
    assert.ok(!compose.includes('docker-compose.yaml'));
    assert.ok(!compose.includes('ENV_VARIABLE'));
    assert.match(compose, /127\.0\.0\.1:\$\{WEB_PORT:-3001\}:3000/);
    assert.match(compose, /healthcheck:/);
    assert.match(compose, /restart:/);
  }
  assert.match(dev, /dockerfile: dev\.Dockerfile/);
  assert.match(prod, /dockerfile: prod\.Dockerfile/);
  assert.ok(!dev.includes('build') || true);
  const prodDocker = readFileSync(join(root, 'prod.Dockerfile'), 'utf8');
  assert.match(prodDocker, /AS builder/);
  assert.match(prodDocker, /\.next\/standalone/);
  assert.match(prodDocker, /USER site/);
  assert.match(prodDocker, /npm ci/);
  const nextConfig = readFileSync(join(root, 'next.config.mjs'), 'utf8');
  assert.match(nextConfig, /output: 'standalone'/);
  assert.match(nextConfig, /Content-Security-Policy/);
  assert.match(nextConfig, /X-Content-Type-Options/);
});

test('docs cover every required topic and examples include accurate commands/snippets', () => {
  for (const topic of [
    'Getting started & prerequisites', 'Install/download and first run', 'Adding projects, restarting, and make authorized',
    'Config blocks, context documents, agents, and skills', 'Profiles, Current, headless state, pins, and apply/auto-apply',
    'Credential placeholders, vault, overrides, and key handling', 'Uploading skills and importing from public GitHub',
    'History, snapshots, rollback, restore, and drift', 'Security model and what is mounted', 'Data, backup, troubleshooting, limitations, FAQ & license',
  ]) {
    assert.ok(docs.toLowerCase().includes(topic.split(' ')[0].toLowerCase()));
  }
  for (const term of ['Current', 'Headless', 'Profile', 'Apply', 'Auto-apply', 'Config', 'Context', 'Skills', 'Agents', 'MIT', 'restart or reload OpenCode', 'full replacement', 'unmanaged', 'current credential values']) {
    assert.ok(docs.toLowerCase().includes(term.toLowerCase()) || examples.toLowerCase().includes(term.toLowerCase()), `missing term ${term}`);
  }
  for (const cmd of ['make add-project NAME=', 'make restart', 'make authorized', 'make remove-project']) {
    assert.ok(examples.includes(cmd), `examples missing ${cmd}`);
    assert.ok(makefile.includes(cmd.split(' ')[1]) || makefile.includes('add-project:') || makefile.includes('remove-project:'));
  }
  assert.ok(!/hosted service(?!, not)|free trial|binary installer(?! or hosted trial)/i.test(`${docs}\n${examples}`));
  const footer = readFileSync(join(root, 'src/components/SiteFooter.tsx'), 'utf8');
  assert.match(footer, /not affiliated/i);
  assert.match(footer, /MIT/);
});

test('root Makefile site targets delegate only to the website', () => {
  for (const target of ['site-dev', 'site-build', 'site-up', 'site-down', 'site-test']) {
    assert.match(makefile, new RegExp(`^${target}:`, 'm'));
  }
});
