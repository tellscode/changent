import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import type { MetadataDatabase } from './storage/database.js';
import type { BlobStore } from './storage/blobs.js';
import { VaultUnavailableError } from './vault.js';

interface PreImageRow {
  id: string;
  project_id: string;
  path: string;
  kind: 'baseline' | 'drift';
  blob_hash: string;
  nonce: string;
  auth_tag: string;
  plaintext_size: number;
  created_at: string;
}

export interface PreImageMetadata {
  id: string;
  projectId: string;
  path: string;
  kind: 'baseline' | 'drift';
  plaintextSize: number;
  createdAt: string;
}

function preimageAad(projectId: string, path: string, kind: string): Buffer {
  return Buffer.from(`changent-preimage-v1|${projectId}|${path}|${kind}`, 'utf8');
}

/**
 * Encrypted safety backups for existing config takeover and drift resolution.
 * Ciphertext is stored as opaque content-addressed blobs; decryption is only
 * available to server-side restore paths.
 */
export class PreImageStore {
  constructor(
    private readonly database: MetadataDatabase,
    private readonly blobs: BlobStore,
    private readonly keyPath: string,
  ) {}

  private requireKey(): Buffer {
    try {
      const st = lstatSync(this.keyPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size !== 32) {
        throw new VaultUnavailableError('Credential vault is unavailable: master key missing or invalid');
      }
      const key = readFileSync(this.keyPath);
      if (key.length !== 32) throw new VaultUnavailableError('Credential vault is unavailable: master key invalid');
      return key;
    } catch (error) {
      if (error instanceof VaultUnavailableError) throw error;
      throw new VaultUnavailableError('Credential vault is unavailable: master key missing or invalid');
    }
  }

  capture(projectId: string, path: string, data: Buffer, kind: 'baseline' | 'drift'): PreImageMetadata {
    const key = this.requireKey();
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(preimageAad(projectId, path, kind));
    const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
    const tag = cipher.getAuthTag();
    const blob = this.blobs.put(ciphertext);
    const id = `pre_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    this.database.db
      .prepare(
        `INSERT INTO pre_images (id, project_id, path, kind, blob_hash, nonce, auth_tag, plaintext_size, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        projectId,
        path,
        kind,
        blob.hash,
        nonce.toString('base64'),
        tag.toString('base64'),
        data.length,
        createdAt,
      );
    return { id, projectId, path, kind, plaintextSize: data.length, createdAt };
  }

  listMetadata(projectId: string): PreImageMetadata[] {
    const rows = this.database.db
      .prepare('SELECT * FROM pre_images WHERE project_id = ? ORDER BY created_at DESC, id DESC')
      .all(projectId) as PreImageRow[];
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      path: row.path,
      kind: row.kind,
      plaintextSize: row.plaintext_size,
      createdAt: row.created_at,
    }));
  }

  getMetadata(id: string): PreImageMetadata | null {
    const row = this.database.db.prepare('SELECT * FROM pre_images WHERE id = ?').get(id) as PreImageRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      projectId: row.project_id,
      path: row.path,
      kind: row.kind,
      plaintextSize: row.plaintext_size,
      createdAt: row.created_at,
    };
  }

  /** Server-side restore-only decryption. Never expose this through HTTP serializers. */
  revealForRestore(id: string): Buffer {
    const row = this.database.db.prepare('SELECT * FROM pre_images WHERE id = ?').get(id) as PreImageRow | undefined;
    if (!row) throw new VaultUnavailableError('Pre-image is unavailable');
    const key = this.requireKey();
    const blob = this.blobs.get(row.blob_hash);
    if (!blob) throw new VaultUnavailableError('Pre-image is unavailable');
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(row.nonce, 'base64'));
      decipher.setAAD(preimageAad(row.project_id, row.path, row.kind));
      decipher.setAuthTag(Buffer.from(row.auth_tag, 'base64'));
      return Buffer.concat([decipher.update(blob), decipher.final()]);
    } catch {
      throw new VaultUnavailableError('Pre-image failed integrity verification');
    }
  }
}
