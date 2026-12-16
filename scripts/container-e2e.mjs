#!/usr/bin/env node
/**
 * Real-container E2E, security, recovery, and persistence matrix (F-050).
 * Reports a real skip only when Docker is unavailable in the environment.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const dockerInfo = spawnSync('docker', ['info'], { stdio: 'ignore' });
if (dockerInfo.status !== 0) {
  console.log('SKIP: Docker is not available in this environment; container E2E matrix not run.');
  process.exit(0);
}

const port = 3180 + (process.pid % 100);
const base = `http://127.0.0.1:${port}`;
const workspace = mkdtempSync(join(tmpdir(), 'changent-container-e2e-'));
const hostA = join(workspace, 'host-a');
const hostB = join(workspace, 'host-b');
mkdirSync(hostA, { recursive: true });
mkdirSync(hostB, { recursive: true });
for (const item of ['package.json', 'package-lock.json', 'tsconfig.base.json', 'Dockerfile', '.dockerignore', 'Makefile', 'packages', 'tools', 'LICENSE', 'README.md']) {
  const src = join(repoRoot, item);
  if (existsSync(src)) cpSync(src, join(workspace, item), { recursive: true });
}
const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
const gid = typeof process.getgid === 'function' ? process.getgid() : 1000;
const env = { ...process.env, CHANGENT_PORT: String(port), APP_UID: String(uid), APP_GID: String(gid) };

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: workspace,
    env,
    encoding: 'utf8',
    ...options,
  });
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
async function waitFor(check, label, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // retry
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
function rawZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const data = Buffer.from(entry.data);
    const crc = (() => {
      let c = 0xffffffff;
      for (const b of data) {
        c ^= b;
        for (let i = 0; i < 8; i += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
      }
      return (c ^ 0xffffffff) >>> 0;
    })();
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

let exitCode = 0;
try {
  run('make', ['init']);
  run('make', ['add-project', 'NAME=alpha', `PATH=${hostA}`]);
  run('make', ['add-project', 'NAME=beta', `PATH=${hostB}`]);
  const before = run('make', ['authorized']).stdout;
  assert(/restart required|not running/.test(before), 'authorized must report restart required before recreation');
  run('make', ['restart'], { timeout: 600000 });
  await waitFor(async () => (await fetch(`${base}/api/health`)).ok, 'container health');
  const authorized = run('make', ['authorized']).stdout;
  assert(/in sync/.test(authorized), `authorized should be in sync: ${authorized}`);
  assert(!authorized.toLowerCase().includes(readFileSync(join(workspace, '.secrets', 'master.key'), 'hex')), 'authorized must not print key');

  const inspect = JSON.parse(run('docker', ['inspect', 'changent-app']).stdout)[0];
  assert(inspect.HostConfig.ReadonlyRootfs === true, 'root filesystem must be read-only');
  assert((inspect.HostConfig.CapDrop ?? []).some((c) => String(c).toUpperCase() === 'ALL'), 'all capabilities dropped');
  assert((inspect.HostConfig.SecurityOpt ?? []).some((s) => String(s).includes('no-new-privileges')), 'no-new-privileges required');
  assert(String(inspect.Config.User) === `${uid}:${gid}`, `container user should be host UID/GID, got ${inspect.Config.User}`);
  const destinations = new Set((inspect.Mounts ?? []).map((m) => m.Destination));
  for (const expected of ['/data', '/app/config/access.json', '/run/secrets/app_master_key']) {
    assert(destinations.has(expected), `missing mount ${expected}`);
  }
  assert(!destinations.has('/var/run/docker.sock'), 'docker socket must not be mounted');
  const mountsJson = JSON.stringify(inspect.Mounts);
  assert(mountsJson.includes('/targets/') && mountsJson.includes('.opencode'), 'project targets mounted');
  const manifest = JSON.parse(readFileSync(join(workspace, 'access.json'), 'utf8'));
  for (const project of manifest.projects) {
    assert(destinations.has(project.containerTargetPath), `missing project mount ${project.containerTargetPath}`);
  }

  const bootstrap = await (await fetch(`${base}/api/bootstrap`)).json();
  const csrf = bootstrap.csrfToken;
  const bodies = [];
  async function api(method, path, body, headers = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'x-changent-csrf': csrf, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    bodies.push(text);
    return { status: res.status, body: text ? JSON.parse(text) : {} };
  }
  function rawRequest(method, path, headers = {}) {
    return new Promise((resolvePromise, rejectPromise) => {
      const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        res.resume();
        res.on('end', () => resolvePromise(res.statusCode ?? 0));
      });
      req.on('error', rejectPromise);
      req.end();
    });
  }
  assert((await rawRequest('GET', '/api/health', { Host: 'evil.example' })) === 403, 'unknown Host must be rejected');
  assert((await rawRequest('POST', '/api/secrets', { Host: `127.0.0.1:${port}`, Origin: 'http://evil.example', 'content-type': 'application/json' })) === 403, 'cross-origin rejected');
  assert((await rawRequest('POST', '/api/secrets', { Host: `127.0.0.1:${port}`, 'content-type': 'application/json' })) === 403, 'missing CSRF rejected');

  const sentinel = `SENTINEL-CONTAINER-${randomBytes(8).toString('hex')}`;
  const secret = await api('POST', '/api/secrets', { name: 'E2E_KEY', value: sentinel, scope: 'global' });
  assert(secret.status === 201 && !JSON.stringify(secret.body).includes(sentinel), 'secret must be write-only');
  const unmanagedPath = join(hostA, '.opencode', 'keep-unmanaged.txt');
  writeFileSync(unmanagedPath, 'keep me');
  const cfg = await api('POST', '/api/items', {
    category: 'config', slug: 'e2e-config', displayName: 'E2E Config', configKey: 'provider', value: { token: '{{secret:E2E_KEY}}' },
  });
  const ctx = await api('POST', '/api/items', {
    category: 'context', slug: 'e2e-context', displayName: 'E2E Context', body: 'Use {{secret:E2E_KEY}}',
  });
  const alphaId = manifest.projects.find((p) => p.slug === 'alpha').id;
  let alpha = await api('GET', `/api/projects/${alphaId}`);
  alpha = (await api('POST', `/api/projects/${alphaId}/current/toggle`, { expectedToken: alpha.body.token, itemId: cfg.body.id, enabled: true })).body;
  await api('POST', `/api/projects/${alphaId}/current/toggle`, { expectedToken: alpha.token, itemId: ctx.body.id, enabled: true });
  const apply = await api('POST', `/api/projects/${alphaId}/apply`, {}, { 'Idempotency-Key': 'container-apply-1' });
  assert(apply.status === 200, 'manual apply should succeed');
  const snap1Id = apply.body.snapshot.id;
  assert(readFileSync(join(hostA, '.opencode', 'opencode.json'), 'utf8').includes(sentinel), 'live config should contain resolved secret');
  assert(readFileSync(unmanagedPath, 'utf8') === 'keep me', 'unmanaged file preserved');
  assert(!bodies.join('\n').includes(sentinel), 'API responses must not leak secret value');

  const itemUpdate = await api('PATCH', `/api/items/${ctx.body.id}`, {
    expectedToken: (await api('GET', `/api/items/${ctx.body.id}`)).body.token,
    body: 'Updated {{secret:E2E_KEY}}',
  });
  assert(itemUpdate.status === 200, 'item edit creates version');
  await api('POST', `/api/projects/${alphaId}/apply`, {}, { 'Idempotency-Key': 'container-apply-2' });
  const profile = await api('POST', '/api/profiles', { name: 'Container Profile' });
  await api('POST', `/api/profiles/${profile.body.id}/items`, { expectedToken: profile.body.token, itemId: cfg.body.id, enabled: true });
  const profileApply = await api('POST', `/api/projects/${alphaId}/profile-apply/${profile.body.id}`, { confirmReplace: true }, { 'Idempotency-Key': 'container-profile-apply' });
  assert(profileApply.status === 200 && profileApply.body.snapshot.trigger === 'profile', 'profile apply succeeds');
  const alphaAuto = await api('POST', `/api/projects/${alphaId}/auto-apply`, { expectedToken: (await api('GET', `/api/projects/${alphaId}`)).body.token, autoApply: true });
  assert(alphaAuto.status === 200, 'auto-apply toggles');
  // Skill upload (folder/zip import) through same sanitizer
  const zip = rawZip([
    { path: 'SKILL.md', data: '---\nname: e2e-skill\ndescription: Container E2E\n---\nSkill body\n' },
    { path: 'notes.txt', data: 'notes\n' },
  ]);
  const form = new FormData();
  form.append('slug', 'e2e-skill');
  form.append('displayName', 'E2E Skill');
  form.append('file', new Blob([zip], { type: 'application/zip' }), 'e2e-skill.zip');
  const upload = await fetch(`${base}/api/items/upload-skill`, { method: 'POST', headers: { 'x-changent-csrf': csrf }, body: form });
  assert(upload.status === 201, 'skill upload should succeed');
  const badForm = new FormData();
  badForm.append('slug', 'evil-skill');
  badForm.append('displayName', 'Evil');
  badForm.append('file', new Blob([rawZip([{ path: '../escape.txt', data: 'evil' }])], { type: 'application/zip' }), 'evil.zip');
  const badUpload = await fetch(`${base}/api/items/upload-skill`, { method: 'POST', headers: { 'x-changent-csrf': csrf }, body: badForm });
  assert(badUpload.status === 400, 'malicious archive should be rejected');
  // Drift detection and overwrite resolution
  writeFileSync(join(hostA, '.opencode', 'context', 'e2e-context.md'), 'external edit');
  const drift = await api('GET', `/api/projects/${alphaId}/drift`);
  assert(drift.body.drifted === true, 'drift detected');
  const resolved = await api('POST', `/api/projects/${alphaId}/drift/resolve`, { action: 'overwrite', paths: drift.body.paths }, { 'Idempotency-Key': 'container-drift-resolve' });
  assert(resolved.status === 200 && readFileSync(join(hostA, '.opencode', 'context', 'e2e-context.md'), 'utf8') === 'Updated ' + sentinel, 'drift overwritten with desired state');
  // Rollback to first snapshot pins historical versions
  const restore = await api('POST', `/api/projects/${alphaId}/restore`, { snapshotId: snap1Id }, { 'Idempotency-Key': 'container-restore' });
  assert(restore.status === 200 && restore.body.pinnedRefs.length >= 2, 'project rollback succeeds with pins');
  // Item restore + profile restore
  const versions = await api('GET', `/api/items/${ctx.body.id}/versions`);
  const oldVersion = versions.body.versions[versions.body.versions.length - 1];
  const itemRestore = await api('POST', `/api/items/${ctx.body.id}/restore`, { expectedToken: (await api('GET', `/api/items/${ctx.body.id}`)).body.token, versionId: oldVersion.id });
  assert(itemRestore.status === 200 && itemRestore.body.latestVersionNumber > 2, 'item restore appends version');
  const profileHistory = await api('GET', `/api/profiles/${profile.body.id}/history`);
  const oldProfileRev = profileHistory.body.items[profileHistory.body.items.length - 1];
  const profileRestore = await api('POST', `/api/profiles/${profile.body.id}/restore`, { expectedToken: (await api('GET', `/api/profiles/${profile.body.id}?view=false`)).body.token, revisionId: oldProfileRev.id });
  assert(profileRestore.status === 200, 'profile restore appends revision');
  // Persistence across container recreation
  run('make', ['restart'], { timeout: 600000 });
  await waitFor(async () => (await fetch(`${base}/api/health`)).ok, 'health after recreation');
  const itemsAfter = await api('GET', '/api/items?includeArchived=true');
  assert(itemsAfter.body.items.length >= 3, 'state persists across recreation');
  const snapshotsAfter = await api('GET', `/api/projects/${alphaId}/snapshots`);
  assert(snapshotsAfter.body.total >= 3, 'history persists across recreation');
  // Removing authorization requires restart and preserves host files and application data
  run('make', ['remove-project', 'NAME=beta']);
  assert(/restart required/.test(run('make', ['authorized']).stdout), 'removal reports restart required');
  run('make', ['restart'], { timeout: 600000 });
  await waitFor(async () => (await fetch(`${base}/api/health`)).ok, 'health after removal restart');
  const inspectAfter = JSON.parse(run('docker', ['inspect', 'changent-app']).stdout)[0];
  const betaId = manifest.projects.find((p) => p.slug === 'beta').id;
  assert(!(inspectAfter.Mounts ?? []).some((m) => m.Destination === `/targets/${betaId}/.opencode`), 'removed target no longer mounted');
  assert(existsSync(join(hostB, '.opencode')), 'removed project host folder and files remain on disk');
  const projectsAfter = await api('GET', '/api/projects');
  assert(!projectsAfter.body.projects.some((p) => p.id === betaId), 'removed project no longer visible');
  run('make', ['stop']);
  assert(existsSync(join(workspace, '.secrets', 'master.key')) && existsSync(join(workspace, 'data', 'changent.sqlite3')), 'stop keeps data and key');
  console.log('Container E2E, security, recovery, and persistence matrix passed.');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  exitCode = 1;
} finally {
  try {
    spawnSync('docker', ['compose', 'down'], { cwd: workspace, env, stdio: 'ignore' });
  } catch {
    // ignore cleanup
  }
  rmSync(workspace, { recursive: true, force: true });
}
process.exit(exitCode);
