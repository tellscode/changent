import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { PINNED_OPENCODE_VERSION } from '@changent/shared';
import { buildApp } from '../src/app.js';
import type { ServerConfig } from '../src/config.js';
import { createServices } from '../src/services.js';
import { AppError } from '../src/errors.js';
import { RESERVED_AGENT_NAMES, validateAgentMarkdown } from '../src/agent-validation.js';

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'agents');
function fixture(name: string): string {
  return readFileSync(join(fixtureDir, name), 'utf8');
}
const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'changent-agent-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('custom agent validation and library', () => {
  it('records and validates against the pinned OpenCode version fixtures', () => {
    expect(PINNED_OPENCODE_VERSION).toBe('1.19.6');
    expect(validateAgentMarkdown(fixture('valid-primary.md'), 'reviewer')).toMatchObject({
      mode: 'primary',
      description: 'Reviews pull requests for correctness and regressions',
    });
    expect(validateAgentMarkdown(fixture('valid-subagent.md'), 'explainer')).toMatchObject({ mode: 'subagent' });
    expect(() => validateAgentMarkdown(fixture('malformed.md'), 'bad')).toThrow(/valid YAML/);
    expect(() => validateAgentMarkdown('no frontmatter', 'bad')).toThrow(/must start/);
    expect(() => validateAgentMarkdown('---\ndescription: [unterminated\nbody', 'bad')).toThrow(/closing/);
    expect(() => validateAgentMarkdown('---\nmode: primary\n---\nbody', 'bad')).toThrow(/description/);
    expect(() => validateAgentMarkdown('---\ndescription: x\nmode: weird\n---\nbody', 'bad')).toThrow(/mode/);
    expect(() => validateAgentMarkdown('---\ndescription: x\n---\n', 'a')).not.toThrow();
    for (const reserved of ['build', 'plan', 'general', 'explore']) {
      expect(RESERVED_AGENT_NAMES.has(reserved)).toBe(true);
      expect(() => validateAgentMarkdown(fixture('valid-primary.md'), reserved)).toThrow(/reserved/);
    }
  });

  it('supports agent create/edit/history/archive with immutable versions', () => {
    const svc = createServices(tempDir());
    const created = svc.library.createItem({
      category: 'agent',
      slug: 'reviewer',
      displayName: 'Reviewer',
      content: fixture('valid-primary.md'),
    });
    expect(created.provenance.source).toBe('authored');
    expect(created.content.content).toContain('You review changes');
    const updated = svc.library.updateItem(created.id, {
      expectedToken: created.token,
      displayName: 'Reviewer v2',
      content: fixture('valid-subagent.md'),
    });
    expect(updated.latestVersionNumber).toBe(2);
    expect(updated.content.content).toContain('Explain the requested');
    expect(svc.library.listVersions(created.id).length).toBe(2);
    expect(() =>
      svc.library.updateItem(created.id, { expectedToken: updated.token, content: 'bad' }),
    ).toThrow(AppError);
    expect(() =>
      svc.library.createItem({
        category: 'agent',
        slug: 'build',
        displayName: 'Build',
        content: fixture('valid-primary.md'),
      }),
    ).toThrow(/reserved/);
    svc.library.archiveItem(created.id, updated.token);
    expect(svc.library.getItem(created.id).archivedAt).toBeTruthy();
    svc.close();
  });

  it('uploads a plain .md agent with provenance, validation, and size limits over multipart API', async () => {
    const dir = tempDir();
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const manifestPath = join(dir, 'access.json');
    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, projects: [] }));
    const config: ServerConfig = {
      port: 0,
      host: '127.0.0.1',
      dataDir,
      targetsRoot: join(dir, 'targets'),
      manifestPath,
      masterKeyPath: join(dir, 'key'),
      allowedHosts: [],
      version: '1.0.0',
    };
    const app: FastifyInstance = await buildApp({ config, dataDir, acquireLock: true });
    try {
      const boot = await app.inject({ method: 'GET', url: '/api/bootstrap', headers: { host: '127.0.0.1' } });
      const csrf = boot.json().csrfToken as string;
      const boundary = '----changentagentboundary';
      const body = (slug: string) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="slug"\r\n\r\n${slug}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="displayName"\r\n\r\nUploaded Agent\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="/tmp/evil/../reviewer.md"\r\nContent-Type: text/markdown\r\n\r\n${fixture('valid-primary.md')}\r\n` +
        `--${boundary}--\r\n`;
      const res = await app.inject({
        method: 'POST',
        url: '/api/items/upload-agent',
        headers: {
          host: '127.0.0.1',
          'x-changent-csrf': csrf,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: body('reviewer'),
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().provenance).toMatchObject({ source: 'upload', originalName: 'reviewer.md' });
      expect(res.json().content.content).toContain('You review changes');

      const reserved = await app.inject({
        method: 'POST',
        url: '/api/items/upload-agent',
        headers: {
          host: '127.0.0.1',
          'x-changent-csrf': csrf,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: body('build'),
      });
      expect(reserved.statusCode).toBe(400);
      expect(reserved.json().code).toBe('validation_failed');

      const tooBig = await app.inject({
        method: 'POST',
        url: '/api/items/upload-agent',
        headers: {
          host: '127.0.0.1',
          'x-changent-csrf': csrf,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: body('huge').replace('You review changes carefully and report concrete findings.', 'x'.repeat(1024 * 1024 + 10)),
      });
      expect(tooBig.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
