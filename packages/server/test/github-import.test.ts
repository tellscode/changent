import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as yazl from 'yazl';
import { createServices } from '../src/services.js';
import {
  GITHUB_ALLOWED_HOSTS,
  GitHubImporter,
  assertAllowedGitHubUrl,
  normalizeRepoSubpath,
  parseRepositoryInput,
  type GitHubResponse,
  type GitHubTransport,
} from '../src/github-import.js';
import { AppError } from '../src/errors.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);
const AGENT_MD = '---\ndescription: Agent helper\nmode: subagent\n---\nAgent body\n';

interface ZipEntry {
  path: string;
  data: Buffer | string;
  mode?: number;
}

function makeZip(entries: ZipEntry[]): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const zip = new yazl.ZipFile();
    for (const entry of entries) {
      zip.addBuffer(typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data, entry.path, {
        ...(entry.mode ? { mode: entry.mode } : {}),
      });
    }
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on('error', rejectPromise);
    zip.outputStream.on('end', () => resolvePromise(Buffer.concat(chunks)));
    zip.end();
  });
}


function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Build a raw ZIP archive without library path validation (for malicious archive tests). */
function makeRawZip(entries: Array<{ path: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, entry.data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + entry.data.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

function response(status: number, body: string | Buffer | object, headers: Record<string, string | undefined> = {}): GitHubResponse {
  const buffer =
    typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8');
  return { status, headers, body: buffer };
}

class FakeTransport implements GitHubTransport {
  calls: string[] = [];
  private readonly dynamic = new Set<string>();
  handler: (url: string) => GitHubResponse | Promise<GitHubResponse>;

  constructor(handler: (url: string) => GitHubResponse | Promise<GitHubResponse>) {
    this.handler = handler;
  }

  async fetch(url: string): Promise<GitHubResponse> {
    const parsed = assertAllowedGitHubUrl(url);
    if (!GITHUB_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) throw new Error('unexpected host');
    this.calls.push(url);
    const result = await this.handler(url);
    if (result.status >= 300 && result.status < 400) {
      this.dynamic.add(url);
    }
    return result;
  }
}

function setupWithFake(handler: (url: string) => GitHubResponse | Promise<GitHubResponse>, options: { maxDownloadBytes?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'changent-gh-'));
  temps.push(dir);
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const keyPath = join(dir, 'master.key');
  writeFileSync(keyPath, Buffer.alloc(32, 7), { mode: 0o600 });
  chmodSync(keyPath, 0o600);
  const svc = createServices(dataDir, {
    port: 0,
    host: '127.0.0.1',
    dataDir,
    targetsRoot: join(dir, 'targets'),
    manifestPath: join(dir, 'access.json'),
    masterKeyPath: keyPath,
    allowedHosts: [],
    version: '1.0.0',
  });
  const transport = new FakeTransport(handler);
  const importer = new GitHubImporter(svc.library, svc.skills, svc.blobs, svc.ingestor, {
    transport,
    ...(options.maxDownloadBytes !== undefined ? { maxDownloadBytes: options.maxDownloadBytes } : {}),
  });
  return { dir, dataDir, svc, transport, importer };
}

function standardHandler(
  zips: Record<string, Buffer>,
  opts: { branch?: string } = {},
): (url: string) => GitHubResponse {
  const branch = opts.branch ?? SHA1;
  return (url) => {
    if (url === 'https://api.github.com/repos/acme/skills') {
      return response(200, { default_branch: 'main' });
    }
    if (url === 'https://api.github.com/repos/acme/agents') {
      return response(200, { default_branch: 'main' });
    }
    if (url === 'https://api.github.com/repos/acme/skills/commits/main') {
      return response(200, { sha: branch });
    }
    if (url === 'https://api.github.com/repos/acme/skills/commits/v2') {
      return response(200, { sha: SHA2 });
    }
    if (url === 'https://api.github.com/repos/acme/agents/commits/main') {
      return response(200, { sha: SHA2 });
    }
    if (url === `https://api.github.com/repos/acme/skills/zipball/${branch}`) {
      return response(302, '', { location: `https://codeload.github.com/acme/skills/zip/${branch}` });
    }
    if (url === `https://api.github.com/repos/acme/skills/zipball/${SHA2}`) {
      return response(302, '', { location: `https://codeload.github.com/acme/skills/zip/${SHA2}` });
    }
    if (url === `https://api.github.com/repos/acme/agents/zipball/${SHA2}`) {
      return response(200, zips.agent ?? Buffer.alloc(0));
    }
    if (url === `https://codeload.github.com/acme/skills/zip/${branch}`) {
      return response(200, zips.skill1 ?? Buffer.alloc(0));
    }
    if (url === `https://codeload.github.com/acme/skills/zip/${SHA2}`) {
      return response(200, zips.skill2 ?? zips.skill1 ?? Buffer.alloc(0));
    }
    if (url === 'https://api.github.com/repos/acme/private') {
      return response(404, { message: 'Not Found' });
    }
    if (url === 'https://api.github.com/repos/acme/limited') {
      return response(403, { message: 'rate limit' });
    }
    if (url === 'https://api.github.com/repos/acme/limited429') {
      return response(429, { message: 'rate limit' });
    }
    if (url === 'https://api.github.com/repos/acme/skills/commits/missing') {
      return response(422, { message: 'No commit found' });
    }
    return response(404, { message: 'not found' });
  };
}

async function skillZip(owner: string, sha: string, suffix = 'v1') {
  return makeZip([
    { path: `${owner}-skills-${sha.slice(0, 7)}/skills/review/SKILL.md`, data: `---\nname: review-skill\ndescription: Reviews ${suffix}\n---\n# Review ${suffix}\n` },
    { path: `${owner}-skills-${sha.slice(0, 7)}/skills/review/scripts/run.sh`, data: `#!/bin/sh\necho ${suffix}\n`, mode: 0o100755 },
    { path: `${owner}-skills-${sha.slice(0, 7)}/skills/review/assets/data.bin`, data: Buffer.from([0, 1, 2, 255]) },
  ]);
}

describe('GitHub repository parsing and URL allowlist', () => {
  it('parses owner/repo and public github.com URLs, rejects other hosts and malformed inputs', () => {
    expect(parseRepositoryInput('acme/skills')).toEqual({ owner: 'acme', name: 'skills' });
    expect(parseRepositoryInput('https://github.com/acme/skills')).toEqual({ owner: 'acme', name: 'skills' });
    expect(parseRepositoryInput('https://github.com/acme/skills.git')).toEqual({ owner: 'acme', name: 'skills' });
    for (const bad of [
      '',
      'acme',
      'acme/skills/extra',
      'http://github.com/acme/skills',
      'https://gitlab.com/acme/skills',
      'https://github.com/acme/skills/tree/main',
      'https://user@github.com/acme/skills',
      'https://github.enterprise.local/acme/skills',
      '../evil/repo',
      'acme/..',
      'acme/.',
    ]) {
      expect(() => parseRepositoryInput(bad), bad).toThrow(/import_failed|Repository|GitHub/i);
    }
    expect(normalizeRepoSubpath('')).toBe('');
    expect(normalizeRepoSubpath('skills/review')).toBe('skills/review');
    for (const bad of ['/abs', '../escape', 'a/../b', 'a\\b', 'a\0b']) {
      expect(() => normalizeRepoSubpath(bad)).toThrow(AppError);
    }
    expect(assertAllowedGitHubUrl('https://api.github.com/repos/x/y').hostname).toBe('api.github.com');
    for (const bad of [
      'http://api.github.com/repos/x/y',
      'https://evil.example/x',
      'https://api.github.com.evil.example/x',
      'https://user:pass@api.github.com/x',
      'https://api.github.com:444/x',
      'file:///etc/passwd',
    ]) {
      expect(() => assertAllowedGitHubUrl(bad)).toThrow(AppError);
    }
  });
});

describe('GitHub preview, commit, update, and failure handling', () => {
  it('previews resolved commit and files without creating items, handles ambiguity, and commits pinned provenance', async () => {
    const zip1 = await skillZip('acme', SHA1, 'v1');
    const zip2 = await skillZip('acme', SHA2, 'v2');
    const fx = setupWithFake(standardHandler({ skill1: zip1, skill2: zip2 }));
    const preview = await fx.importer.preview({ repository: 'https://github.com/acme/skills' });
    expect(preview).toMatchObject({
      repository: { owner: 'acme', name: 'skills', url: 'https://github.com/acme/skills' },
      ref: 'main',
      resolvedCommit: SHA1,
      ambiguous: false,
    });
    expect(preview.selected).toMatchObject({ type: 'skill', subpath: 'skills/review', suggestedSlug: 'review-skill' });
    expect(preview.files.map((f) => f.path)).toEqual(['SKILL.md', 'assets/data.bin', 'scripts/run.sh']);
    expect(preview.files.find((f) => f.path === 'scripts/run.sh')!.executable).toBe(true);
    expect(preview.files.find((f) => f.path === 'assets/data.bin')!.binary).toBe(true);
    expect(fx.svc.library.listItems().total).toBe(0);
    expect(fx.transport.calls.every((url) => assertAllowedGitHubUrl(url))).toBe(true);
    // Commit creates pinned skill item with provenance, never enabled/attached
    const committed = await fx.importer.commit({
      repository: 'acme/skills',
      resolvedCommit: SHA1,
      ref: 'main',
      subpath: 'skills/review',
      slug: 'review-skill',
      displayName: 'Review Skill',
    });
    expect(committed).toMatchObject({
      action: 'created',
      category: 'skill',
      slug: 'review-skill',
      resolvedCommit: SHA1,
      ref: 'main',
      subpath: 'skills/review',
      provenance: {
        source: 'github',
        url: 'https://github.com/acme/skills',
        commitSha: SHA1,
        ref: 'main',
        repoPath: 'skills/review',
      },
    });
    const item = fx.svc.library.getItem(committed.itemId);
    expect(item.provenance).toMatchObject({ source: 'github', commitSha: SHA1, repoPath: 'skills/review' });
    expect(item.unattached).toBe(true);
    expect(item.profileIds).toEqual([]);
    expect(item.projectIds).toEqual([]);
    expect(fx.svc.profiles.listProfiles()).toEqual([]);
    expect(fx.svc.skills.listFiles(item.id).map((f) => f.path)).toEqual(['SKILL.md', 'assets/data.bin', 'scripts/run.sh']);
    expect(fx.svc.skills.readFile(item.id, 'assets/data.bin').data).toEqual(Buffer.from([0, 1, 2, 255]));
    expect(fx.svc.skills.readFile(item.id, 'scripts/run.sh').executable).toBe(true);

    // Ambiguous multi-candidate repository requires explicit subpath
    const multiZip = await makeZip([
      { path: `acme-multi-${SHA1.slice(0, 7)}/skills/a/SKILL.md`, data: '---\nname: skill-a\ndescription: A\n---\nA' },
      { path: `acme-multi-${SHA1.slice(0, 7)}/skills/b/SKILL.md`, data: '---\nname: skill-b\ndescription: B\n---\nB' },
      { path: `acme-multi-${SHA1.slice(0, 7)}/agents/helper.md`, data: AGENT_MD },
    ]);
    const fxMulti = setupWithFake((url) => {
      if (url === 'https://api.github.com/repos/acme/multi') return response(200, { default_branch: 'main' });
      if (url === 'https://api.github.com/repos/acme/multi/commits/main') return response(200, { sha: SHA1 });
      if (url === 'https://api.github.com/repos/acme/multi/zipball/' + SHA1) return response(200, multiZip);
      return response(404, {});
    });
    const multiPreview = await fxMulti.importer.preview({ repository: 'acme/multi' });
    expect(multiPreview.ambiguous).toBe(true);
    expect(multiPreview.selected).toBeNull();
    expect(multiPreview.candidates.map((c) => `${c.type}:${c.subpath}`).sort()).toEqual([
      'agent:agents/helper.md',
      'skill:skills/a',
      'skill:skills/b',
    ]);
    expect(fxMulti.svc.library.listItems().total).toBe(0);
    await expect(
      fxMulti.importer.commit({ repository: 'acme/multi', resolvedCommit: SHA1, slug: 'x', displayName: 'X' }),
    ).rejects.toMatchObject({ code: 'import_failed', details: { ambiguous: true } });
    const selected = await fxMulti.importer.commit({
      repository: 'acme/multi',
      resolvedCommit: SHA1,
      subpath: 'skills/b',
      slug: 'skill-b-selected',
      displayName: 'B Selected',
    });
    expect(selected).toMatchObject({ action: 'created', slug: 'skill-b-selected', subpath: 'skills/b' });
    expect(fxMulti.svc.library.getItem(selected.itemId).content.skillMeta).toMatchObject({ name: 'skill-b' });
    const agentCommitted = await fxMulti.importer.commit({
      repository: 'acme/multi',
      resolvedCommit: SHA1,
      subpath: 'agents/helper.md',
      slug: 'helper',
      displayName: 'Helper',
    });
    expect(agentCommitted).toMatchObject({ action: 'created', category: 'agent', subpath: 'agents/helper.md' });
    expect(fxMulti.svc.library.getItem(agentCommitted.itemId).provenance).toMatchObject({
      source: 'github',
      commitSha: SHA1,
      repoPath: 'agents/helper.md',
    });
    // Invalid explicit subpaths are actionable and create nothing
    await expect(
      fxMulti.importer.commit({ repository: 'acme/multi', resolvedCommit: SHA1, subpath: 'skills/missing', slug: 'm', displayName: 'M' }),
    ).rejects.toMatchObject({ code: 'import_failed' });
    fx.svc.close();
    fxMulti.svc.close();
  });

  it('pins versions so branch movement never mutates stored content and explicit updates create new immutable versions', async () => {
    const zip1 = await skillZip('acme', SHA1, 'v1');
    const zip2 = await skillZip('acme', SHA2, 'v2');
    const zips: Record<string, Buffer> = { skill1: zip1, skill2: zip2 };
    let branch = SHA1;
    const fx = setupWithFake((url) => {
      if (url === 'https://api.github.com/repos/acme/skills') return response(200, { default_branch: 'main' });
      if (url === 'https://api.github.com/repos/acme/skills/commits/main') return response(200, { sha: branch });
      if (url === `https://api.github.com/repos/acme/skills/zipball/${branch}`) {
        return response(302, '', { location: `https://codeload.github.com/acme/skills/zip/${branch}` });
      }
      if (url === `https://codeload.github.com/acme/skills/zip/${SHA1}`) return response(200, zips.skill1!);
      if (url === `https://codeload.github.com/acme/skills/zip/${SHA2}`) return response(200, zips.skill2!);
      return response(404, {});
    });
    const first = await fx.importer.commit({
      repository: 'acme/skills',
      subpath: 'skills/review',
      slug: 'review-skill',
      displayName: 'Review',
    });
    expect(first.resolvedCommit).toBe(SHA1);
    const v1 = fx.svc.library.getItem(first.itemId);
    const v1Body = fx.svc.skills.readFile(first.itemId, 'SKILL.md').data.toString('utf8');
    expect(v1Body).toContain('# Review v1');
    // Move branch to SHA2; stored item/version stays pinned to SHA1
    branch = SHA2;
    const unchanged = fx.svc.library.getItem(first.itemId);
    expect(unchanged.latestVersionId).toBe(v1.latestVersionId);
    expect(unchanged.provenance).toMatchObject({ commitSha: SHA1, ref: 'main' });
    expect(fx.svc.skills.readFile(first.itemId, 'SKILL.md').data.toString('utf8')).toContain('# Review v1');
    // Preview resolves new commit; explicit update import creates new immutable version with new provenance
    const preview2 = await fx.importer.preview({ repository: 'acme/skills' });
    expect(preview2.resolvedCommit).toBe(SHA2);
    const updated = await fx.importer.commit({
      repository: 'acme/skills',
      updateItemId: first.itemId,
      expectedToken: unchanged.token,
      slug: 'ignored-for-update',
      displayName: 'Review Updated',
    });
    expect(updated).toMatchObject({ action: 'updated', resolvedCommit: SHA2 });
    const v2 = fx.svc.library.getItem(first.itemId);
    expect(v2.latestVersionNumber).toBe(2);
    expect(v2.displayName).toBe('Review Updated');
    expect(v2.provenance).toMatchObject({ commitSha: SHA2, ref: 'main' });
    expect(fx.svc.skills.readFile(first.itemId, 'SKILL.md').data.toString('utf8')).toContain('# Review v2');
    expect(fx.svc.skills.readFile(first.itemId, 'SKILL.md', v1.latestVersionId).data.toString('utf8')).toBe(v1Body);
    await expect(
      fx.importer.commit({ repository: 'acme/skills', updateItemId: first.itemId, expectedToken: unchanged.token }),
    ).rejects.toBeInstanceOf(AppError);
    // Agent import + update provenance
    const agentZip = await makeZip([
      { path: `acme-agents-${SHA2.slice(0, 7)}/agents/helper.md`, data: AGENT_MD },
      { path: `acme-agents-${SHA2.slice(0, 7)}/agents/helper-v2.md`, data: AGENT_MD.replace('Agent body', 'Agent body v2') },
    ]);
    const fxAgent = setupWithFake((url) => {
      if (url === 'https://api.github.com/repos/acme/agents') return response(200, { default_branch: 'main' });
      if (url === 'https://api.github.com/repos/acme/agents/commits/main') return response(200, { sha: SHA2 });
      if (url === `https://api.github.com/repos/acme/agents/zipball/${SHA2}`) return response(200, agentZip);
      return response(404, {});
    });
    const agentPreview = await fxAgent.importer.preview({ repository: 'acme/agents' });
    expect(agentPreview.ambiguous).toBe(true);
    const agentCreated = await fxAgent.importer.commit({
      repository: 'acme/agents',
      resolvedCommit: SHA2,
      subpath: 'agents/helper.md',
      slug: 'helper',
      displayName: 'Helper',
    });
    expect(agentCreated).toMatchObject({ action: 'created', category: 'agent' });
    const agentV1 = fxAgent.svc.library.getItem(agentCreated.itemId);
    const agentUpdatedZip = await makeZip([
      { path: `acme-agents-${SHA2.slice(0, 7)}/agents/helper.md`, data: AGENT_MD.replace('Agent body', 'Agent body imported update') },
    ]);
    fxAgent.transport.handler = (url) => {
      if (url === 'https://api.github.com/repos/acme/agents/zipball/' + SHA2) return response(200, agentUpdatedZip);
      return response(404, {});
    };
    const agentUpdated = await fxAgent.importer.commit({
      repository: 'acme/agents',
      resolvedCommit: SHA2,
      subpath: 'agents/helper.md',
      updateItemId: agentCreated.itemId,
      expectedToken: agentV1.token,
    });
    expect(agentUpdated).toMatchObject({ action: 'updated', category: 'agent' });
    const agentV2 = fxAgent.svc.library.getItem(agentCreated.itemId);
    expect(agentV2.latestVersionNumber).toBe(2);
    expect(agentV2.content.content).toContain('Agent body imported update');
    expect(fxAgent.svc.library.getVersion(agentCreated.itemId, agentV1.latestVersionId).content.content).toContain('Agent body\n');
    fx.svc.close();
    fxAgent.svc.close();
  });

  it('rejects private/rate-limited/missing refs, redirect escapes, unsafe archives, oversized downloads, and offline failures', async () => {
    // Private 404 and rate limits
    const zip = await skillZip('acme', SHA1);
    const fx = setupWithFake(standardHandler({ skill1: zip }));
    await expect(fx.importer.preview({ repository: 'acme/private' })).rejects.toMatchObject({ code: 'import_failed' });
    await expect(fx.importer.preview({ repository: 'acme/limited' })).rejects.toThrow(/rate limit/i);
    await expect(fx.importer.preview({ repository: 'acme/limited429' })).rejects.toThrow(/rate limit/i);
    await expect(fx.importer.preview({ repository: 'acme/skills', ref: 'missing' })).rejects.toThrow(/rejected|invalid ref/i);
    // Missing subpath
    await expect(
      fx.importer.preview({ repository: 'acme/skills', ref: 'main', subpath: 'does/not/exist' }),
    ).rejects.toThrow(/Subpath/);
    // Redirect escape to non-allowlisted host is rejected before fetching evil host
    const redirectCalls: string[] = [];
    const evilTransport = new FakeTransport((url) => {
      redirectCalls.push(url);
      if (url === 'https://api.github.com/repos/acme/evil') return response(200, { default_branch: 'main' });
      if (url === 'https://api.github.com/repos/acme/evil/commits/main') return response(200, { sha: SHA1 });
      if (url === `https://api.github.com/repos/acme/evil/zipball/${SHA1}`) {
        return response(302, '', { location: 'https://evil.example/archive.zip' });
      }
      return response(200, Buffer.alloc(0));
    });
    const evilImporter = new GitHubImporter(fx.svc.library, fx.svc.skills, fx.svc.blobs, fx.svc.ingestor, {
      transport: evilTransport,
    });
    await expect(evilImporter.preview({ repository: 'acme/evil' })).rejects.toThrow(/allowed GitHub host/i);
    expect(redirectCalls.some((url) => url.includes('evil.example'))).toBe(false);
    // Redirect loop / excessive redirects
    const loopTransport = new FakeTransport((url) => {
      if (url === 'https://api.github.com/repos/acme/loop') return response(200, { default_branch: 'main' });
      if (url === 'https://api.github.com/repos/acme/loop/commits/main') return response(200, { sha: SHA1 });
      return response(302, '', { location: `https://api.github.com/repos/acme/loop/zipball/${SHA1}` });
    });
    const loopImporter = new GitHubImporter(fx.svc.library, fx.svc.skills, fx.svc.blobs, fx.svc.ingestor, {
      transport: loopTransport,
      maxRedirects: 2,
    });
    await expect(loopImporter.preview({ repository: 'acme/loop' })).rejects.toThrow(/redirect limit/i);
    // Oversized archive response rejected without creating item
    const bigZip = await skillZip('acme', SHA1);
    const bigFx = setupWithFake(standardHandler({ skill1: bigZip }), { maxDownloadBytes: 50 });
    await expect(bigFx.importer.preview({ repository: 'acme/skills' })).rejects.toThrow(/limit/i);
    expect(bigFx.svc.library.listItems().total).toBe(0);
    bigFx.svc.close();
    // Malicious zip-slip in GitHub archive rejected as import_failed and cleaned up
    const evilZip = makeRawZip([{ path: '../escape.txt', data: Buffer.from('evil') }]);
    const slipFx = setupWithFake((url) => {
      if (url === 'https://api.github.com/repos/acme/slip') return response(200, { default_branch: 'main' });
      if (url === 'https://api.github.com/repos/acme/slip/commits/main') return response(200, { sha: SHA1 });
      if (url === `https://api.github.com/repos/acme/slip/zipball/${SHA1}`) return response(200, evilZip);
      return response(404, {});
    });
    await expect(slipFx.importer.preview({ repository: 'acme/slip' })).rejects.toMatchObject({ code: 'import_failed' });
    expect(slipFx.svc.library.listItems().total).toBe(0);
    expect(readdirSync(join(slipFx.dataDir, 'tmp')).filter((n) => n.startsWith('.skill-'))).toEqual([]);
    expect(existsSync(join(slipFx.dir, 'escape.txt'))).toBe(false);
    slipFx.svc.close();
    // Network failure is reported clearly and other features remain usable
    const offlineFx = setupWithFake(() => {
      throw new Error('network unreachable');
    });
    await expect(offlineFx.importer.preview({ repository: 'acme/skills' })).rejects.toThrow(/network/i);
    const offlineItem = offlineFx.svc.library.createItem({ category: 'context', slug: 'ok', displayName: 'Ok', body: 'works' });
    expect(offlineItem.slug).toBe('ok');
    offlineFx.svc.close();
    fx.svc.close();
  });
});
