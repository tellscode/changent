import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTemplate, findCredentialNames, type JsonValue } from '@changent/shared';
import { SecretResolver, collectResolutionErrors, type SecretLookup } from '../src/resolver.js';
import { AppError } from '../src/errors.js';
import { createServices } from '../src/services.js';
import type { ServerConfig } from '../src/config.js';

const PID = '11111111-1111-4111-8111-111111111111';
const SENTINEL = 'SENTINEL-RESOLVER-3c1d5e7f';
const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

class FakeLookup implements SecretLookup {
  constructor(private readonly values: Record<string, string>, private readonly overrides: Record<string, string> = {}) {}
  resolveValue(name: string, projectId?: string | null): string | null {
    if (projectId && this.overrides[`${projectId}:${name}`] !== undefined) {
      return this.overrides[`${projectId}:${name}`]!;
    }
    return this.values[name] ?? null;
  }
}

describe('placeholder grammar', () => {
  it('renders valid placeholders and escaped literals in one pass', () => {
    const lookup = new FakeLookup({ API_KEY: 'secret', 'some-service.token': 'tok', A1: 'v' });
    const resolver = new SecretResolver(lookup);
    expect(resolver.resolveTextStrict('a {{secret:API_KEY}} b', PID)).toEqual({
      text: 'a secret b',
      secretBearing: true,
      references: ['API_KEY'],
    });
    expect(resolver.resolveTextStrict('{{secret:some-service.token}}', PID).text).toBe('tok');
    expect(resolver.resolveTextStrict('{{secret:A1}}', PID).text).toBe('v');
    const escaped = resolver.resolveTextStrict('literal {{{{secret:API_KEY}}}} and {{secret:A1}}', PID);
    expect(escaped.text).toBe('literal {{secret:API_KEY}} and v');
    expect(escaped.secretBearing).toBe(true);
    expect(escaped.references).toEqual(['A1']);
    const pureEscaped = resolver.resolveTextStrict('{{{{secret:API_KEY}}}}', PID);
    expect(pureEscaped).toEqual({ text: '{{secret:API_KEY}}', secretBearing: false, references: [] });
    // ordinary braces untouched
    expect(resolver.resolveTextStrict('{{ not a secret }} {{foo}}', PID).text).toBe('{{ not a secret }} {{foo}}');
    // names are case-sensitive
    expect(resolver.resolveText('{{secret:api_key}}', PID).problems[0]).toMatchObject({ kind: 'missing', name: 'api_key' });
  });

  it('inserts credential values literally and never rescans them', () => {
    const resolver = new SecretResolver(new FakeLookup({ A: '{{secret:B}}', B: 'other' }));
    const result = resolver.resolveTextStrict('{{secret:A}}', PID);
    expect(result.text).toBe('{{secret:B}}');
    expect(result.references).toEqual(['A']);
    expect(result.secretBearing).toBe(true);
  });

  it('escapes quotes and newlines structurally in JSON string nodes', () => {
    const tricky = '"quoted" \\ slash\nline\ttab\r\nend';
    const resolver = new SecretResolver(new FakeLookup({ V: tricky }));
    const input: JsonValue = { key: 'prefix {{secret:V}} suffix', nested: ['{{secret:V}}', 1, true, null] };
    const resolved = resolver.resolveJsonStrict(input, PID);
    expect(resolved.secretBearing).toBe(true);
    const serialized = JSON.stringify(resolved.value);
    const parsed = JSON.parse(serialized) as { key: string; nested: JsonValue[] };
    expect(parsed.key).toBe(`prefix ${tricky} suffix`);
    expect(parsed.nested[0]).toBe(tricky);
    expect(resolver.resolveJsonStrict({ untouched: null } as JsonValue, PID).value).toEqual({ untouched: null });
  });

  it('reports malformed, unclosed, and invalid names without values', () => {
    const malformed = [
      '{{secret: name}}',
      '{{ secret:name}}',
      '{{secret :name}}',
      '{{secret:}}',
      '{{secret:9bad}}',
      '{{secret:_bad}}',
      '{{secret:bad/name}}',
      '{{secret:a b}}',
      `{{secret:${'a'.repeat(129)}}}`,
      '{{{{secret:bad name}}}}',
    ];
    for (const template of malformed) {
      const parsed = parseTemplate(template);
      expect(parsed.problems.length, template).toBeGreaterThan(0);
      expect(parsed.problems[0]!.kind, template).toBe('malformed');
    }
    for (const template of ['{{secret:name', '{{secret:name}', '{{{{secret:name}}}', 'pre {{secret:foo bar']) {
      const parsed = parseTemplate(template);
      expect(parsed.problems.length, template).toBeGreaterThan(0);
      expect(parsed.problems[0]!.kind, template).toBe('unclosed');
    }
    const resolver = new SecretResolver(new FakeLookup({ API_KEY: SENTINEL }));
    const res = resolver.resolveText('{{secret:API_KEY}} {{secret:missing_one}} {{secret:missing.two}} {{secret:bad/name}}', PID);
    expect(res.text).toBeNull();
    expect(res.problems.map((p) => p.kind)).toContain('missing');
    expect(JSON.stringify(res.problems)).not.toContain(SENTINEL);
    let error: unknown;
    try {
      resolver.resolveTextStrict('{{secret:API_KEY}} {{secret:missing_one}} {{secret:missing.two}}', PID);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('secret_missing');
    expect((error as AppError).details).toMatchObject({ missing: ['missing.two', 'missing_one'] });
    expect(JSON.stringify((error as AppError).details)).not.toContain(SENTINEL);
    // Equal max-length name is accepted.
    const maxName = 'A' + 'b'.repeat(126) + '1';
    expect(findCredentialNames(`{{secret:${maxName}}}`)).toEqual([maxName]);
  });

  it('collects resolution errors across JSON paths and reports vault unavailability separately', () => {
    const resolver = new SecretResolver(new FakeLookup({ OK: 'x' }));
    const res = resolver.resolveJson({ a: '{{secret:MISSING_A}}', b: ['{{secret:MISSING_B}}', '{{secret:OK}}'] }, PID);
    expect(res.value).toEqual({ a: '{{secret:MISSING_A}}', b: ['{{secret:MISSING_B}}', '{{secret:OK}}'] });
    expect(res.problems.filter((p) => p.kind === 'missing').map((p) => p.name).sort()).toEqual(['MISSING_A', 'MISSING_B']);
    const malformed = resolver.resolveJson({ a: '{{secret:bad/name}}' }, PID);
    expect(malformed.problems[0]).toMatchObject({ kind: 'malformed', path: 'a' });

    const unavailableLookup: SecretLookup = {
      resolveValue: () => {
        throw new AppError('vault_unavailable', 'Credential vault is unavailable', 503);
      },
    };
    const vaultResolver = new SecretResolver(unavailableLookup);
    const unavailable = vaultResolver.resolveText('{{secret:ANY}}', PID);
    expect(unavailable.problems.some((p) => p.kind === 'vault_unavailable')).toBe(true);
    expect(unavailable.problems.some((p) => p.kind === 'missing')).toBe(false);
    expect(() => vaultResolver.resolveTextStrict('{{secret:ANY}}', PID)).toThrow(/vault is unavailable/i);
    expect((() => {
      try {
        vaultResolver.resolveTextStrict('{{secret:ANY}}', PID);
      } catch (e) {
        return (e as AppError).code;
      }
      return '';
    })()).toBe('vault_unavailable');
  });

  it('bypasses binary buffers and resolves UTF-8 text buffers', () => {
    const resolver = new SecretResolver(new FakeLookup({ API_KEY: SENTINEL }));
    const binary = Buffer.from([0x00, 0xff, 0x7b, 0x7b]);
    const binResult = resolver.resolveBufferStrict({ bytes: binary, binary: true }, PID);
    expect(binResult.bytes.equals(binary)).toBe(true);
    expect(binResult.secretBearing).toBe(false);
    const text = resolver.resolveBufferStrict({ bytes: Buffer.from('key={{secret:API_KEY}}'), binary: false }, PID);
    expect(text.bytes.toString('utf8')).toBe(`key=${SENTINEL}`);
    expect(text.secretBearing).toBe(true);
    const invalidUtf8 = resolver.resolveBuffer({ bytes: Buffer.from([0xc3, 0x28]), binary: false }, PID);
    expect(invalidUtf8.problems.length).toBeGreaterThan(0);
  });

  it('resolves project override before global through the real vault and keeps sentinel out of errors/previews', () => {
    const dir = mkdtempSync(join(tmpdir(), 'changent-resolver-'));
    temps.push(dir);
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const keyPath = join(dir, 'master.key');
    writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
    chmodSync(keyPath, 0o600);
    const manifestPath = join(dir, 'access.json');
    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, projects: [] }));
    const config: ServerConfig = {
      port: 0,
      host: '127.0.0.1',
      dataDir,
      targetsRoot: join(dir, 'targets'),
      manifestPath,
      masterKeyPath: keyPath,
      allowedHosts: [],
      version: '1.0.0',
    };
    const svc = createServices(dataDir, config);
    svc.vault.setCredential({ name: 'API_KEY', value: SENTINEL, scope: 'global' });
    svc.vault.setCredential({ name: 'API_KEY', value: `${SENTINEL}-override`, scope: 'project', projectId: PID });
    const resolver = new SecretResolver(svc.vault);
    expect(resolver.resolveTextStrict('{{secret:API_KEY}}', PID).text).toBe(`${SENTINEL}-override`);
    expect(resolver.resolveTextStrict('{{secret:API_KEY}}').text).toBe(SENTINEL);
    const missingRes = resolver.resolveText('{{secret:API_KEY}} {{secret:ABSENT}}', PID);
    expect(missingRes.problems[0]).toMatchObject({ kind: 'missing', name: 'ABSENT' });
    expect(JSON.stringify(missingRes.problems)).not.toContain(SENTINEL);
    const preview = svc.library.createItem({
      category: 'config',
      slug: 'cfg',
      displayName: 'Cfg',
      configKey: 'provider',
      value: { apiKey: '{{secret:API_KEY}}' },
    });
    expect(JSON.stringify(svc.library.getItem(preview.id))).not.toContain(SENTINEL);
    expect(JSON.stringify(svc.revisions.list().items)).not.toContain(SENTINEL);
    expect(JSON.stringify(svc.vault.listCredentials())).not.toContain(SENTINEL);
    // Preview/diff from logical templates keeps placeholders only.
    expect(JSON.stringify(preview.content)).toBe(JSON.stringify({ configKey: 'provider', value: { apiKey: '{{secret:API_KEY}}' } }));
    svc.close();
  });
});

describe('resolver coverage branches', () => {
  it('covers JSON keys, primitives, duplicate keys, strict errors, and non-AppError lookup failures', () => {
    const resolver = new SecretResolver(new FakeLookup({ A: 'same', B: 'same' }));
    // Keys with placeholders and duplicate resolved keys
    const duplicate = resolver.resolveJson({ '{{secret:A}}': 1, '{{secret:B}}': 2 }, PID);
    expect(duplicate.problems.some((p) => /duplicate JSON object key/.test(p.message))).toBe(true);
    const keyProblem = resolver.resolveJson({ '{{secret:missing}}': 'value' }, PID);
    expect(keyProblem.problems[0]?.path).toContain('<key>');
    const keyMalformed = resolver.resolveJson({ '{{secret:bad/name}}': 'v' }, PID);
    expect(keyMalformed.problems.length).toBeGreaterThan(0);
    const primitives = resolver.resolveJson({ n: 1, b: true, zero: null, arr: [null, 2, 'x'] } as JsonValue, PID);
    expect(primitives.value).toEqual({ n: 1, b: true, zero: null, arr: [null, 2, 'x'] });
    expect(() => resolver.resolveJsonStrict({ a: '{{secret:missing}}' }, PID)).toThrow(/Missing credential/);
    expect(() => resolver.resolveJsonStrict({ a: '{{secret:bad/name}}' }, PID)).toThrow(/Malformed/);
    expect(() => resolver.resolveJsonStrict({ '{{secret:A}}': 1, '{{secret:A}}': 2 }, PID)).not.toThrow();
    // non-AppError lookup throw rethrows untouched
    const broken = new SecretResolver({ resolveValue: () => { throw new Error('lookup exploded'); } });
    expect(() => broken.resolveText('{{secret:A}}', PID)).toThrow('lookup exploded');
    // buffer with unresolved text takes the null-text path; strict throws
    const missingResolver = new SecretResolver(new FakeLookup({}));
    const unresolvedBuffer = missingResolver.resolveBuffer({ bytes: Buffer.from('{{secret:MISSING}}'), binary: false }, PID);
    expect(unresolvedBuffer.bytes.toString()).toBe('{{secret:MISSING}}');
    expect(() => missingResolver.resolveBufferStrict({ bytes: Buffer.from('{{secret:MISSING}}'), binary: false }, PID)).toThrow(
      /Missing credential/,
    );
    expect(() => missingResolver.resolveBufferStrict({ bytes: Buffer.from([0xff, 0xfe]), binary: false }, PID)).toThrow(
      /Malformed/,
    );
    // error helper branches: multiple missing, single missing, vault, malformed
    expect(collectResolutionErrors([{ kind: 'missing', name: 'ONE', message: 'Missing credential: ONE' }]).message).toBe(
      'Missing credential: ONE',
    );
    expect(
      collectResolutionErrors([
        { kind: 'missing', name: 'ONE', message: 'm1' },
        { kind: 'missing', name: 'TWO', message: 'm2' },
      ]).message,
    ).toBe('Missing credentials: ONE, TWO');
    expect(collectResolutionErrors([{ kind: 'vault_unavailable', message: 'v' }]).code).toBe('vault_unavailable');
    expect(collectResolutionErrors([{ kind: 'malformed', message: 'bad' }]).code).toBe('validation_failed');
  });
});
