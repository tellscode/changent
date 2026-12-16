#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
const docker = spawnSync('docker', ['info'], { stdio: 'ignore' });
if (docker.status !== 0) {
  console.log('SKIP: Docker is not available in this environment; site container dev/prod smoke not run.');
  process.exit(0);
}
for (const [file, port] of [['web/docker-compose.dev.yml', '3091'], ['web/docker-compose.prod.yml', '3092']]) {
  const env = { ...process.env, WEB_PORT: port };
  let r = spawnSync('docker', ['compose', '-f', file, 'up', '--build', '-d'], { env, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
  let ok = false;
  for (let i = 0; i < 60; i += 1) {
    const probe = spawnSync('curl', ['-fsS', `http://127.0.0.1:${port}/`], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.includes('Changent')) { ok = true; break; }
    spawnSync('sleep', ['0.5']);
  }
  spawnSync('docker', ['compose', '-f', file, 'down'], { env, stdio: 'inherit' });
  if (!ok) { console.error(`Site smoke failed for ${file}`); process.exit(1); }
}
console.log('Site container dev/prod smoke passed.');
