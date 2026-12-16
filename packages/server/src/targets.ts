import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, normalize, relative, resolve, sep } from 'node:path';
import {
  RuntimeManifestSchema,
  UUID_RE,
  type RuntimeManifest,
  type RuntimeProject,
} from '@changent/shared';
import { AppError } from './errors.js';

export class TargetUnavailableError extends AppError {
  constructor(message: string, details?: unknown) {
    super('target_unavailable', message, 409, details);
  }
}

export interface TargetResolution {
  project: RuntimeProject;
  targetRoot: string;
  available: boolean;
  reason?: string;
}

/**
 * Resolves targets exclusively from the host-owned runtime manifest. IDs are
 * the only accepted input; no caller-supplied filesystem path is ever used.
 */
export class TargetResolver {
  private manifest: RuntimeManifest;

  constructor(
    manifestPath: string,
    private readonly targetsRoot: string,
  ) {
    this.manifest = { schemaVersion: 1, projects: [] };
    this.load(manifestPath);
  }

  private load(manifestPath: string): void {
    try {
      const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
      this.manifest = RuntimeManifestSchema.parse(raw);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        this.manifest = { schemaVersion: 1, projects: [] };
        return;
      }
      throw new AppError('validation_failed', 'Runtime access manifest is invalid', 500, {
        reason: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  listProjects(): RuntimeProject[] {
    return [...this.manifest.projects];
  }

  getProject(projectId: string): RuntimeProject {
    if (!UUID_RE.test(projectId)) {
      throw new TargetUnavailableError('Unknown project target', { projectId: 'invalid' });
    }
    const project = this.manifest.projects.find((p) => p.id === projectId);
    if (!project) {
      throw new TargetUnavailableError('Project is not authorized in the runtime manifest');
    }
    return project;
  }

  /** Validate a manifest-derived container path and reject traversal or symlinked ancestors. */
  assertContainerPath(project: RuntimeProject): string {
    const expected = `/targets/${project.id}/.opencode`;
    if (project.containerTargetPath !== expected) {
      throw new TargetUnavailableError('Target path does not match the manifest-derived location');
    }
    const root = resolve(this.targetsRoot);
    const targetCandidate = resolve(root, project.id, '.opencode');
    const rel = relative(root, targetCandidate);
    if (rel.startsWith('..') || rel.includes(`..${sep}`) || resolve(targetCandidate) === root) {
      throw new TargetUnavailableError('Target escapes the authorized target root');
    }
    return targetCandidate;
  }

  resolveProject(projectId: string): TargetResolution {
    const project = this.getProject(projectId);
    const targetRoot = this.assertContainerPath(project);
    const availability = checkTargetAvailable(this.targetsRoot, project.id, targetRoot);
    return {
      project,
      targetRoot,
      available: availability.available,
      ...(availability.reason ? { reason: availability.reason } : {}),
    };
  }

  requireAvailable(projectId: string): TargetResolution {
    const resolution = this.resolveProject(projectId);
    if (!resolution.available) {
      throw new TargetUnavailableError('Project target is unavailable', {
        reason: resolution.reason ?? 'unavailable',
      });
    }
    return resolution;
  }

  /**
   * Resolve a relative managed path beneath a project target. Rejects absolute
   * paths, `..`, NUL bytes, and any existing symlink in the path chain.
   */
  resolveManagedPath(projectId: string, relativePath: string): { absolute: string; relative: string } {
    const resolution = this.resolveProject(projectId);
    if (
      !relativePath ||
      relativePath.includes('\0') ||
      relativePath.startsWith('/') ||
      relativePath.includes('\\')
    ) {
      throw new TargetUnavailableError('Managed path is not a safe relative path');
    }
    const normalized = normalize(relativePath);
    if (
      normalized === '.' ||
      normalized === '..' ||
      normalized.startsWith('..') ||
      normalized.split(sep).some((part) => part === '..' || part === '')
    ) {
      throw new TargetUnavailableError('Managed path escapes the project target');
    }
    let cursor = resolution.targetRoot;
    for (const part of normalized.split(sep)) {
      cursor = join(cursor, part);
      try {
        const st = lstatSync(cursor);
        if (st.isSymbolicLink()) {
          throw new TargetUnavailableError('Managed path contains a symbolic link');
        }
      } catch (error) {
        if (error instanceof TargetUnavailableError) throw error;
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw error;
      }
    }
    return { absolute: join(resolution.targetRoot, normalized), relative: normalized };
  }
}

function checkTargetAvailable(
  targetsRoot: string,
  projectId: string,
  targetRoot: string,
): { available: boolean; reason?: string } {
  try {
    const rootReal = realpathSync(targetsRoot);
    // Walk the expected path segments and reject any symlink along the chain.
    let cursor = targetsRoot;
    for (const part of [projectId, '.opencode']) {
      cursor = join(cursor, part);
      let st;
      try {
        st = lstatSync(cursor);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { available: false, reason: 'target mount is missing' };
        }
        throw error;
      }
      if (st.isSymbolicLink()) {
        return { available: false, reason: 'target path contains a symbolic link' };
      }
      if (!st.isDirectory()) {
        return { available: false, reason: 'target path is not a directory' };
      }
    }
    const realTarget = realpathSync(targetRoot);
    if (realTarget !== targetRoot || !realTarget.startsWith(rootReal + sep)) {
      return { available: false, reason: 'target escapes the authorized target root' };
    }
    return { available: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { available: false, reason: 'target root is missing' };
    return { available: false, reason: 'target is unreadable' };
  }
}
