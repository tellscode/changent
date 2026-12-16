import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import yauzl from 'yauzl';
import { SKILL_LIMITS, SkillMetadataSchema } from '@changent/shared';
import { parseFrontmatter } from './agent-validation.js';
import { ValidationError } from './errors.js';
import type { SkillFile } from '@changent/shared';

export interface IngestedSkill {
  metadata: Record<string, unknown>;
  files: Array<SkillFile & { data: Buffer }>;
  originalName: string;
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Normalize an untrusted relative path; returns safe forward-slash path or throws. */
export function normalizeBundlePath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new ValidationError('Bundle path must not be empty', { field: 'path' });
  }
  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new ValidationError('Bundle path contains forbidden characters', { field: 'path', path: rawPath });
  }
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) {
    throw new ValidationError('Bundle path must be relative', { field: 'path', path: rawPath });
  }
  const parts = rawPath.split('/').filter((part) => part.length > 0);
  if (parts.length === 0) throw new ValidationError('Bundle path must not be empty', { field: 'path' });
  for (const part of parts) {
    if (part === '.' || part === '..') {
      throw new ValidationError('Bundle path must not contain traversal segments', {
        field: 'path',
        path: rawPath,
      });
    }
  }
  if (parts.length > SKILL_LIMITS.maxDepth) {
    throw new ValidationError(`Bundle path exceeds maximum depth of ${SKILL_LIMITS.maxDepth}`, {
      field: 'path',
      path: rawPath,
    });
  }
  const normalized = parts.join('/').normalize('NFC');
  return normalized;
}

export function isBinaryContent(data: Uint8Array): boolean {
  const buffer = Buffer.from(data);
  if (buffer.includes(0)) return true;
  return !isUtf8(buffer);
}

function safeMode(executable: boolean): number {
  return executable ? 0o755 : 0o644;
}

export class SkillIngestor {
  readonly tmpRoot: string;

  constructor(dataDir: string) {
    this.tmpRoot = resolve(dataDir, 'tmp');
    mkdirSync(this.tmpRoot, { recursive: true, mode: 0o700 });
    chmodSync(this.tmpRoot, 0o700);
  }

  beginQuarantine(): string {
    const dir = join(this.tmpRoot, `.skill-${randomUUID()}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    return dir;
  }

  disposeQuarantine(dir: string): void {
    const root = resolve(this.tmpRoot);
    const target = resolve(dir);
    if (target === root || !target.startsWith(root + sep)) {
      throw new Error('Refusing to remove quarantine outside tmp root');
    }
    rmSync(target, { recursive: true, force: true });
  }

  /** Stream an uploaded ZIP into quarantine with a hard size bound. */
  async receiveZipStream(stream: Readable, quarantine: string, maxBytes = SKILL_LIMITS.maxBundleBytes): Promise<string> {
    const zipPath = join(quarantine, 'upload.zip');
    const fd = openSync(zipPath, 'wx', 0o600);
    let total = 0;
    try {
      for await (const chunk of stream) {
        const buf = Buffer.from(chunk as Uint8Array);
        total += buf.length;
        if (total > maxBytes) {
          throw new ValidationError(`Bundle upload exceeds ${SKILL_LIMITS.maxBundleBytes} bytes uncompressed limit`, {
            field: 'file',
            issue: 'bundle_too_large',
          });
        }
        writeSync(fd, buf);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(zipPath, 0o600);
    return zipPath;
  }

  /** Extract a ZIP with zip-slip, symlink, duplicate, special-file, and size checks. */
  async extractZip(zipPath: string, quarantine: string, originalName = 'bundle.zip', requireSkill = true): Promise<IngestedSkill> {
    const extractionRoot = join(quarantine, 'tree');
    mkdirSync(extractionRoot, { recursive: true, mode: 0o700 });
    const seenPaths = new Set<string>();
    const seenDirectoryPaths = new Set<string>();
    let fileCount = 0;
    let declaredTotal = 0;
    const zipfile = await openZip(zipPath);
    try {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        let settled = false;
        const fail = (error: unknown) => {
          if (settled) return;
          settled = true;
          try {
            zipfile.close();
          } catch {
            // already closed
          }
          if (error instanceof ValidationError) {
            rejectPromise(error);
          } else {
            const detail = error instanceof Error ? error.message : 'archive error';
            rejectPromise(new ValidationError(`Invalid ZIP archive: ${detail}`, { field: 'file', issue: 'invalid_archive' }));
          }
        };
        zipfile.on('error', fail);
        zipfile.on('end', () => {
          if (!settled) {
            settled = true;
            resolvePromise();
          }
        });
        zipfile.on('entry', (entry: yauzl.Entry) => {
          void (async () => {
            try {
              const isDirectory = entry.fileName.endsWith('/');
              const normalized = normalizeBundlePath(isDirectory ? entry.fileName.slice(0, -1) : entry.fileName);
              if (seenPaths.has(normalized)) {
                throw new ValidationError('Bundle contains duplicate normalized paths', {
                  field: 'file',
                  path: normalized,
                });
              }
              seenPaths.add(normalized);
              // Check explicit path conflicts: a file cannot also be a parent directory.
              for (const existing of seenPaths) {
                if (existing !== normalized && existing.startsWith(`${normalized}/`)) {
                  throw new ValidationError('Bundle path conflicts with a nested entry', { field: 'file', path: normalized });
                }
                if (normalized.startsWith(`${existing}/`)) {
                  const existingEntryWasFile = !seenDirectoryPaths.has(existing);
                  if (existingEntryWasFile) {
                    throw new ValidationError('Bundle path conflicts with a file entry', { field: 'file', path: normalized });
                  }
                }
              }
              if (isDirectory) seenDirectoryPaths.add(normalized);
              const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
              const typeBits = unixMode & 0o170000;
              if (typeBits === 0o120000) {
                throw new ValidationError('Bundle must not contain symbolic links', { field: 'file', path: normalized });
              }
              if (typeBits !== 0 && typeBits !== 0o100000 && typeBits !== 0o040000) {
                throw new ValidationError('Bundle must contain only regular files and directories', {
                  field: 'file',
                  path: normalized,
                });
              }
              if (isDirectory || typeBits === 0o040000) {
                const dirPath = resolve(extractionRoot, ...normalized.split('/'));
                assertContained(extractionRoot, dirPath);
                mkdirSync(dirPath, { recursive: true, mode: 0o700 });
                zipfile.readEntry();
                return;
              }
              fileCount += 1;
              if (fileCount > SKILL_LIMITS.maxFiles) {
                throw new ValidationError(`Bundle exceeds ${SKILL_LIMITS.maxFiles} files`, {
                  field: 'file',
                  issue: 'too_many_files',
                });
              }
              if (entry.uncompressedSize > SKILL_LIMITS.maxFileBytes) {
                throw new ValidationError(`Bundle file exceeds ${SKILL_LIMITS.maxFileBytes} bytes`, {
                  field: 'file',
                  path: normalized,
                  issue: 'file_too_large',
                });
              }
              declaredTotal += entry.uncompressedSize;
              if (declaredTotal > SKILL_LIMITS.maxBundleBytes) {
                throw new ValidationError(`Bundle exceeds ${SKILL_LIMITS.maxBundleBytes} bytes`, {
                  field: 'file',
                  issue: 'bundle_too_large',
                });
              }
              const dest = resolve(extractionRoot, ...normalized.split('/'));
              assertContained(extractionRoot, dest);
              mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
              const executable = (unixMode & 0o111) !== 0 && (unixMode & 0o170000) === 0o100000;
              const stream = await openEntryStream(zipfile, entry);
              await writeStreamBounded(stream, dest, SKILL_LIMITS.maxFileBytes, normalized);
              chmodSync(dest, safeMode(executable));
              zipfile.readEntry();
            } catch (error) {
              fail(error);
            }
          })();
        });
        zipfile.readEntry();
      });
    } finally {
      try {
        zipfile.close();
      } catch {
        // already closed
      }
    }
    return this.scanTree(extractionRoot, originalName, requireSkill);
  }

  /** Write one folder-upload file into quarantine after path validation. */
  async receiveFolderStream(
    quarantine: string,
    rawPath: string,
    stream: Readable,
    state: { files: number; total: number; paths: Set<string> },
  ): Promise<void> {
    const normalized = normalizeBundlePath(rawPath);
    if (state.paths.has(normalized)) {
      throw new ValidationError('Uploaded folder contains duplicate paths', { field: 'file', path: normalized });
    }
    state.files += 1;
    if (state.files > SKILL_LIMITS.maxFiles) {
      throw new ValidationError(`Bundle exceeds ${SKILL_LIMITS.maxFiles} files`, { field: 'file' });
    }
    state.paths.add(normalized);
    const treeRoot = join(quarantine, 'tree');
    mkdirSync(treeRoot, { recursive: true, mode: 0o700 });
    const dest = resolve(treeRoot, ...normalized.split('/'));
    assertContained(treeRoot, dest);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    let fileBytes = 0;
    const fd = openSync(dest, 'wx', 0o600);
    try {
      for await (const chunk of stream) {
        const buf = Buffer.from(chunk as Uint8Array);
        fileBytes += buf.length;
        state.total += buf.length;
        if (fileBytes > SKILL_LIMITS.maxFileBytes) {
          throw new ValidationError(`Bundle file exceeds ${SKILL_LIMITS.maxFileBytes} bytes`, {
            field: 'file',
            path: normalized,
            issue: 'file_too_large',
          });
        }
        if (state.total > SKILL_LIMITS.maxBundleBytes) {
          throw new ValidationError(`Bundle exceeds ${SKILL_LIMITS.maxBundleBytes} bytes`, {
            field: 'file',
            issue: 'bundle_too_large',
          });
        }
        writeSync(fd, buf);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(dest, 0o644);
  }

  /** Validate a folder upload tree, stripping a single common top-level folder if needed. */
  scanFolder(quarantine: string, originalRootName?: string): IngestedSkill {
    const treeRoot = join(quarantine, 'tree');
    if (!existsSync(treeRoot)) {
      throw new ValidationError('Upload contains no files', { field: 'file' });
    }
    const topEntries = readTopLevel(treeRoot);
    let effectiveRoot = treeRoot;
    let originalName = originalRootName ?? 'folder';
    if (!existsSync(join(treeRoot, 'SKILL.md'))) {
      if (topEntries.length === 1 && isDirNoFollow(join(treeRoot, topEntries[0]!))) {
        const candidate = join(treeRoot, topEntries[0]!);
        if (existsSync(join(candidate, 'SKILL.md'))) {
          effectiveRoot = candidate;
          originalName = topEntries[0]!;
        }
      }
    }
    return this.scanTree(effectiveRoot, originalName);
  }

  /** Validate an extracted tree and read all regular files. */
  scanTree(rootDir: string, originalName: string, requireSkill = true): IngestedSkill {
    const root = resolve(rootDir);
    const files: Array<SkillFile & { data: Buffer }> = [];
    let totalBytes = 0;

    const walk = (dir: string, depth: number, relPrefix: string): void => {
      const entries = readdirSorted(dir);
      for (const name of entries) {
        const absolute = join(dir, name);
        const rel = relPrefix ? `${relPrefix}/${name}` : name;
        const parts = rel.split('/');
        if (parts.length > SKILL_LIMITS.maxDepth) {
          throw new ValidationError(`Bundle path exceeds maximum depth of ${SKILL_LIMITS.maxDepth}`, {
            field: 'file',
            path: rel,
          });
        }
        const st = lstatSync(absolute);
        if (st.isSymbolicLink()) {
          throw new ValidationError('Bundle must not contain symbolic links', { field: 'file', path: rel });
        }
        if (st.isDirectory()) {
          if (depth + 1 > SKILL_LIMITS.maxDepth) {
            throw new ValidationError(`Bundle directory depth exceeds ${SKILL_LIMITS.maxDepth}`, {
              field: 'file',
              path: rel,
            });
          }
          walk(absolute, depth + 1, rel);
          continue;
        }
        if (!st.isFile()) {
          throw new ValidationError('Bundle must contain only regular files and directories', {
            field: 'file',
            path: rel,
          });
        }
        if (st.nlink > 1) {
          throw new ValidationError('Bundle must not contain hard links', { field: 'file', path: rel });
        }
        if (files.length + 1 > SKILL_LIMITS.maxFiles) {
          throw new ValidationError(`Bundle exceeds ${SKILL_LIMITS.maxFiles} files`, { field: 'file' });
        }
        if (st.size > SKILL_LIMITS.maxFileBytes) {
          throw new ValidationError(`Bundle file exceeds ${SKILL_LIMITS.maxFileBytes} bytes`, {
            field: 'file',
            path: rel,
            issue: 'file_too_large',
          });
        }
        totalBytes += st.size;
        if (totalBytes > SKILL_LIMITS.maxBundleBytes) {
          throw new ValidationError(`Bundle exceeds ${SKILL_LIMITS.maxBundleBytes} bytes`, {
            field: 'file',
            issue: 'bundle_too_large',
          });
        }
        const data = readFileSync(absolute);
        const binary = isBinaryContent(data);
        files.push({
          path: rel.normalize('NFC'),
          hash: sha256(data),
          size: data.length,
          mode: safeMode(Boolean(st.mode & 0o100)),
          executable: Boolean(st.mode & 0o100),
          binary,
          data,
        });
      }
    };
    walk(root, 0, '');
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    if (!requireSkill) {
      return { metadata: {}, files, originalName };
    }
    const skillFile = files.find((f) => f.path === 'SKILL.md');
    if (!skillFile) {
      throw new ValidationError('Skill bundle must contain SKILL.md at its root', {
        field: 'file',
        issue: 'missing_skill_md',
      });
    }
    if (skillFile.binary) {
      throw new ValidationError('SKILL.md must be UTF-8 text', { field: 'file', path: 'SKILL.md' });
    }
    const { metadata: frontmatter } = parseFrontmatter(skillFile.data.toString('utf8'), 'SKILL.md');
    const parsed = SkillMetadataSchema.safeParse(frontmatter);
    if (!parsed.success) {
      throw new ValidationError('SKILL.md frontmatter requires name and description', {
        field: 'SKILL.md',
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    return { metadata: parsed.data as Record<string, unknown>, files, originalName };
  }
}

function assertContained(root: string, target: string): void {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(target);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || rel === '' || resolve(resolvedTarget) === resolvedRoot) {
    throw new ValidationError('Bundle path escapes the quarantine directory', { field: 'path' });
  }
}

function openZip(path: string): Promise<yauzl.ZipFile> {
  return new Promise((resolvePromise, rejectPromise) => {
    yauzl.open(path, { lazyEntries: true, autoClose: false }, (error, zipfile) => {
      if (error || !zipfile) rejectPromise(new ValidationError('Invalid ZIP archive', { field: 'file' }));
      else resolvePromise(zipfile);
    });
  });
}

function openEntryStream(zipfile: yauzl.ZipFile, entry: yauzl.Entry): Promise<Readable> {
  return new Promise((resolvePromise, rejectPromise) => {
    zipfile.openReadStream(entry, (error, stream) => {
      if (error || !stream) rejectPromise(new ValidationError('Unable to read ZIP entry', { field: 'file' }));
      else resolvePromise(stream);
    });
  });
}

function writeStreamBounded(stream: Readable, dest: string, maxBytes: number, relPath: string): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const fd = openSync(dest, 'wx', 0o600);
    let bytes = 0;
    let closed = false;
    let settled = false;
    const closeFd = () => {
      if (closed) return;
      closed = true;
      try {
        fsyncSync(fd);
      } catch {
        // fsync best effort on failure path
      }
      closeSync(fd);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      closeFd();
      rejectPromise(error);
    };
    stream.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > maxBytes) {
        stream.destroy();
        fail(
          new ValidationError(`Bundle file exceeds ${maxBytes} bytes`, {
            field: 'file',
            path: relPath,
            issue: 'file_too_large',
          }),
        );
        return;
      }
      writeSync(fd, buf);
    });
    stream.on('error', (err) => fail(err));
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      closeFd();
      resolvePromise();
    });
  });
}

function readdirSorted(dir: string): string[] {
  // Lazy import avoided: readdirSync used below
  return readdirSyncSafe(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function readdirSyncSafe(dir: string): string[] {
  return readdirSync(dir);
}

function readTopLevel(root: string): string[] {
  return readdirSorted(root);
}

function isDirNoFollow(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

export function writeQuarantineFile(path: string, content: Buffer | string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { mode: 0o600 });
}
