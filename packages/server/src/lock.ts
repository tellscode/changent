import { closeSync, existsSync, fsyncSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { SingleInstanceError } from './errors.js';

/**
 * Exclusive data-directory lock backed by an O_EXCL lock file. A leftover lock
 * from a dead PID on the same host is reclaimed; a live holder is refused.
 */
export class DataDirLock {
  readonly path: string;
  private held = false;

  constructor(dataDir: string) {
    this.path = join(dataDir, '.changent.lock');
  }

  acquire(): void {
    if (this.held) return;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(this.path, 'wx', 0o600);
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        this.held = true;
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw error;
        if (attempt === 0 && this.isStale()) {
          try {
            unlinkSync(this.path);
          } catch {
            // Another process may have reclaimed it; retry will report the real state.
          }
          continue;
        }
        throw new SingleInstanceError(
          'Another Changent instance is already using this data directory; refusing to start.',
        );
      }
    }
    throw new SingleInstanceError('Unable to acquire the Changent data directory lock.');
  }

  private isStale(): boolean {
    try {
      if (!existsSync(this.path)) return true;
      const raw = readFileSync(this.path, 'utf8');
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
        return false;
      }
      if (parsed.pid === process.pid) return false;
      try {
        process.kill(parsed.pid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ESRCH';
      }
    } catch {
      return false;
    }
  }

  release(): void {
    if (!this.held) return;
    try {
      unlinkSync(this.path);
    } catch {
      // Best effort on shutdown; a missing lock file is already released.
    }
    this.held = false;
  }

  get isHeld(): boolean {
    return this.held;
  }
}
