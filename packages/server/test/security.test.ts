import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';

const serverAppDist = fileURLToPath(new URL('../dist/app.js', import.meta.url));
import type { ServerConfig } from '../src/config.js';
import { TargetResolver } from '../src/targets.js';
import { isAllowedHost } from '../src/security.js';

const PID = '11111111-1111-4111-8111-111111111111';

interface Fixture {
  dir: string;
  dataDir: string;
  targetsRoot: string;
  manifestPath: string;
  config: ServerConfig;
  close: () => Promise<void>;
  app: FastifyInstance;
}

async function makeFixture(port = 0, optionOverrides: Partial<Parameters<typeof buildApp>[0]> = {}): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'changent-security-'));
  const dataDir = join(dir, 'data');
  const targetsRoot = join(dir, 'targets');
  const projectTarget = join(targetsRoot, PID, '.opencode');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(projectTarget, { recursive: true });
  const manifestPath = join(dir, 'access.json');
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schemaVersion: 1,
      projects: [
        {
          id: PID,
          name: 'alpha',
          slug: 'alpha',
          containerTargetPath: `/targets/${PID}/.opencode`,
        },
      ],
    }),
  );
  const config: ServerConfig = {
    port,
    host: '127.0.0.1',
    dataDir,
    targetsRoot,
    manifestPath,
    masterKeyPath: join(dir, 'master.key'),
    allowedHosts: [],
    version: '1.0.0',
  };
  const app = await buildApp({ config, dataDir, acquireLock: true, ...optionOverrides });
  return {
    dir,
    dataDir,
    targetsRoot,
    manifestPath,
    config,
    app,
    close: async () => {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('API boundary security', () => {
  let fx: Fixture;

  beforeEach(async () => {
    fx = await makeFixture();
  });

  afterEach(async () => {
    await fx.close();
  });

  it('rejects unknown Host and cross-origin Origin', async () => {
    const badHost = await fx.app.inject({ method: 'GET', url: '/api/health', headers: { host: 'evil.example' } });
    expect(badHost.statusCode).toBe(403);
    expect(badHost.json()).toMatchObject({ code: 'host_rejected' });

    const goodHost = await fx.app.inject({ method: 'GET', url: '/api/health', headers: { host: '127.0.0.1:3000' } });
    expect(goodHost.statusCode).toBe(200);

    const badOrigin = await fx.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { host: '127.0.0.1', origin: 'http://evil.example' },
    });
    expect(badOrigin.statusCode).toBe(403);
    expect(badOrigin.json()).toMatchObject({ code: 'origin_rejected' });
    expect(badOrigin.headers['access-control-allow-origin']).toBeUndefined();

    const goodOrigin = await fx.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { host: '127.0.0.1', origin: 'http://127.0.0.1' },
    });
    expect(goodOrigin.statusCode).toBe(200);
  });

  it('requires per-session CSRF token for mutating API requests', async () => {
    const bootstrap = await fx.app.inject({ method: 'GET', url: '/api/bootstrap' });
    expect(bootstrap.statusCode).toBe(200);
    const token = bootstrap.json().csrfToken as string;
    expect(token.length).toBeGreaterThan(20);

    const missing = await fx.app.inject({ method: 'POST', url: '/api/bootstrap', headers: { host: '127.0.0.1' } });
    expect(missing.statusCode).toBe(403);
    expect(missing.json()).toMatchObject({ code: 'csrf_invalid' });

    const wrong = await fx.app.inject({
      method: 'POST',
      url: '/api/bootstrap',
      headers: { host: '127.0.0.1', 'x-changent-csrf': 'wrong' },
    });
    expect(wrong.statusCode).toBe(403);

    const valid = await fx.app.inject({
      method: 'POST',
      url: '/api/bootstrap',
      headers: { host: '127.0.0.1', 'x-changent-csrf': token },
    });
    // No POST route exists yet; CSRF passed and routing returned 404 not 403.
    expect(valid.statusCode).toBe(404);
  });

  it('enforces Host/Origin/CSRF over a real HTTP listener', async () => {
    const fixture = await makeFixture();
    try {
      const address = await fixture.app.listen({ port: 0, host: '127.0.0.1' });
      const base = address;
      const health = await fetch(`${base}/api/health`);
      expect(health.status).toBe(200);
      expect(health.headers.get('x-content-type-options')).toBe('nosniff');
      const bootstrap = await fetch(`${base}/api/bootstrap`);
      const token = (await bootstrap.json()).csrfToken as string;
      const crossOrigin = await fetch(`${base}/api/bootstrap`, {
        method: 'POST',
        headers: { origin: 'http://evil.example', 'x-changent-csrf': token },
      });
      expect(crossOrigin.status).toBe(403);
      const noCsrf = await fetch(`${base}/api/bootstrap`, { method: 'POST', headers: { origin: base } });
      expect(noCsrf.status).toBe(403);
      expect((await noCsrf.json()).code).toBe('csrf_invalid');
      const validCsrf = await fetch(`${base}/api/bootstrap`, {
        method: 'POST',
        headers: { origin: base, 'x-changent-csrf': token },
      });
      expect(validCsrf.status).toBe(404);
    } finally {
      await fixture.close();
    }
  });

  it('sets security headers on API, SPA, and error responses', async () => {
    for (const url of ['/api/health', '/api/missing', '/']) {
      const res = await fx.app.inject({ method: 'GET', url, headers: { host: '127.0.0.1' } });
      expect(res.headers['content-security-policy']).toContain("default-src 'self'");
      expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('lists projects and rejects invalid project ids on target status', async () => {
    const list = await fx.app.inject({ method: 'GET', url: '/api/projects', headers: { host: '127.0.0.1' } });
    expect(list.statusCode).toBe(200);
    expect(list.json().projects[0]).toMatchObject({ id: PID, slug: 'alpha', available: true });

    const ok = await fx.app.inject({
      method: 'GET',
      url: `/api/projects/${PID}/target-status`,
      headers: { host: '127.0.0.1' },
    });
    expect(ok.json().available).toBe(true);

    for (const bad of ['..%2F..%2Fetc', 'undefined', '../targets', '%2e%2e']) {
      const res = await fx.app.inject({
        method: 'GET',
        url: `/api/projects/${bad}/target-status`,
        headers: { host: '127.0.0.1' },
      });
      expect([404, 409]).toContain(res.statusCode);
      expect(JSON.stringify(res.json())).not.toContain('/tmp/');
    }
  });

  it('refuses a second instance on the same data directory and releases lock on close', async () => {
    await expect(
      buildApp({
        config: fx.config,
        dataDir: fx.dataDir,
        acquireLock: true,
      }),
    ).rejects.toThrow(/Another Changent instance/);

    await fx.app.close();
    const after = await buildApp({ config: fx.config, dataDir: fx.dataDir, acquireLock: true });
    await expect(after.listen({ port: 0, host: '127.0.0.1' })).resolves.toBeTruthy();
    await after.close();
    // Reopen fixture app state for afterEach close (already closed is safe).
    fx.app = after;
  });

  it('second server process exits clearly with single-instance error', async () => {
    const script = join(fx.dir, 'start.mjs');
    writeFileSync(
      script,
      `import { buildApp } from ${JSON.stringify(serverAppDist)};
const config = ${JSON.stringify(fx.config)};
try {
  const app = await buildApp({ config, dataDir: ${JSON.stringify(fx.dataDir)}, acquireLock: true });
  await app.listen({ port: 0, host: '127.0.0.1' });
  await app.close();
  process.exit(0);
} catch (error) {
  console.error(error.name + ': ' + error.message);
  process.exit(3);
}
`,
    );
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('SingleInstanceError');
  });
});

describe('Target resolver confinement', () => {
  it('resolves only manifest IDs and rejects traversal and symlinked targets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'changent-targets-'));
    try {
      const targetsRoot = join(dir, 'targets');
      mkdirSync(join(targetsRoot, PID, '.opencode'), { recursive: true });
      const manifestPath = join(dir, 'manifest.json');
      writeFileSync(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          projects: [
            { id: PID, name: 'alpha', slug: 'alpha', containerTargetPath: `/targets/${PID}/.opencode` },
            {
              id: '22222222-2222-4222-8222-222222222222',
              name: 'evil',
              slug: 'evil',
              containerTargetPath: '/targets/22222222-2222-4222-8222-222222222222/.opencode',
            },
            {
              id: '33333333-3333-4333-8333-333333333333',
              name: 'link',
              slug: 'link',
              containerTargetPath: '/targets/33333333-3333-4333-8333-333333333333/.opencode',
            },
          ],
        }),
      );
      mkdirSync(join(dir, 'outside'), { recursive: true });
      mkdirSync(join(targetsRoot, '33333333-3333-4333-8333-333333333333'), { recursive: true });
      symlinkSync(join(dir, 'outside'), join(targetsRoot, '33333333-3333-4333-8333-333333333333', '.opencode'));

      const resolver = new TargetResolver(manifestPath, targetsRoot);
      expect(resolver.resolveProject(PID).available).toBe(true);
      expect(resolver.resolveProject('22222222-2222-4222-8222-222222222222').available).toBe(false);
      expect(resolver.resolveProject('33333333-3333-4333-8333-333333333333')).toMatchObject({
        available: false,
        reason: 'target path contains a symbolic link',
      });
      for (const bad of ['../etc', '../../root', 'not-a-uuid', '%2e%2e']) {
        expect(() => resolver.resolveProject(bad)).toThrow();
      }
      for (const bad of ['../escape', '/etc/passwd', 'a/../../b', 'a\\b', 'a\0b']) {
        expect(() => resolver.resolveManagedPath(PID, bad)).toThrow();
      }
      expect(resolver.resolveManagedPath(PID, 'context/ok.md').relative).toBe('context/ok.md');
      symlinkSync(join(dir, 'outside'), join(targetsRoot, PID, '.opencode', 'linked'));
      expect(() => resolver.resolveManagedPath(PID, 'linked/secret')).toThrow(/symbolic link/i);
      symlinkSync(join(dir, 'outside'), join(targetsRoot, PID, 'linked-ancestor'));
      // Symlink inside target root itself is caught; ancestor outside root not traversed.
      mkdirSync(join(dir, 'other-targets'), { recursive: true });
      const resolver2 = new TargetResolver(manifestPath, join(dir, 'other-targets'));
      expect(resolver2.resolveProject(PID).available).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults to empty manifest when manifest is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'changent-targets-'));
    try {
      const resolver = new TargetResolver(join(dir, 'missing.json'), join(dir, 'targets'));
      expect(resolver.listProjects()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isAllowedHost validates loopback hostnames and configured port', () => {
    const config: ServerConfig = {
      port: 3000,
      host: '0.0.0.0',
      dataDir: '/data',
      targetsRoot: '/targets',
      manifestPath: '/app/config/access.json',
      masterKeyPath: '/run/secrets/app_master_key',
      allowedHosts: [],
      version: '1.0.0',
    };
    expect(isAllowedHost('localhost:3000', config)).toBe(true);
    expect(isAllowedHost('127.0.0.1:3000', config)).toBe(true);
    expect(isAllowedHost('localhost:4000', config)).toBe(false);
    expect(isAllowedHost('user@localhost:3000', config)).toBe(false);
    expect(isAllowedHost(undefined, config)).toBe(false);
  });
});
