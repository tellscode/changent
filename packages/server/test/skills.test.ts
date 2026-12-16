import { afterEach, describe, expect, it } from 'vitest';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as yazl from 'yazl';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import type { ServerConfig } from '../src/config.js';
import { createServices } from '../src/services.js';
import { AppError } from '../src/errors.js';
import { SkillIngestor, normalizeBundlePath } from '../src/skill-ingest.js';

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'changent-skill-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

interface ZipEntry {
  path: string;
  data?: Buffer | string;
  mode?: number;
}

function makeZip(entries: ZipEntry[]): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const zip = new yazl.ZipFile();
    for (const entry of entries) {
      if (entry.data === undefined) {
        zip.addEmptyDirectory(entry.path, entry.mode ? { mode: entry.mode } : undefined);
      } else {
        const data = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
        zip.addBuffer(data, entry.path, entry.mode ? { mode: entry.mode } : undefined);
      }
    }
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on('error', rejectPromise);
    zip.outputStream.on('end', () => resolvePromise(Buffer.concat(chunks)));
    zip.end();
  });
}

const SKILL_MD = `---\nname: demo-skill\ndescription: Demonstrates a safe skill bundle\n---\n\n# Demo skill\n\nUse carefully. Token {{secret:demo_token}} stays a template.\n`;
const BIN_DATA = Buffer.from([0x00, 0xff, 0x10, 0x42, 0x00, 0x7f]);

function baseEntries(): ZipEntry[] {
  return [
    { path: 'SKILL.md', data: SKILL_MD, mode: 0o100644 },
    { path: 'scripts/run.sh', data: '#!/bin/sh\necho hi\n', mode: 0o100755 },
    { path: 'assets/logo.bin', data: BIN_DATA, mode: 0o100644 },
    { path: 'notes/guide.txt', data: 'plain text\n', mode: 0o100644 },
  ];
}

function streamOf(buffer: Buffer): Readable {
  return Readable.from([buffer]);
}

function configFor(dir: string): ServerConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    dataDir: join(dir, 'data'),
    targetsRoot: join(dir, 'targets'),
    manifestPath: join(dir, 'access.json'),
    masterKeyPath: join(dir, 'key'),
    allowedHosts: [],
    version: '1.0.0',
  };
}

describe('skill bundle ingestion and library', () => {
  it('validates normalized bundle paths', () => {
    expect(normalizeBundlePath('a/b.txt')).toBe('a/b.txt');
    for (const bad of ['../x', '/abs', 'a/../b', 'a\\b', 'a\0b', './a', '', 'a/./b', 'C:/x']) {
      expect(() => normalizeBundlePath(bad)).toThrow();
    }
    expect(() => normalizeBundlePath('a'.repeat(2) + '/b/c/d/e/f/g/h/i/j/k')).toThrow(/depth/);
  });

  it('ingests a ZIP with text, binary, and executable modes; preserves bytes and cleans quarantine', async () => {
    const dir = tempDir();
    const svc = createServices(join(dir, 'data'));
    const zip = await makeZip(baseEntries());
    const item = await svc.skills.ingestZip(streamOf(zip), '/tmp/evil/../demo.zip', {
      slug: 'demo',
      displayName: 'Demo Skill',
    });
    expect(item.category).toBe('skill');
    expect(item.provenance).toMatchObject({ source: 'upload', originalName: 'demo.zip' });
    expect(item.content.skillMeta).toMatchObject({ name: 'demo-skill' });
    const files = svc.skills.listFiles(item.id);
    expect(files.map((f) => f.path)).toEqual(['SKILL.md', 'assets/logo.bin', 'notes/guide.txt', 'scripts/run.sh']);
    const script = files.find((f) => f.path === 'scripts/run.sh')!;
    expect(script.executable).toBe(true);
    expect(script.mode).toBe(0o755);
    const binary = files.find((f) => f.path === 'assets/logo.bin')!;
    expect(binary.binary).toBe(true);
    const readBinary = svc.skills.readFile(item.id, 'assets/logo.bin');
    expect(readBinary.binary).toBe(true);
    expect(readBinary.data.equals(BIN_DATA)).toBe(true);
    const readText = svc.skills.readFile(item.id, 'SKILL.md');
    expect(readText.binary).toBe(false);
    expect(readText.data.toString('utf8')).toBe(SKILL_MD);
    // temp quarantine is cleaned after success
    expect(readdirSync(join(dir, 'data', 'tmp')).filter((n) => n.startsWith('.skill-'))).toEqual([]);
    svc.close();
  });

  it('rejects traversal, symlinks, duplicates, special files, depth, count, and size attacks with cleanup', async () => {
    const dir = tempDir();
    const serviceDir = join(dir, 'data');
    const ingestor = new SkillIngestor(serviceDir);
    const attempt = async (entries: ZipEntry[]) => {
      const quarantine = ingestor.beginQuarantine();
      try {
        const zip = await makeZip(entries);
        const zipPath = await ingestor.receiveZipStream(streamOf(zip), quarantine);
        return await ingestor.extractZip(zipPath, quarantine);
      } finally {
        ingestor.disposeQuarantine(quarantine);
      }
    };
    await expect(attempt([{ path: '../evil.txt', data: 'x' }])).rejects.toThrow(/traversal|invalid relative path/);
    await expect(attempt([{ path: '/etc/evil', data: 'x' }])).rejects.toThrow(/relative|absolute|invalid/i);
    await expect(attempt([{ path: 'a\\b', data: 'x' }])).rejects.toThrow();
    await expect(
      attempt([
        { path: 'SKILL.md', data: SKILL_MD },
        { path: 'SKILL.md', data: SKILL_MD },
      ]),
    ).rejects.toThrow(/duplicate/);
    let symlinkError: unknown;
    try {
      await attempt([
        { path: 'SKILL.md', data: SKILL_MD },
        { path: 'link', data: '/etc/passwd', mode: 0o120777 },
      ]);
    } catch (error) {
      symlinkError = error;
    }
    expect(symlinkError).toBeInstanceOf(Error);
    await expect(
      attempt([
        { path: 'SKILL.md', data: SKILL_MD },
        { path: 'fifo', data: 'x', mode: 0o010644 },
      ]),
    ).rejects.toThrow(/regular files/);
    await expect(attempt([{ path: 'notes.txt', data: 'missing skill md' }])).rejects.toThrow(/SKILL.md/);
    await expect(
      attempt([{ path: 'SKILL.md', data: '---\nname: x\n---\nmissing description' }]),
    ).rejects.toThrow(/description/);
    const depthPath = Array.from({ length: 11 }, (_, i) => `d${i}`).join('/') + '/x.txt';
    await expect(attempt([{ path: 'SKILL.md', data: SKILL_MD }, { path: depthPath, data: 'x' }])).rejects.toThrow(/depth/);
    const many = Array.from({ length: 1001 }, (_, i) => ({ path: `f${i}.txt`, data: 'x' }));
    await expect(attempt([{ path: 'SKILL.md', data: SKILL_MD }, ...many])).rejects.toThrow(/1000/);
    await expect(
      attempt([
        { path: 'SKILL.md', data: SKILL_MD },
        { path: 'big.bin', data: Buffer.alloc(10 * 1024 * 1024 + 1) },
      ]),
    ).rejects.toThrow(/10485760/);
    await expect(
      attempt([
        { path: 'SKILL.md', data: SKILL_MD },
        { path: 'a.bin', data: Buffer.alloc(9 * 1024 * 1024) },
        { path: 'b.bin', data: Buffer.alloc(9 * 1024 * 1024) },
        { path: 'c.bin', data: Buffer.alloc(9 * 1024 * 1024) },
      ]),
    ).rejects.toThrow(/26214400/);
    // No quarantines left after all failures
    expect(readdirSync(join(serviceDir, 'tmp')).filter((n) => n.startsWith('.skill-'))).toEqual([]);
  });

  it('rejects hard links and symlinks in folder ingestion trees', () => {
    const dir = tempDir();
    const ingestor = new SkillIngestor(join(dir, 'data'));
    const quarantine = ingestor.beginQuarantine();
    const tree = join(quarantine, 'tree');
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, 'SKILL.md'), SKILL_MD);
    linkSync(join(tree, 'SKILL.md'), join(tree, 'hard.md'));
    expect(() => ingestor.scanFolder(quarantine)).toThrow(/hard links/);
    ingestor.disposeQuarantine(quarantine);

    const quarantine2 = ingestor.beginQuarantine();
    const tree2 = join(quarantine2, 'tree');
    mkdirSync(tree2, { recursive: true });
    writeFileSync(join(tree2, 'SKILL.md'), SKILL_MD);
    symlinkSync('/etc/passwd', join(tree2, 'link'));
    expect(() => ingestor.scanFolder(quarantine2)).toThrow(/symbolic links/);
    ingestor.disposeQuarantine(quarantine2);
  });

  it('edits text files, adds/removes files as new immutable versions, preserves binary and exec bits', async () => {
    const dir = tempDir();
    const svc = createServices(join(dir, 'data'));
    const zip = await makeZip(baseEntries());
    const item = await svc.skills.ingestZip(streamOf(zip), 'demo.zip', {
      slug: 'demo',
      displayName: 'Demo Skill',
    });
    expect(() =>
      svc.skills.editBundle(item.id, {
        expectedToken: 'rev:1',
        deletes: ['SKILL.md'],
        upserts: [],
      }),
    ).toThrow(/cannot be deleted/);
    const edited = svc.skills.editBundle(item.id, {
      expectedToken: item.token,
      upserts: [
        { path: 'notes/guide.txt', content: 'updated text {{secret:x}}\n' },
        { path: 'new/extra.md', content: '# Extra\n' },
      ],
      deletes: ['assets/logo.bin'],
    });
    expect(edited.latestVersionNumber).toBe(2);
    const files = svc.skills.listFiles(item.id);
    expect(files.map((f) => f.path)).toEqual(['SKILL.md', 'new/extra.md', 'notes/guide.txt', 'scripts/run.sh']);
    expect(svc.skills.readFile(item.id, 'notes/guide.txt').data.toString('utf8')).toBe('updated text {{secret:x}}\n');
    expect(svc.skills.listFiles(item.id, item.latestVersionId).some((f) => f.path === 'assets/logo.bin')).toBe(true);
    // Binary can be round-tripped in a fresh bundle untouched across edits
    const zip2 = await makeZip(baseEntries());
    const item2 = await svc.skills.ingestZip(streamOf(zip2), 'keep.zip', { slug: 'keep', displayName: 'Keep' });
    const edited2 = svc.skills.editBundle(item2.id, {
      expectedToken: item2.token,
      upserts: [{ path: 'notes/guide.txt', content: 'changed' }],
      deletes: [],
    });
    expect(edited2.latestVersionNumber).toBe(2);
    expect(svc.skills.readFile(item2.id, 'assets/logo.bin').data.equals(BIN_DATA)).toBe(true);
    expect(svc.skills.readFile(item2.id, 'scripts/run.sh').executable).toBe(true);
    // stale token rejected without adding version
    expect(() =>
      svc.skills.editBundle(item2.id, { expectedToken: item2.token, upserts: [], deletes: [] }),
    ).toThrow(AppError);
    expect(svc.skills.listFiles(item2.id).length).toBe(4);
    // delete root requirement
    expect(() =>
      svc.skills.editBundle(item2.id, {
        expectedToken: edited2.token,
        upserts: [{ path: 'SKILL.md', content: 'not frontmatter' }],
        deletes: [],
      }),
    ).toThrow();
    svc.close();
  });

  it('uploads ZIP and folder bundles over multipart HTTP API and serves files/downloads', async () => {
    const dir = tempDir();
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const config = configFor(dir);
    const app: FastifyInstance = await buildApp({ config, dataDir, acquireLock: true });
    try {
      const boot = await app.inject({ method: 'GET', url: '/api/bootstrap', headers: { host: '127.0.0.1' } });
      const csrf = boot.json().csrfToken as string;
      const boundary = '----changentskillboundary';
      const zip = await makeZip(baseEntries());
      const parts: Buffer[] = [];
      const push = (s: string | Buffer) => parts.push(Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8'));
      push(`--${boundary}\r\nContent-Disposition: form-data; name="slug"\r\n\r\ndemo\r\n`);
      push(`--${boundary}\r\nContent-Disposition: form-data; name="displayName"\r\n\r\nDemo Skill\r\n`);
      push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="demo.zip"\r\nContent-Type: application/zip\r\n\r\n`);
      push(zip);
      push(`\r\n--${boundary}--\r\n`);
      const res = await app.inject({
        method: 'POST',
        url: '/api/items/upload-skill',
        headers: {
          host: '127.0.0.1',
          'x-changent-csrf': csrf,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: Buffer.concat(parts),
      });
      expect(res.statusCode).toBe(201);
      const item = res.json();
      expect(item.provenance.originalName).toBe('demo.zip');
      expect(item.content.files.length).toBe(4);

      const fileList = await app.inject({
        method: 'GET',
        url: `/api/items/${item.id}/files`,
        headers: { host: '127.0.0.1' },
      });
      expect(fileList.json().files.length).toBe(4);

      const text = await app.inject({
        method: 'GET',
        url: `/api/items/${item.id}/files/notes/guide.txt`,
        headers: { host: '127.0.0.1' },
      });
      expect(text.statusCode).toBe(200);
      expect(text.json()).toMatchObject({ binary: false, content: 'plain text\n' });

      const binaryMeta = await app.inject({
        method: 'GET',
        url: `/api/items/${item.id}/files/assets/logo.bin`,
        headers: { host: '127.0.0.1', accept: 'application/json' },
      });
      expect(binaryMeta.json()).toMatchObject({ binary: true, size: BIN_DATA.length });
      expect(binaryMeta.json().content).toBeUndefined();

      const download = await app.inject({
        method: 'GET',
        url: `/api/items/${item.id}/files/assets/logo.bin?download=1`,
        headers: { host: '127.0.0.1' },
      });
      expect(download.statusCode).toBe(200);
      expect(download.rawPayload.equals(BIN_DATA)).toBe(true);

      const traversal = await app.inject({
        method: 'GET',
        url: `/api/items/${item.id}/files/..%2F..%2Fetc%2Fpasswd?download=1`,
        headers: { host: '127.0.0.1' },
      });
      expect([400, 404]).toContain(traversal.statusCode);

      // Folder upload with a common top-level folder name
      const folderBoundary = '----changentfolderboundary';
      const folderParts: Buffer[] = [];
      const fpush = (s: string | Buffer) => folderParts.push(Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8'));
      fpush(`--${folderBoundary}\r\nContent-Disposition: form-data; name="slug"\r\n\r\nfolder-skill\r\n`);
      fpush(`--${folderBoundary}\r\nContent-Disposition: form-data; name="displayName"\r\n\r\nFolder Skill\r\n`);
      for (const [path, data] of [
        ['my-folder/SKILL.md', SKILL_MD],
        ['my-folder/sub/readme.txt', 'folder file\n'],
      ] as const) {
        fpush(
          `--${folderBoundary}\r\nContent-Disposition: form-data; name="files"; filename="${path}"\r\nContent-Type: text/plain\r\n\r\n`,
        );
        fpush(data);
        fpush('\r\n');
      }
      fpush(`--${folderBoundary}--\r\n`);
      const folderRes = await app.inject({
        method: 'POST',
        url: '/api/items/upload-skill',
        headers: {
          host: '127.0.0.1',
          'x-changent-csrf': csrf,
          'content-type': `multipart/form-data; boundary=${folderBoundary}`,
        },
        payload: Buffer.concat(folderParts),
      });
      expect(folderRes.statusCode).toBe(201);
      expect(folderRes.json().provenance.originalName).toBe('my-folder');
      expect(folderRes.json().content.files.map((f: { path: string }) => f.path)).toEqual([
        'SKILL.md',
        'sub/readme.txt',
      ]);

      // Malicious folder path rejected and no item created
      const badParts: Buffer[] = [];
      const bpush = (s: string) => badParts.push(Buffer.from(s, 'utf8'));
      bpush(`--${folderBoundary}\r\nContent-Disposition: form-data; name="slug"\r\n\r\nbad-skill\r\n`);
      bpush(`--${folderBoundary}\r\nContent-Disposition: form-data; name="displayName"\r\n\r\nBad\r\n`);
      bpush(
        `--${folderBoundary}\r\nContent-Disposition: form-data; name="files"; filename="../escape/SKILL.md"\r\nContent-Type: text/plain\r\n\r\n${SKILL_MD}\r\n`,
      );
      bpush(`--${folderBoundary}--\r\n`);
      const badRes = await app.inject({
        method: 'POST',
        url: '/api/items/upload-skill',
        headers: {
          host: '127.0.0.1',
          'x-changent-csrf': csrf,
          'content-type': `multipart/form-data; boundary=${folderBoundary}`,
        },
        payload: Buffer.concat(badParts),
      });
      expect(badRes.statusCode).toBe(400);
      const after = await app.inject({ method: 'GET', url: '/api/items?category=skill', headers: { host: '127.0.0.1' } });
      expect(after.json().items.some((i: { slug: string }) => i.slug === 'bad-skill')).toBe(false);
      expect(readdirSync(join(dataDir, 'tmp')).filter((n) => n.startsWith('.skill-'))).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
