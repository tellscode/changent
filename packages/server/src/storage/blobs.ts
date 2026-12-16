import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

export type BlobFaultStage = 'afterTempWrite' | 'beforeRename' | 'afterRename';

export interface BlobStoreOptions {
  dataDir: string;
  faultInjector?: (stage: BlobFaultStage, tempPath: string) => void;
}

export interface PutBlobResult {
  hash: string;
  size: number;
  deduplicated: boolean;
}

/**
 * Immutable content-addressed blob store. Content is written to a unique temp
 * file under `<data>/tmp` (owner-only), fsynced, renamed into `<data>/blobs`,
 * fsynced, and read back before being reported as committed.
 */
export class BlobStore {
  readonly blobsDir: string;
  readonly tmpDir: string;
  private readonly faultInjector?: (stage: BlobFaultStage, tempPath: string) => void;

  constructor(options: BlobStoreOptions) {
    this.blobsDir = resolve(options.dataDir, 'blobs');
    this.tmpDir = resolve(options.dataDir, 'tmp');
    this.faultInjector = options.faultInjector;
    for (const dir of [this.blobsDir, this.tmpDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    }
  }

  static hash(data: Uint8Array): string {
    return createHash('sha256').update(data).digest('hex');
  }

  blobPath(hash: string): string {
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      throw new Error('Invalid blob hash');
    }
    // Shard by the first two hex characters to avoid huge directories.
    return join(this.blobsDir, hash.slice(0, 2), hash);
  }

  private ensureShard(hash: string): string {
    const shard = join(this.blobsDir, hash.slice(0, 2));
    mkdirSync(shard, { recursive: true, mode: 0o700 });
    chmodSync(shard, 0o700);
    return shard;
  }

  has(hash: string): boolean {
    return existsSync(this.blobPath(hash));
  }

  get(hash: string): Buffer | null {
    const path = this.blobPath(hash);
    if (!existsSync(path)) return null;
    return readFileSync(path);
  }

  verify(hash: string): boolean {
    const data = this.get(hash);
    if (!data) return false;
    return BlobStore.hash(data) === hash;
  }

  put(data: Uint8Array | string): PutBlobResult {
    const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    const hash = BlobStore.hash(buffer);
    const finalPath = this.blobPath(hash);
    if (existsSync(finalPath)) {
      const existing = readFileSync(finalPath);
      if (BlobStore.hash(existing) !== hash) {
        throw new Error(`Corrupt existing blob: ${hash}`);
      }
      return { hash, size: buffer.length, deduplicated: true };
    }
    const tempPath = join(
      this.tmpDir,
      `.blob-${hash.slice(0, 16)}-${process.pid}-${randomBytes(6).toString('hex')}.tmp`,
    );
    let fd: number | undefined;
    try {
      fd = openSync(tempPath, 'wx', 0o600);
      writeSync(fd, buffer);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      chmodSync(tempPath, 0o600);
      this.faultInjector?.('afterTempWrite', tempPath);
      this.faultInjector?.('beforeRename', tempPath);
      const shard = this.ensureShard(hash);
      renameSync(tempPath, finalPath);
      chmodSync(finalPath, 0o600);
      fsyncDirectory(shard);
      this.faultInjector?.('afterRename', tempPath);
      const readBack = readFileSync(finalPath);
      if (readBack.length !== buffer.length || BlobStore.hash(readBack) !== hash) {
        throw new Error(`Blob verification failed for ${hash}`);
      }
      return { hash, size: buffer.length, deduplicated: false };
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore close failure on failed temp write
        }
      }
      if (!existsSync(finalPath) || !this.verify(hash)) {
        try {
          unlinkSync(tempPath);
        } catch {
          // temp may not exist
        }
      }
      throw error;
    }
  }

  /** Remove stale temporary files not referenced by any committed blob. */
  cleanupTemps(maxAgeMs = 0): number {
    let removed = 0;
    const now = Date.now();
    for (const name of readdirSync(this.tmpDir)) {
      if (!name.startsWith('.blob-')) continue;
      const path = join(this.tmpDir, name);
      try {
        const st = statSync(path);
        if (!st.isFile() || (maxAgeMs > 0 && now - st.mtimeMs < maxAgeMs)) continue;
        unlinkSync(path);
        removed += 1;
      } catch {
        // ignore races with cleanup
      }
    }
    return removed;
  }

  blobMode(hash: string): number {
    return statSync(this.blobPath(hash)).mode & 0o777;
  }
}

function fsyncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
