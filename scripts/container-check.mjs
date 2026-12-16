#!/usr/bin/env node
/**
 * Container smoke test: builds the production image and checks /api/health.
 * Reports a real skip only when Docker is unavailable in the environment.
 */
import { spawnSync } from 'node:child_process';

function dockerAvailable() {
  const result = spawnSync('docker', ['info'], { stdio: 'ignore' });
  return result.status === 0;
}

if (!dockerAvailable()) {
  console.log('SKIP: Docker is not available in this environment; container smoke test not run.');
  process.exit(0);
}

const image = `changent-smoke-${process.pid}`;
const run = (args, options = {}) => spawnSync('docker', args, { stdio: 'inherit', ...options });

let status = 0;
try {
  if (run(['build', '-t', image, '.']).status !== 0) throw new Error('docker build failed');
  if (run(['rm', '-f', `${image}-ctr`]).status !== 0) throw new Error('docker rm failed');
  if (
    run([
      'run', '-d', '--name', `${image}-ctr`,
      '-p', '127.0.0.1:3199:3000',
      '--read-only', '--tmpfs', '/tmp',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      image,
    ]).status !== 0
  ) {
    throw new Error('docker run failed');
  }
  let ok = false;
  for (let i = 0; i < 30; i += 1) {
    const probe = spawnSync('curl', ['-fsS', 'http://127.0.0.1:3199/api/health'], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.includes('"status":"ok"')) {
      ok = true;
      break;
    }
    spawnSync('sleep', ['0.5']);
  }
  if (!ok) throw new Error('container health check did not succeed');
  console.log('Container smoke test passed.');
} catch (error) {
  console.error(String(error));
  status = 1;
} finally {
  run(['rm', '-f', `${image}-ctr`]);
  run(['rmi', '-f', image]);
}
process.exit(status);
