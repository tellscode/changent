import { join } from 'node:path';
import type { ServerConfig } from './config.js';
import { LibraryService } from './library.js';
import { ProfileService } from './profiles.js';
import { ProjectService } from './projects.js';
import { TargetResolver } from './targets.js';
import { CredentialVault } from './vault.js';
import { CompilerService } from './compiler-service.js';
import { Materializer } from './materializer.js';
import { ApplyEngine } from './apply-engine.js';
import { GitHubImporter } from './github-import.js';
import { PreImageStore } from './preimages.js';
import { SecretResolver } from './resolver.js';
import { SkillIngestor } from './skill-ingest.js';
import { SkillService } from './skill-service.js';
import { RevisionService, VersionStore } from './revisions.js';
import { BlobStore } from './storage/blobs.js';
import { MetadataDatabase } from './storage/database.js';

export interface AppServices {
  dataDir: string;
  database: MetadataDatabase;
  blobs: BlobStore;
  revisions: RevisionService;
  versions: VersionStore;
  library: LibraryService;
  profiles: ProfileService;
  resolver: TargetResolver;
  projects: ProjectService;
  vault: CredentialVault;
  secretResolver: SecretResolver;
  compiler: CompilerService;
  preImages: PreImageStore;
  materializer: Materializer;
  applyEngine: ApplyEngine;
  ingestor: SkillIngestor;
  skills: SkillService;
  githubImporter: GitHubImporter;
  close: () => void;
}

export function createServices(dataDir: string, config?: ServerConfig): AppServices {
  const database = new MetadataDatabase({ dataDir });
  const blobs = new BlobStore({ dataDir });
  blobs.cleanupTemps();
  const revisions = new RevisionService(database);
  const versions = new VersionStore(database);
  const library = new LibraryService(database, blobs, revisions, versions);
  const profiles = new ProfileService(database, library, revisions);
  const resolver = new TargetResolver(
    config?.manifestPath ?? join(dataDir, 'access.json'),
    config?.targetsRoot ?? join(dataDir, 'targets'),
  );
  const projects = new ProjectService(database, revisions, library, profiles, () => resolver.listProjects());
  const masterKeyPath = config?.masterKeyPath ?? join(dataDir, '..', 'master.key');
  const vault = new CredentialVault(database, revisions, masterKeyPath, library);
  const preImages = new PreImageStore(database, blobs, masterKeyPath);
  const materializer = new Materializer(database, resolver, preImages);
  const secretResolver = new SecretResolver(vault);
  const compiler = new CompilerService(projects, library, versions, blobs, secretResolver, materializer);
  const applyEngine = new ApplyEngine({ database, projects, compiler, materializer, revisions, blobs, resolver, preImages, secretResolver });
  library.onChange = (event) => applyEngine.handleEvent(event);
  vault.onChange = (event) => applyEngine.handleEvent(event);
  projects.onChange = (event) => applyEngine.handleEvent(event);
  const ingestor = new SkillIngestor(dataDir);
  const skills = new SkillService(blobs, library, ingestor);
  const githubImporter = new GitHubImporter(library, skills, blobs, ingestor);
  return {
    dataDir,
    database,
    blobs,
    revisions,
    versions,
    library,
    profiles,
    resolver,
    projects,
    vault,
    secretResolver,
    compiler,
    preImages,
    materializer,
    applyEngine,
    ingestor,
    skills,
    githubImporter,
    close: () => database.close(),
  };
}

// Re-exported for tests that build services against a custom data path.
export { join as joinPath };
