import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RevisionRedactionError,
  assertStateToken,
  stateTokenFor,
  validateRevisionPayload,
} from '@changent/shared';
import { MetadataDatabase } from '../src/storage/database.js';
import { RevisionService, StateTokenService, VersionStore } from '../src/revisions.js';
import { StaleStateError } from '../src/errors.js';

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'changent-rev-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('revisions and immutable versions', () => {
  it('appends monotonically and stably across restart, and rejects SQL mutation', () => {
    const dataDir = tempDir();
    let db = new MetadataDatabase({ dataDir });
    let revisions = new RevisionService(db);
    const r1 = revisions.append({ kind: 'system', payload: { note: 'first' } });
    const r2 = revisions.append({ kind: 'system', payload: { note: 'second' }, parentSeq: r1.seq });
    expect(r1.seq).toBe(1);
    expect(r2.seq).toBe(2);
    expect(r2.parentSeq).toBe(1);
    expect(r2.id).toMatch(/^rev_/);
    const services = new VersionStore(db);
    const v1 = services.append({
      resourceType: 'item',
      resourceId: 'item-1',
      contentHash: 'a'.repeat(64),
      metadata: { slug: 'alpha' },
    });
    const v2 = services.append({
      resourceType: 'item',
      resourceId: 'item-1',
      contentHash: 'b'.repeat(64),
      metadata: { slug: 'alpha' },
    });
    expect(v1.versionNumber).toBe(1);
    expect(v2.versionNumber).toBe(2);
    expect(services.list('item', 'item-1').map((v) => v.id)).toEqual([v2.id, v1.id]);
    db.close();

    db = new MetadataDatabase({ dataDir });
    revisions = new RevisionService(db);
    const r3 = revisions.append({ kind: 'system', payload: {} });
    expect(r3.seq).toBe(3);
    const versions = new VersionStore(db);
    expect(versions.getById(v1.id)?.contentHash).toBe('a'.repeat(64));
    expect(versions.latest('item', 'item-1')?.id).toBe(v2.id);

    expect(() =>
      db.db.prepare("UPDATE revisions SET payload_json = '{}' WHERE id = ?").run(r1.id),
    ).toThrow(/append-only/);
    expect(() => db.db.prepare('DELETE FROM revisions WHERE id = ?').run(r1.id)).toThrow(/append-only/);
    expect(() =>
      db.db.prepare("UPDATE versions SET content_hash = 'x' WHERE id = ?").run(v1.id),
    ).toThrow(/immutable/);
    expect(() => db.db.prepare('DELETE FROM versions WHERE id = ?').run(v1.id)).toThrow(/immutable/);
    db.close();
  });

  it('validates revision payloads against credential material', () => {
    expect(() => validateRevisionPayload({ name: 'x', scope: 'global' })).not.toThrow();
    expect(() => validateRevisionPayload({ template: '{{secret:foo}}' })).not.toThrow();
    const badPayloads = [
      { secretValue: 'abc' },
      { credential: { value: 'abc' } },
      { credentialValue: 'abc' },
      { nested: [{ password: 'abc' }] },
      { secret: { body: 'abc' } },
      { value: { credential: { value: 'abc' } } },
    ];
    for (const payload of badPayloads) {
      expect(() => validateRevisionPayload(payload)).toThrow(RevisionRedactionError);
    }
    const dir = tempDir();
    const db = new MetadataDatabase({ dataDir: dir });
    const service = new RevisionService(db);
    expect(() => service.append({ kind: 'credential.set', payload: { credential: { value: 'SENTINEL' } } })).toThrow(
      RevisionRedactionError,
    );
    expect(service.list().total).toBe(0);
    expect(() =>
      service.append({ kind: 'not-a-kind' as never, payload: {} }),
    ).toThrow();
    expect(service.list().total).toBe(0);
    db.close();
  });

  it('rejects mutations with wrong expected token without appending history', () => {
    const dir = tempDir();
    const db = new MetadataDatabase({ dataDir: dir });
    const service = new RevisionService(db);
    const r1 = service.append({ kind: 'current.updated', projectId: 'p1', payload: {} });
    const tokens = new StateTokenService();
    expect(() => tokens.require(r1.seq, stateTokenFor(r1.seq))).not.toThrow();
    expect(() => tokens.require(r1.seq, undefined)).not.toThrow();
    expect(() => tokens.require(r1.seq, 'rev:999')).toThrow(StaleStateError);
    expect(() => assertStateToken(r1.seq, 'rev:999')).toThrow();
    // Simulate concurrent writers that captured the same token: first wins, second goes stale.
    let current = r1.seq;
    const captured = stateTokenFor(current);
    current = service.append({ kind: 'current.updated', projectId: 'p1', payload: {} }).seq;
    expect(() => tokens.require(current, captured)).toThrow(StaleStateError);
    expect(service.listForProject('p1').total).toBe(2);
    db.close();
  });

  it('supports generic restore revisions without modifying earlier history', () => {
    const dir = tempDir();
    const db = new MetadataDatabase({ dataDir: dir });
    const service = new RevisionService(db);
    const original = service.append({ kind: 'item.versioned', itemId: 'i1', payload: { version: 1 } });
    service.append({ kind: 'item.versioned', itemId: 'i1', payload: { version: 2 } });
    const restored = service.appendRestore({
      kind: 'item.restored',
      itemId: 'i1',
      restoredFrom: original.id,
      payload: { version: 1 },
    });
    expect(restored.restoredFrom).toBe(original.id);
    expect(restored.seq).toBe(3);
    expect(service.get(original.id)).toMatchObject({ payload: { version: 1 } });
    expect(service.getBySeq(2)).toMatchObject({ payload: { version: 2 } });
    expect(() => service.appendRestore({ kind: 'item.restored', restoredFrom: '', payload: {} })).toThrow();
    db.close();
  });

  it('bounds and paginates revision listings', () => {
    const dir = tempDir();
    const db = new MetadataDatabase({ dataDir: dir });
    const service = new RevisionService(db);
    for (let i = 0; i < 12; i += 1) {
      service.append({ kind: 'system', payload: { i } });
    }
    const page1 = service.list({ limit: 5, offset: 0 });
    expect(page1.items.length).toBe(5);
    expect(page1.total).toBe(12);
    expect(page1.nextOffset).toBe(5);
    const page2 = service.list({ limit: 5, offset: 5 });
    expect(page2.items.length).toBe(5);
    expect(page2.nextOffset).toBe(10);
    const page3 = service.list({ limit: 5, offset: 10 });
    expect(page3.items.length).toBe(2);
    expect(page3.nextOffset).toBeNull();
    expect(() => service.list({ limit: 201 })).toThrow();
    expect(() => service.list({ limit: 0 })).toThrow();
    expect(() => service.list({ offset: -1 })).toThrow();
    const defaults = service.list();
    expect(defaults.limit).toBe(50);
    expect(defaults.items.length).toBe(12);
    db.close();
  });
});
