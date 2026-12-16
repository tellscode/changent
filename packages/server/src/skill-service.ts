import { createHash } from 'node:crypto';
import { SKILL_LIMITS, SkillBundleEditSchema, SkillFileSchema, type Provenance, type SkillFile } from '@changent/shared';
import { parseFrontmatter } from './agent-validation.js';
import { ValidationError } from './errors.js';
import type { LibraryService, VersionContent } from './library.js';
import type { SkillIngestor, IngestedSkill } from './skill-ingest.js';
import { isBinaryContent, normalizeBundlePath } from './skill-ingest.js';
import type { BlobStore } from './storage/blobs.js';

export interface SkillFileWithData extends SkillFile {
  data: Buffer;
}

export class SkillService {
  constructor(
    private readonly blobs: BlobStore,
    private readonly library: LibraryService,
    private readonly ingestor: SkillIngestor,
  ) {}

  private manifestFromIngested(ingested: IngestedSkill): { files: SkillFile[]; data: Map<string, Buffer> } {
    const data = new Map<string, Buffer>();
    const files: SkillFile[] = ingested.files.map((file) => {
      const result = this.blobs.put(file.data);
      data.set(file.path, file.data);
      return {
        path: file.path,
        hash: result.hash,
        size: file.data.length,
        mode: file.mode,
        executable: file.executable,
        binary: file.binary,
      };
    });
    return { files, data };
  }

  createFromIngested(
    ingested: IngestedSkill,
    fields: { slug: string; displayName: string; description?: string },
    provenance: Provenance,
  ) {
    const { files } = this.manifestFromIngested(ingested);
    const contentHash = sha256Stable(
      JSON.stringify({ metadata: ingested.metadata, files: [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) }),
    );
    const metadata: VersionContent = {
      category: 'skill',
      displayName: fields.displayName,
      ...(fields.description ? { description: fields.description } : {}),
      provenance,
      skillFiles: files,
      skillMeta: ingested.metadata,
    };
    return this.library.createPreparedItem({
      category: 'skill',
      slug: fields.slug,
      displayName: fields.displayName,
      ...(fields.description ? { description: fields.description } : {}),
      contentHash,
      metadata,
      provenance,
    });
  }

  updateSkillFromIngested(
    itemId: string,
    expectedToken: string,
    ingested: IngestedSkill,
    fields: { displayName?: string; description?: string },
    provenance: Provenance,
  ) {
    const { files } = this.manifestFromIngested(ingested);
    const contentHash = sha256Stable(
      JSON.stringify({ metadata: ingested.metadata, files: [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) }),
    );
    const row = this.library.rowForInternal(itemId);
    if (row.category !== 'skill') throw new ValidationError('Existing item is not a skill bundle');
    const metadata: VersionContent = {
      category: 'skill',
      displayName: fields.displayName ?? row.display_name,
      ...(fields.description ? { description: fields.description } : row.description ? { description: row.description } : {}),
      provenance,
      skillFiles: files,
      skillMeta: ingested.metadata,
    };
    return this.library.updatePreparedItem(itemId, {
      expectedToken,
      contentHash,
      metadata,
      ...(fields.displayName ? { displayName: fields.displayName } : {}),
      ...(fields.description !== undefined ? { description: fields.description } : {}),
    });
  }

  async ingestZip(
    stream: NodeJS.ReadableStream,
    originalName: string,
    fields: { slug: string; displayName: string; description?: string },
  ) {
    const quarantine = this.ingestor.beginQuarantine();
    try {
      const safeName = originalName.split(/[\\/]/).pop() || 'bundle.zip';
      const zipPath = await this.ingestor.receiveZipStream(stream as Parameters<SkillIngestor['receiveZipStream']>[0], quarantine);
      const ingested = await this.ingestor.extractZip(zipPath, quarantine, safeName);
      return this.createFromIngested(ingested, fields, {
        source: 'upload',
        originalName: safeName,
        importedAt: new Date().toISOString(),
      });
    } finally {
      this.ingestor.disposeQuarantine(quarantine);
    }
  }

  async beginFolderUpload() {
    const quarantine = this.ingestor.beginQuarantine();
    return {
      quarantine,
      state: { files: 0, total: 0, paths: new Set<string>() },
      dispose: () => this.ingestor.disposeQuarantine(quarantine),
    };
  }

  finalizeFolderUpload(
    session: { quarantine: string; state: { files: number; total: number; paths: Set<string> } },
    fields: { slug: string; displayName: string; description?: string; rootName?: string },
  ) {
    const ingested = this.ingestor.scanFolder(session.quarantine, fields.rootName);
    const safeName = (ingested.originalName || 'folder').split(/[\\/]/).pop() || 'folder';
    return this.createFromIngested(
      ingested,
      fields,
      { source: 'upload', originalName: safeName, importedAt: new Date().toISOString() },
    );
  }

  private encodeTextToBlob(content: string): { hash: string; size: number } {
    const data = Buffer.from(content, 'utf8');
    if (data.length > SKILL_LIMITS.maxFileBytes) {
      throw new ValidationError(`Skill file exceeds ${SKILL_LIMITS.maxFileBytes} bytes`, { field: 'file' });
    }
    const result = this.blobs.put(data);
    return { hash: result.hash, size: data.length };
  }

  editBundle(itemId: string, rawInput: unknown) {
    const input = SkillBundleEditSchema.parse(rawInput);
    const row = this.library.rowForInternal(itemId);
    if (row.category !== 'skill') throw new ValidationError('Item is not a skill bundle');
    const latest = this.library.latestVersionForInternal(itemId);
    const meta = latest.metadata;
    if (!meta.skillFiles) throw new ValidationError('Skill bundle metadata is missing');
    const filesByPath = new Map<string, SkillFile>();
    for (const file of meta.skillFiles) filesByPath.set(file.path, { ...file });

    for (const deletePath of input.deletes) {
      const normalized = normalizeBundlePath(deletePath);
      if (normalized === 'SKILL.md') {
        throw new ValidationError('SKILL.md is required and cannot be deleted', { field: 'deletes', path: normalized });
      }
      if (!filesByPath.has(normalized)) {
        throw new ValidationError('Cannot delete a file that does not exist in the bundle', {
          field: 'deletes',
          path: normalized,
        });
      }
      filesByPath.delete(normalized);
    }
    for (const upsert of input.upserts) {
      const normalized = normalizeBundlePath(upsert.path);
      const existing = filesByPath.get(normalized);
      const blob = this.encodeTextToBlob(upsert.content);
      const executable = upsert.executable ?? existing?.executable ?? false;
      filesByPath.set(normalized, {
        path: normalized,
        hash: blob.hash,
        size: blob.size,
        mode: executable ? 0o755 : 0o644,
        executable,
        binary: isBinaryContent(Buffer.from(upsert.content, 'utf8')),
      });
    }
    const files = [...filesByPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    if (files.length > SKILL_LIMITS.maxFiles) {
      throw new ValidationError(`Bundle exceeds ${SKILL_LIMITS.maxFiles} files`, { field: 'files' });
    }
    const total = files.reduce((sum, file) => sum + file.size, 0);
    if (total > SKILL_LIMITS.maxBundleBytes) {
      throw new ValidationError(`Bundle exceeds ${SKILL_LIMITS.maxBundleBytes} bytes`, { field: 'files' });
    }
    const paths = new Set(files.map((f) => f.path));
    for (const file of files) {
      const parts = file.path.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        const parent = parts.slice(0, i).join('/');
        if (paths.has(parent)) {
          throw new ValidationError('Bundle path conflicts with a file path', { field: 'files', path: file.path });
        }
      }
    }
    const skillFile = files.find((file) => file.path === 'SKILL.md');
    if (!skillFile) throw new ValidationError('Skill bundle must contain SKILL.md at its root', { field: 'files' });
    let skillMeta = meta.skillMeta ?? {};
    if (input.upserts.some((u) => normalizeBundlePath(u.path) === 'SKILL.md')) {
      const blob = this.blobs.get(skillFile.hash);
      if (!blob) throw new ValidationError('SKILL.md content blob is missing');
      const { metadata } = parseFrontmatter(blob.toString('utf8'), 'SKILL.md');
      const required = metadata as { name?: unknown; description?: unknown };
      if (typeof required.name !== 'string' || required.name.trim() === '' || typeof required.description !== 'string' || required.description.trim() === '') {
        throw new ValidationError('SKILL.md frontmatter requires name and description', { field: 'SKILL.md' });
      }
      skillMeta = metadata;
    }
    const contentHash = sha256Stable(JSON.stringify({ metadata: skillMeta, files }));
    return this.library.updatePreparedItem(itemId, {
      expectedToken: input.expectedToken,
      contentHash,
      displayName: input.displayName,
      metadata: {
        category: 'skill',
        displayName: row.display_name,
        provenance: meta.provenance,
        skillFiles: files,
        skillMeta,
      },
    });
  }

  listFiles(itemId: string, versionId?: string): SkillFile[] {
    const row = this.library.rowForInternal(itemId);
    if (row.category !== 'skill') throw new ValidationError('Item is not a skill bundle');
    if (versionId) {
      const version = this.library.getVersion(itemId, versionId);
      const metadata = version.version.metadata as unknown as VersionContent;
      return (metadata.skillFiles ?? []).map((f) => SkillFileSchema.parse(f));
    }
    const latest = this.library.latestVersionForInternal(itemId);
    return (latest.metadata.skillFiles ?? []).map((f) => SkillFileSchema.parse(f));
  }

  readFile(itemId: string, rawPath: string, versionId?: string): SkillFileWithData {
    const normalized = normalizeBundlePath(rawPath);
    const row = this.library.rowForInternal(itemId);
    if (row.category !== 'skill') throw new ValidationError('Item is not a skill bundle');
    let metadata: VersionContent;
    if (versionId) {
      metadata = this.library.getVersion(itemId, versionId).version.metadata as unknown as VersionContent;
    } else {
      metadata = this.library.latestVersionForInternal(itemId).metadata;
    }
    const file = (metadata.skillFiles ?? []).find((f) => f.path === normalized);
    if (!file) throw new ValidationError('Skill file not found', { field: 'path' });
    const data = this.blobs.get(file.hash);
    if (!data) throw new ValidationError('Skill file content is missing', { field: 'path' });
    const binary = isBinaryContent(data);
    return { ...file, binary, data };
  }

  /** Validate SKILL.md metadata helper used by tests and imports. */
  validateFrontmatter(content: string): Record<string, unknown> {
    const { metadata } = parseFrontmatter(content, 'SKILL.md');
    if (typeof metadata.name !== 'string' || !metadata.name.trim() || typeof metadata.description !== 'string' || !metadata.description.trim()) {
      throw new ValidationError('SKILL.md frontmatter requires name and description', { field: 'SKILL.md' });
    }
    return metadata;
  }
}

function sha256Stable(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
