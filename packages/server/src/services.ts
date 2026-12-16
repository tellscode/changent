import { join } from 'node:path';
import type { ServerConfig } from './config.js';
import { LibraryService } from './library.js';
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
  close: () => void;
}

export function createServices(dataDir: string, _config?: ServerConfig): AppServices {
  const database = new MetadataDatabase({ dataDir });
  const blobs = new BlobStore({ dataDir });
  blobs.cleanupTemps();
  const revisions = new RevisionService(database);
  const versions = new VersionStore(database);
  const library = new LibraryService(database, blobs, revisions, versions);
  return {
    dataDir,
    database,
    blobs,
    revisions,
    versions,
    library,
    close: () => database.close(),
  };
}

// Re-exported for tests that build services against a custom data path.
export { join as joinPath };
