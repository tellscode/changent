import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  SetCredentialSchema,
  UUID_RE,
  type CredentialScope,
  type CredentialSummary,
  type CredentialUsage,
} from '@changent/shared';
import { AppError, NotFoundError } from './errors.js';
import { validation } from './http-errors.js';
import type { LibraryService } from './library.js';
import type { RevisionService } from './revisions.js';
import type { MetadataDatabase } from './storage/database.js';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import type { ApplyTriggerEvent } from './apply-events.js';
import { dirname } from 'node:path';

export interface VaultStatus {
  status: 'available' | 'unavailable';
  reason?: string;
}

interface CredentialRow {
  name: string;
  scope: CredentialScope;
  project_id: string;
  ciphertext: string;
  nonce: string;
  auth_tag: string;
  created_at: string;
  updated_at: string;
}

export class VaultUnavailableError extends AppError {
  constructor(message = 'Credential vault is unavailable') {
    super('vault_unavailable', message, 503);
  }
}

const SECRET_TOKEN_RE = /\{\{secret:([A-Za-z][A-Za-z0-9_.-]{0,127})\}\}/g;

function namesInTemplate(template: string): string[] {
  const unescaped = template.replace(/\{\{\{\{secret:[^}]*\}\}\}\}/g, '');
  const names = new Set<string>();
  for (const match of unescaped.matchAll(SECRET_TOKEN_RE)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names];
}

function aadFor(scope: CredentialScope, projectId: string, name: string): Buffer {
  return Buffer.from(`changent-credential-v1|${scope}|${projectId}|${name}`, 'utf8');
}

/**
 * AES-256-GCM credential vault. The master key is only read from the secret
 * mount; plaintext values are returned only by server-side `resolve` methods.
 */
export class CredentialVault {
  onChange?: (event: ApplyTriggerEvent) => void;

  constructor(
    private readonly database: MetadataDatabase,
    private readonly revisions: RevisionService,
    private readonly keyPath: string,
    private readonly library: LibraryService,
  ) {}

  private readKey(): { key: Buffer | null; reason?: string } {
    try {
      const st = lstatSync(this.keyPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { key: null, reason: 'master key is missing or unreadable' };
      }
      if (st.size !== 32) {
        return { key: null, reason: 'master key has an invalid length' };
      }
      const key = readFileSync(this.keyPath);
      if (key.length !== 32) return { key: null, reason: 'master key has an invalid length' };
      return { key };
    } catch {
      return { key: null, reason: 'master key is missing or unreadable' };
    }
  }

  private decryptRow(row: CredentialRow, key: Buffer): string {
    try {
      const nonce = Buffer.from(row.nonce, 'base64');
      const tag = Buffer.from(row.auth_tag, 'base64');
      const ciphertext = Buffer.from(row.ciphertext, 'base64');
      if (nonce.length !== 12 || tag.length !== 16) throw new Error('bad envelope');
      const decipher = createDecipheriv('aes-256-gcm', key, nonce);
      decipher.setAAD(aadFor(row.scope, row.project_id, row.name));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return plaintext.toString('utf8');
    } catch {
      throw new VaultUnavailableError('Credential vault failed integrity verification');
    }
  }

  /** Validate key availability and authenticate all stored ciphertexts. */
  status(): VaultStatus {
    const { key, reason } = this.readKey();
    if (!key) return { status: 'unavailable', reason };
    const rows = this.database.db.prepare('SELECT * FROM credentials').all() as CredentialRow[];
    for (const row of rows) {
      try {
        this.decryptRow(row, key);
      } catch {
        return { status: 'unavailable', reason: 'stored credential data failed integrity verification' };
      }
    }
    return { status: 'available' };
  }

  private requireKey(): Buffer {
    const { key } = this.readKey();
    if (!key) throw new VaultUnavailableError('Credential vault is unavailable: master key missing or invalid');
    return key;
  }

  private row(scope: CredentialScope, projectId: string | null, name: string): CredentialRow | undefined {
    return this.database.db
      .prepare('SELECT * FROM credentials WHERE scope = ? AND project_id = ? AND name = ?')
      .get(scope, scope === 'project' ? (projectId ?? '') : '', name) as CredentialRow | undefined;
  }

  private usage(name: string): CredentialUsage {
    const items: CredentialUsage['items'] = [];
    const allItems = this.library.listItems({ limit: 200, offset: 0 }).items;
    const itemIds = new Set<string>();
    for (const item of allItems) {
      if (namesInTemplate(this.library.templateTextForItem(item.id)).includes(name)) {
        itemIds.add(item.id);
        items.push({ id: item.id, displayName: item.displayName, category: item.category });
      }
    }
    const projects = new Set<string>();
    const rows = this.database.db.prepare('SELECT project_id, current_json FROM project_states').all() as Array<{
      project_id: string;
      current_json: string;
    }>;
    for (const row of rows) {
      const current = JSON.parse(row.current_json) as { refs: Array<{ itemId: string }> };
      if (current.refs.some((ref) => itemIds.has(ref.itemId))) projects.add(row.project_id);
    }
    return { items: items.sort((a, b) => a.displayName.localeCompare(b.displayName)), projects: [...projects].sort() };
  }

  private summary(row: CredentialRow): CredentialSummary {
    return {
      name: row.name,
      scope: row.scope,
      projectId: row.scope === 'project' ? row.project_id : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      usage: this.usage(row.name),
    };
  }

  listCredentials(filter: { scope?: CredentialScope; projectId?: string } = {}): CredentialSummary[] {
    let rows: CredentialRow[];
    if (filter.scope === 'global') {
      rows = this.database.db
        .prepare("SELECT * FROM credentials WHERE scope = 'global' ORDER BY name")
        .all() as CredentialRow[];
    } else if (filter.scope === 'project') {
      rows = filter.projectId
        ? (this.database.db
            .prepare("SELECT * FROM credentials WHERE scope = 'project' AND project_id = ? ORDER BY name")
            .all(filter.projectId) as CredentialRow[])
        : (this.database.db
            .prepare("SELECT * FROM credentials WHERE scope = 'project' ORDER BY project_id, name")
            .all() as CredentialRow[]);
    } else {
      rows = this.database.db
        .prepare('SELECT * FROM credentials ORDER BY project_id, scope, name')
        .all() as CredentialRow[];
    }
    return rows.map((row) => this.summary(row));
  }

  setCredential(rawInput: unknown): CredentialSummary {
    const input = SetCredentialSchema.parse(rawInput);
    if (input.scope === 'project' && input.projectId && !UUID_RE.test(input.projectId)) {
      throw validation('projectId must be a project UUID', { field: 'projectId' });
    }
    if (Buffer.byteLength(input.value, 'utf8') > 64 * 1024) {
      throw validation('Credential value is too large', { field: 'value' });
    }
    if (this.status().status === 'unavailable') throw new VaultUnavailableError();
    const key = this.requireKey();
    const projectId = input.scope === 'project' ? (input.projectId ?? '') : '';
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aadFor(input.scope, projectId, input.name));
    const ciphertext = Buffer.concat([cipher.update(input.value, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const now = new Date().toISOString();
    const existing = this.row(input.scope, projectId || null, input.name);
    const result = this.database.transaction(() => {
      if (existing) {
        this.database.db
          .prepare(
            `UPDATE credentials SET ciphertext = ?, nonce = ?, auth_tag = ?, updated_at = ?
             WHERE scope = ? AND project_id = ? AND name = ?`,
          )
          .run(ciphertext.toString('base64'), nonce.toString('base64'), tag.toString('base64'), now, input.scope, projectId, input.name);
      } else {
        this.database.db
          .prepare(
            `INSERT INTO credentials (name, scope, project_id, ciphertext, nonce, auth_tag, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.name,
            input.scope,
            projectId,
            ciphertext.toString('base64'),
            nonce.toString('base64'),
            tag.toString('base64'),
            now,
            now,
          );
      }
      this.revisions.append({
        kind: 'credential.set',
        credentialId: `${input.scope}:${projectId}:${input.name}`,
        payload: {
          name: input.name,
          scope: input.scope,
          projectId: input.scope === 'project' ? projectId : null,
          action: existing ? 'replaced' : 'created',
          hasValue: true,
        },
      });
      return this.summary(this.row(input.scope, projectId || null, input.name)!);
    });
    this.onChange?.({ type: 'credential.changed', name: input.name });
    return result;
  }

  deleteCredential(input: { name: string; scope?: CredentialScope; projectId?: string }): {
    name: string;
    scope: CredentialScope;
    projectId: string | null;
    usage: CredentialUsage;
  } {
    const scope = input.scope ?? 'global';
    const projectId = scope === 'project' ? (input.projectId ?? '') : '';
    if (scope === 'project' && !projectId) throw validation('projectId is required for project scope', { field: 'projectId' });
    if (this.status().status === 'unavailable') throw new VaultUnavailableError();
    const existing = this.row(scope, projectId || null, input.name);
    if (!existing) throw new NotFoundError('Credential not found');
    const usage = this.usage(input.name);
    this.database.transaction(() => {
      this.database.db
        .prepare('DELETE FROM credentials WHERE scope = ? AND project_id = ? AND name = ?')
        .run(scope, projectId, input.name);
      this.revisions.append({
        kind: 'credential.deleted',
        credentialId: `${scope}:${projectId}:${input.name}`,
        payload: {
          name: input.name,
          scope,
          projectId: scope === 'project' ? projectId : null,
          action: 'deleted',
          hasValue: false,
        },
      });
    });
    this.onChange?.({ type: 'credential.changed', name: input.name });
    return {
      name: input.name,
      scope,
      projectId: scope === 'project' ? projectId : null,
      usage,
    };
  }

  /**
   * Server-side-only resolution: project override takes precedence over global.
   * Never expose this result through HTTP serializers or logs.
   */
  resolveValue(name: string, projectId?: string | null): string | null {
    const { key, reason } = this.readKey();
    if (!key) throw new VaultUnavailableError(`Credential vault is unavailable: ${reason ?? 'master key missing'}`);
    if (projectId) {
      const override = this.row('project', projectId, name);
      if (override) return this.decryptRow(override, key);
    }
    const global = this.row('global', null, name);
    if (global) return this.decryptRow(global, key);
    return null;
  }

  hasCredential(name: string, projectId?: string | null): boolean {
    if (projectId && this.row('project', projectId, name)) return true;
    return Boolean(this.row('global', null, name));
  }

  usageFor(name: string): CredentialUsage {
    return this.usage(name);
  }

  /** Ensure the key directory exists for host tooling defaults (does not create keys). */
  static ensureKeyDirectory(keyPath: string): void {
    const dir = dirname(keyPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    }
  }
}
