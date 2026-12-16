import type { CurrentRef } from '@changent/shared';
import type { CompileItemVersion, CompileRepository, CompiledManifest, CompilePreview } from './compiler.js';
import { Compiler, buildPreview } from './compiler.js';
import { AppError } from './errors.js';
import type { LibraryService, VersionContent } from './library.js';
import type { ProjectService } from './projects.js';
import type { SecretResolver } from './resolver.js';
import type { VersionStore } from './revisions.js';
import type { BlobStore } from './storage/blobs.js';
import type { Materializer } from './materializer.js';

export class LibraryCompileRepository implements CompileRepository {
  constructor(
    private readonly library: LibraryService,
    private readonly versions: VersionStore,
    private readonly blobs: BlobStore,
    private readonly materializer: Materializer,
  ) {}

  resolveItemVersion(itemId: string, versionId?: string | null): CompileItemVersion {
    let row: ReturnType<LibraryService['rowForInternal']>;
    try {
      row = this.library.rowForInternal(itemId);
    } catch {
      throw new AppError('validation_failed', `Library item not found: ${itemId}`, 400, { itemId });
    }
    let version = versionId ? this.versions.getById(versionId) : this.versions.getById(row.latest_version_id ?? '');
    if (version && (version.resourceType !== 'item' || version.resourceId !== itemId)) version = null;
    if (!version) {
      throw new AppError('validation_failed', `Item version not found for ${row.slug}`, 400, {
        itemId,
        ...(versionId ? { versionId } : {}),
      });
    }
    const meta = version.metadata as unknown as VersionContent;
    const contentBlob = (hash: string): string => {
      const data = this.blobs.get(hash);
      if (!data) throw new AppError('validation_failed', `Content is missing for ${row.slug}`, 400, { itemId });
      return data.toString('utf8');
    };
    const base = {
      itemId,
      versionId: version.id,
      versionNumber: version.versionNumber,
      versionContentHash: version.contentHash,
      slug: row.slug,
      displayName: row.display_name,
      archived: Boolean(row.archived_at),
    };
    const category = row.category;
    if (category === 'config') {
      if (!meta.configKey) throw new AppError('validation_failed', 'Config block is missing its key', 400, { itemId });
      return {
        ...base,
        category: 'config',
        configKey: meta.configKey,
        value: JSON.parse(contentBlob(version.contentHash)) as CompileItemVersionValue,
      };
    }
    if (category === 'context') {
      return { ...base, category: 'context', body: contentBlob(version.contentHash) };
    }
    if (category === 'agent') {
      return { ...base, category: 'agent', content: contentBlob(version.contentHash) };
    }
    if (category === 'skill') {
      const files = (meta.skillFiles ?? []).map((file) => {
        const data = this.blobs.get(file.hash);
        if (!data) throw new AppError('validation_failed', `Skill file content is missing for ${row.slug}`, 400, { itemId });
        return { ...file, data };
      });
      return {
        ...base,
        category: 'skill',
        skillMeta: meta.skillMeta ?? {},
        files,
      };
    }
    throw new AppError('validation_failed', `Unsupported item category for ${row.slug}`, 400, { itemId });
  }

  getManagedFiles(projectId: string): Array<{ path: string; contentHash: string }> {
    return this.materializer.managedFileHashes(projectId);
  }
}

type CompileItemVersionValue = Extract<CompileItemVersion, { category: 'config' }>['value'];

export class CompilerService {
  readonly compiler = new Compiler();
  readonly repository: LibraryCompileRepository;

  constructor(
    private readonly projects: ProjectService,
    library: LibraryService,
    versions: VersionStore,
    blobs: BlobStore,
    private readonly resolver: SecretResolver,
    private readonly materializer: Materializer,
  ) {
    this.repository = new LibraryCompileRepository(library, versions, blobs, materializer);
  }

  compileProject(projectId: string, options: { configPathManaged?: boolean; previousManaged?: Array<{ path: string; contentHash: string }> } = {}): CompiledManifest {
    const state = this.projects.getState(projectId);
    return this.compileRefs(projectId, state.current.refs, options);
  }

  compileRefs(projectId: string, refs: CurrentRef[], options: { configPathManaged?: boolean; previousManaged?: Array<{ path: string; contentHash: string }> } = {}): CompiledManifest {
    return this.compiler.compile(
      {
        projectId,
        refs,
        configPathManaged: options.configPathManaged ?? this.materializer.isConfigManaged(projectId),
      },
      this.repository,
      this.resolver,
    );
  }

  previewProject(projectId: string, options: { configPathManaged?: boolean } = {}): CompilePreview {
    const manifest = this.compileProject(projectId, options);
    const previous = this.materializer.managedFileHashes(projectId);
    return buildPreview(manifest, previous);
  }
}
