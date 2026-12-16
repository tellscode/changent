import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, statSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsonValue } from '@changent/shared';
import {
  CompilationError,
  Compiler,
  buildPreview,
  sortJsonKeys,
  type CompileItemVersion,
  type CompileRepository,
  type CompileSkillFile,
} from '../src/compiler.js';
import { SecretResolver, type SecretLookup } from '../src/resolver.js';
import { AppError } from '../src/errors.js';
import type { ServerConfig } from '../src/config.js';
import { createServices } from '../src/services.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

type FixtureVersion = Omit<CompileItemVersion, 'archived' | 'versionContentHash'> & {
  archived?: boolean;
  contentHash?: string;
};

class MemoryRepo implements CompileRepository {
  constructor(private readonly versions: Map<string, FixtureVersion[]>, private readonly managed: Array<{ path: string; contentHash: string }> = []) {}
  resolveItemVersion(itemId: string, versionId?: string | null): CompileItemVersion {
    const list = this.versions.get(itemId);
    if (!list || list.length === 0) throw new Error('Item not found');
    const found = versionId ? list.find((v) => v.versionId === versionId) : list[list.length - 1];
    if (!found) throw new Error('Version not found');
    const version = found as CompileItemVersion;
    return {
      ...version,
      archived: Boolean(found.archived),
      versionContentHash: found.contentHash ?? 'a'.repeat(64),
    } as CompileItemVersion;
  }
  getManagedFiles(): Array<{ path: string; contentHash: string }> {
    return this.managed;
  }
}

function configVersion(itemId: string, slug: string, configKey: string, value: JsonValue, versionNumber = 1, archived = false): FixtureVersion {
  return {
    category: 'config',
    itemId,
    versionId: `${itemId}-v${versionNumber}`,
    versionNumber,
    slug,
    displayName: `Config ${slug}`,
    archived,
    configKey,
    value,
  };
}
function contextVersion(itemId: string, slug: string, body: string, versionNumber = 1): FixtureVersion {
  return {
    category: 'context',
    itemId,
    versionId: `${itemId}-v${versionNumber}`,
    versionNumber,
    slug,
    displayName: `Context ${slug}`,
    body,
  };
}
function agentVersion(itemId: string, slug: string, content: string): FixtureVersion {
  return {
    category: 'agent',
    itemId,
    versionId: `${itemId}-v1`,
    versionNumber: 1,
    slug,
    displayName: `Agent ${slug}`,
    content,
  };
}
function skillVersion(itemId: string, slug: string, files: Array<{ path: string; data: Buffer | string; executable?: boolean; binary?: boolean }>): FixtureVersion {
  const skillFiles: CompileSkillFile[] = files.map((f) => {
    const data = typeof f.data === 'string' ? Buffer.from(f.data, 'utf8') : f.data;
    const binary = f.binary ?? data.includes(0);
    return {
      path: f.path,
      hash: 'h'.repeat(64),
      size: data.length,
      mode: f.executable ? 0o755 : 0o644,
      executable: Boolean(f.executable),
      binary,
      data,
    };
  });
  return {
    category: 'skill',
    itemId,
    versionId: `${itemId}-v1`,
    versionNumber: 1,
    slug,
    displayName: `Skill ${slug}`,
    skillMeta: {},
    files: skillFiles,
  };
}

const VALID_AGENT = '---\ndescription: Test agent\nmode: subagent\n---\nAgent body {{secret:KEY}}\n';
const VALID_SKILL = '---\nname: demo\ndescription: Demo skill\n---\nSkill body {{secret:KEY}}\n';

function resolverWith(values: Record<string, string> = {}): SecretResolver {
  const lookup: SecretLookup = { resolveValue: (name: string) => values[name] ?? null };
  return new SecretResolver(lookup);
}

describe('deterministic compiler', () => {
  it('is deterministic, sorts keys recursively, formats JSON with two spaces and trailing newline', () => {
    const repo = new MemoryRepo(
      new Map([
        ['c1', [configVersion('c1', 'z-block', 'zeta', { b: 2, a: 1 })]],
        ['c2', [configVersion('c2', 'a-block', 'alpha', { nested: { z: true, a: '{{secret:KEY}}' } })]],
        ['ctx', [contextVersion('ctx', 'b-guide', 'B {{secret:KEY}}')]],
        ['ctx2', [contextVersion('ctx2', 'a-guide', 'A')]],
      ]),
    );
    const compiler = new Compiler();
    const request = {
      projectId: 'p1',
      refs: [
        { itemId: 'c1' },
        { itemId: 'c2' },
        { itemId: 'ctx' },
        { itemId: 'ctx2' },
      ],
      configPathManaged: false,
    };
    const resolver = resolverWith({ KEY: 'secret-value' });
    const first = compiler.compile(request, repo, resolver);
    const second = compiler.compile(request, repo, resolver);
    expect(first).toEqual(second);
    const opencode = first.files.find((f) => f.path === 'opencode.json')!;
    expect(opencode.secretBearing).toBe(true);
    expect(opencode.mode).toBe(0o600);
    const text = opencode.data.toString('utf8');
    expect(text.endsWith('\n')).toBe(true);
    expect(text).toContain('\n  "alpha":');
    expect(text.indexOf('"alpha"')).toBeLessThan(text.indexOf('"zeta"'));
    expect(text).toContain('\n      "a": "secret-value"');
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['alpha', 'instructions', 'zeta']);
    expect(parsed.instructions).toEqual(['.opencode/context/a-guide.md', '.opencode/context/b-guide.md']);
    expect((parsed.alpha as { nested: Record<string, unknown> }).nested).toEqual({ a: 'secret-value', z: true });
    expect(sortJsonKeys({ b: 1, a: [{ d: 1, c: 2 }] })).toEqual({ a: [{ c: 2, d: 1 }], b: 1 });
    expect(first.files.map((f) => f.path)).toEqual([
      'context/a-guide.md',
      'context/b-guide.md',
      'opencode.json',
    ]);
    expect(first.resolvedItemVersions.map((v) => v.slug)).toEqual(['a-block', 'z-block', 'a-guide', 'b-guide']);
    // preview hides resolved hash for secret-bearing files and keeps placeholders
    const preview = buildPreview(first);
    const previewConfig = preview.files.find((f) => f.path === 'opencode.json')!;
    expect(previewConfig.contentHash).toBeUndefined();
    expect(previewConfig.logicalTemplate).toContain('{{secret:KEY}}');
    expect(JSON.stringify(preview)).not.toContain('secret-value');
    expect(preview.diff.added).toEqual(['context/a-guide.md', 'context/b-guide.md', 'opencode.json']);
  });

  it('handles full-replacement empty config rules and managed config', () => {
    const compiler = new Compiler();
    const repo = new MemoryRepo(new Map([['c1', [configVersion('c1', 'cfg', 'model', 'x')]]]));
    const resolver = resolverWith();
    const withConfig = compiler.compile({ projectId: 'p', refs: [{ itemId: 'c1' }], configPathManaged: false }, repo, resolver);
    expect(withConfig.files.some((f) => f.path === 'opencode.json')).toBe(true);
    expect(withConfig.configManagedNext).toBe(true);
    // Removing last config from unmanaged project yields no opencode.json
    const emptyUnmanaged = compiler.compile({ projectId: 'p', refs: [], configPathManaged: false }, repo, resolver);
    expect(emptyUnmanaged.files).toEqual([]);
    expect(emptyUnmanaged.configWillWrite).toBe(false);
    expect(emptyUnmanaged.configManagedNext).toBe(false);
    // Previously managed project rewrites empty config as {} plus newline
    const emptyManaged = compiler.compile({ projectId: 'p', refs: [], configPathManaged: true }, repo, resolver);
    const file = emptyManaged.files.find((f) => f.path === 'opencode.json')!;
    expect(file.data.toString('utf8')).toBe('{}\n');
    expect(file.logicalTemplate).toBe('{}\n');
    expect(file.mode).toBe(0o644);
    // Agents/skills alone do not create opencode.json when unmanaged
    const agentOnly = compiler.compile(
      { projectId: 'p', refs: [{ itemId: 'a1' }], configPathManaged: false },
      new MemoryRepo(new Map([['a1', [agentVersion('a1', 'helper', '---\ndescription: x\n---\nBody')]]])),
      resolver,
    );
    expect(agentOnly.files.map((f) => f.path)).toEqual(['agents/helper.md']);
  });

  it('detects config-key conflicts, names every conflicting block, and treats keys case-sensitively', () => {
    const compiler = new Compiler();
    const repo = new MemoryRepo(
      new Map([
        ['c1', [configVersion('c1', 'first', 'provider', 1)]],
        ['c2', [configVersion('c2', 'second', 'provider', 2)]],
        ['c3', [configVersion('c3', 'third', 'provider', 3)]],
        ['c4', [configVersion('c4', 'upper', 'Provider', 1)]],
      ]),
    );
    let error: unknown;
    try {
      compiler.compile(
        { projectId: 'p', refs: [{ itemId: 'c1' }, { itemId: 'c2' }, { itemId: 'c3' }], configPathManaged: false },
        repo,
        resolverWith(),
      );
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(CompilationError);
    expect((error as CompilationError).code).toBe('config_conflict');
    expect((error as CompilationError).conflicts).toEqual([
      {
        key: 'provider',
        blocks: [
          { itemId: 'c1', slug: 'first', displayName: 'Config first' },
          { itemId: 'c2', slug: 'second', displayName: 'Config second' },
          { itemId: 'c3', slug: 'third', displayName: 'Config third' },
        ],
      },
    ]);
    // different case does not conflict
    const ok = compiler.compile(
      { projectId: 'p', refs: [{ itemId: 'c1' }, { itemId: 'c4' }], configPathManaged: false },
      repo,
      resolverWith(),
    );
    const parsed = JSON.parse(ok.files.find((f) => f.path === 'opencode.json')!.data.toString('utf8')) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['Provider', 'provider']);
  });

  it('resolves pinned versions versus latest-at-start and rejects archived/missing items', () => {
    const compiler = new Compiler();
    const repo = new MemoryRepo(
      new Map([
        ['c1', [configVersion('c1', 'cfg', 'model', { v: 1 }, 1), configVersion('c1', 'cfg', 'model', { v: 2 }, 2)]],
        ['arch', [{ ...configVersion('arch', 'old', 'old', 'x'), archived: true }]],
      ]),
    );
    const resolver = resolverWith();
    const unpinned = compiler.compile({ projectId: 'p', refs: [{ itemId: 'c1' }], configPathManaged: false }, repo, resolver);
    expect(JSON.parse(unpinned.files[0]!.data.toString()).model).toEqual({ v: 2 });
    const pinned = compiler.compile(
      { projectId: 'p', refs: [{ itemId: 'c1', versionId: 'c1-v1' }], configPathManaged: false },
      repo,
      resolver,
    );
    expect(JSON.parse(pinned.files[0]!.data.toString()).model).toEqual({ v: 1 });
    expect(pinned.resolvedItemVersions[0]!.versionNumber).toBe(1);
    let error: unknown;
    try {
      compiler.compile({ projectId: 'p', refs: [{ itemId: 'arch' }, { itemId: 'missing', versionId: 'v9' }], configPathManaged: false }, repo, resolver);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(CompilationError);
    const issues = (error as CompilationError).issues;
    expect(issues.some((i) => /Archived/.test(i.message))).toBe(true);
    expect(issues.some((i) => /not found/i.test(i.message))).toBe(true);
  });

  it('collects missing credentials and malformed placeholders together across config, context, agents, and skills', () => {
    const compiler = new Compiler();
    const repo = new MemoryRepo(
      new Map([
        ['c1', [configVersion('c1', 'cfg', 'provider', { a: '{{secret:MISSING_CFG}}', b: '{{secret:bad/name}}' })]],
        ['ctx', [contextVersion('ctx', 'guide', 'Use {{secret:MISSING_CTX}} {{secret:OK}}')]],
        ['ag', [agentVersion('ag', 'helper', VALID_AGENT)]],
        ['sk', [skillVersion('sk', 'bundle', [{ path: 'SKILL.md', data: VALID_SKILL }, { path: 'run.sh', data: '#!/bin/sh\necho {{secret:MISSING_SH}}', executable: true }, { path: 'img.bin', data: Buffer.from([0, 1, 2, 255]), binary: true }])]],
      ]),
    );
    let error: unknown;
    try {
      compiler.compile(
        {
          projectId: 'p',
          refs: [{ itemId: 'c1' }, { itemId: 'ctx' }, { itemId: 'ag' }, { itemId: 'sk' }],
          configPathManaged: false,
        },
        repo,
        resolverWith({ OK: 'resolved', KEY: 'resolved-secret-value' }),
      );
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(CompilationError);
    const err = error as CompilationError;
    expect(err.code).toBe('secret_missing');
    expect(err.missing).toEqual(['MISSING_CFG', 'MISSING_CTX', 'MISSING_SH']);
    expect(err.issues.some((i) => /Malformed/.test(i.message))).toBe(true);
    expect(JSON.stringify(err.details)).not.toContain('resolved-secret-value');
  });

  it('produces deterministic skill/agent files with secret modes, executable modes, and untouched binaries', () => {
    const compiler = new Compiler();
    const binary = Buffer.from([0x00, 0x01, 0xff, 0x42, 0x7b, 0x7b]);
    const repo = new MemoryRepo(
      new Map([
        ['ag', [agentVersion('ag', 'helper', VALID_AGENT)]],
        ['sk', [skillVersion('sk', 'bundle', [{ path: 'SKILL.md', data: VALID_SKILL }, { path: 'scripts/run.sh', data: '#!/bin/sh\necho {{secret:KEY}}', executable: true }, { path: 'assets/data.bin', data: binary, binary: true }, { path: 'notes/plain.txt', data: 'plain' }])]],
      ]),
    );
    const manifest = compiler.compile(
      { projectId: 'p', refs: [{ itemId: 'ag' }, { itemId: 'sk' }], configPathManaged: false },
      repo,
      resolverWith({ KEY: 'secret' }),
    );
    const map = new Map(manifest.files.map((f) => [f.path, f]));
    expect(map.get('agents/helper.md')!.mode).toBe(0o600);
    expect(map.get('agents/helper.md')!.data.toString()).toContain('Agent body secret');
    expect(map.get('skills/bundle/SKILL.md')!.mode).toBe(0o600);
    expect(map.get('skills/bundle/scripts/run.sh')!.mode).toBe(0o600);
    expect(map.get('skills/bundle/assets/data.bin')!.mode).toBe(0o644);
    expect(map.get('skills/bundle/assets/data.bin')!.data.equals(binary)).toBe(true);
    expect(map.get('skills/bundle/assets/data.bin')!.secretBearing).toBe(false);
    expect(map.get('skills/bundle/assets/data.bin')!.logicalTemplate).toBeUndefined();
    expect(map.get('skills/bundle/notes/plain.txt')!.mode).toBe(0o644);
    const dirs = new Map(manifest.directories.map((d) => [d.path, d]));
    expect(dirs.get('skills/bundle')!.mode).toBe(0o700);
    expect(dirs.get('skills/bundle')!.secretBearing).toBe(true);
    expect(dirs.get('skills')).toMatchObject({ mode: 0o700, secretBearing: true });
    expect(manifest.files.some((f) => f.path === 'opencode.json')).toBe(false);
    // Non-secret executable preserves 0755
    const plainRepo = new MemoryRepo(
      new Map([['sk', [skillVersion('sk', 'plain', [{ path: 'SKILL.md', data: '---\nname: p\ndescription: d\n---\nbody' }, { path: 'run.sh', data: '#!/bin/sh\necho hi', executable: true }])]]]),
    );
    const plain = compiler.compile({ projectId: 'p', refs: [{ itemId: 'sk' }], configPathManaged: false }, plainRepo, resolverWith());
    expect(plain.files.find((f) => f.path === 'skills/plain/run.sh')!.mode).toBe(0o755);
    expect(plain.directories.every((d) => d.mode === 0o755 && !d.secretBearing)).toBe(true);
  });

  it('previews with no side effects against the real services and target tree', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'changent-compile-'));
    temps.push(dir);
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const targetsRoot = join(dir, 'targets');
    const projectId = '11111111-1111-4111-8111-111111111111';
    mkdirSync(join(targetsRoot, projectId, '.opencode'), { recursive: true });
    const manifestPath = join(dir, 'access.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        projects: [{ id: projectId, name: 'alpha', slug: 'alpha', containerTargetPath: `/targets/${projectId}/.opencode` }],
      }),
    );
    const keyPath = join(dir, 'master.key');
    writeFileSync(keyPath, Buffer.alloc(32, 7), { mode: 0o600 });
    const config: ServerConfig = {
      port: 0,
      host: '127.0.0.1',
      dataDir,
      targetsRoot,
      manifestPath,
      masterKeyPath: keyPath,
      allowedHosts: [],
      version: '1.0.0',
    };
    const svc = createServices(dataDir, config);
    const sentinel = 'SENTINEL-COMPILER-PREVIEW-VALUE';
    svc.vault.setCredential({ name: 'KEY', value: sentinel, scope: 'global' });
    const item = svc.library.createItem({
      category: 'config',
      slug: 'provider',
      displayName: 'Provider',
      configKey: 'provider',
      value: { apiKey: '{{secret:KEY}}' },
    });
    const ctx = svc.library.createItem({
      category: 'context',
      slug: 'guide',
      displayName: 'Guide',
      body: 'Read {{secret:KEY}}',
    });
    svc.projects.toggleItem(projectId, { expectedToken: 'rev:0', itemId: item.id, enabled: true });
    const st = svc.projects.getState(projectId);
    svc.projects.toggleItem(projectId, { expectedToken: st.token, itemId: ctx.id, enabled: true });
    const targetFile = join(targetsRoot, projectId, '.opencode', 'unmanaged.txt');
    writeFileSync(targetFile, 'keep');
    const beforeMtime = statSync(targetFile).mtimeMs;
    const beforeRevisions = svc.revisions.list().total;
    const beforeDataFiles = readdirSync(dataDir) as string[];
    const preview = svc.compiler.previewProject(projectId);
    expect(preview.files.map((f) => f.path)).toEqual(['context/guide.md', 'opencode.json']);
    expect(preview.configWillWrite).toBe(true);
    expect(JSON.stringify(preview)).not.toContain(sentinel);
    expect(preview.files.every((f) => f.contentHash === undefined)).toBe(true);
    expect(preview.files[0]!.logicalTemplate).toContain('{{secret:KEY}}');
    expect(svc.revisions.list().total).toBe(beforeRevisions);
    expect(statSync(targetFile).mtimeMs).toBe(beforeMtime);
    expect(readFileSync(targetFile, 'utf8')).toBe('keep');
    expect(readdirSync(dataDir)).toEqual(beforeDataFiles);
    // Conflict error is actionable and names both blocks
    const second = svc.library.createItem({
      category: 'config',
      slug: 'provider2',
      displayName: 'Provider 2',
      configKey: 'provider',
      value: 'other',
    });
    const st2 = svc.projects.getState(projectId);
    svc.projects.toggleItem(projectId, { expectedToken: st2.token, itemId: second.id, enabled: true });
    let error: unknown;
    try {
      svc.compiler.previewProject(projectId);
    } catch (e) {
      error = e;
    }
    expect((error as CompilationError).code).toBe('config_conflict');
    expect(JSON.stringify((error as CompilationError).details)).toContain('provider2');
    svc.close();
  });
});

describe('compiler validation and preview coverage branches', () => {
  it('collects duplicate refs, non-Error resolution failures, invalid items, and skill validation failures', () => {
    const compiler = new Compiler();
    const repo = new MemoryRepo(
      new Map([
        ['dup', [configVersion('dup', 'dup', 'k', 1)]],
        ['badkey', [configVersion('badkey', 'badkey', 'instructions', 1)]],
        ['badagent', [agentVersion('badagent', 'badagent', 'not frontmatter')]],
        ['noskillmd', [{ ...skillVersion('noskillmd', 'noskillmd', [{ path: 'x.txt', data: 'x' }]) }]],
        [
          'binskill',
          [
            skillVersion('binskill', 'binskill', [
              { path: 'SKILL.md', data: Buffer.from([0, 1, 2]), binary: true },
            ]),
          ],
        ],
        [
          'badmeta',
          [
            skillVersion('badmeta', 'badmeta', [
              { path: 'SKILL.md', data: '---\nname: x\n---\nno description', binary: false },
            ]),
          ],
        ],
        [
          'badfm',
          [
            skillVersion('badfm', 'badfm', [
              { path: 'SKILL.md', data: 'no frontmatter', binary: false },
            ]),
          ],
        ],
        [
          'dup_files',
          [
            { ...skillVersion('dup_files', 'dup_files', []), files: [
              { path: 'SKILL.md', hash: 'a', size: 1, mode: 0o644, executable: false, binary: false, data: Buffer.from('---\nname: x\ndescription: d\n---\n') },
              { path: 'SKILL.md', hash: 'b', size: 1, mode: 0o644, executable: false, binary: false, data: Buffer.from('---\nname: x\ndescription: d\n---\n') },
            ] },
          ],
        ],
        [
          'unsafe',
          [
            skillVersion('unsafe', 'unsafe', [
              { path: 'SKILL.md', data: '---\nname: x\ndescription: d\n---\n' },
              { path: '../escape.txt', data: 'x' },
            ]),
          ],
        ],
        [
          'missingsecret',
          [
            skillVersion('missingsecret', 'missingsecret', [
              { path: 'SKILL.md', data: '---\nname: x\ndescription: d\n---\nsecret {{secret:NOPE}}' },
            ]),
          ],
        ],
      ]),
    );
    let error: unknown;
    try {
      compiler.compile(
        {
          projectId: 'p',
          refs: [
            { itemId: 'dup' },
            { itemId: 'dup' },
            { itemId: 'badkey' },
            { itemId: 'badagent' },
            { itemId: 'noskillmd' },
            { itemId: 'binskill' },
            { itemId: 'badmeta' },
            { itemId: 'badfm' },
            { itemId: 'dup_files' },
            { itemId: 'unsafe' },
            { itemId: 'missingsecret' },
            { itemId: 'notfound' },
          ],
          configPathManaged: false,
        },
        repo,
        resolverWith(),
      );
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(CompilationError);
    const issues = (error as CompilationError).issues;
    expect(issues.some((i) => /Duplicate item reference/.test(i.message))).toBe(true);
    expect(issues.some((i) => /reserved/.test(i.message))).toBe(true);
    expect(issues.some((i) => /frontmatter/.test(i.message))).toBe(true);
    expect(issues.some((i) => /missing SKILL.md/.test(i.message))).toBe(true);
    expect(issues.some((i) => /SKILL.md must be UTF-8/.test(i.message))).toBe(true);
    expect(issues.some((i) => /requires name and description/.test(i.message))).toBe(true);
    expect(issues.some((i) => /duplicate file paths/.test(i.message))).toBe(true);
    expect(issues.some((i) => /unsafe/.test(i.message))).toBe(true);
    expect(issues.some((i) => /Missing credential/.test(i.message))).toBe(true);
    expect(issues.some((i) => /not found/.test(i.message))).toBe(true);

    // repository throwing a non-Error value
    const throwingRepo: CompileRepository = {
      resolveItemVersion: () => {
        throw 'plain string failure';
      },
      getManagedFiles: () => [],
    };
    let thrown: unknown;
    try {
      compiler.compile({ projectId: 'p', refs: [{ itemId: 'x' }], configPathManaged: false }, throwingRepo, resolverWith());
    } catch (e) {
      thrown = e;
    }
    expect((thrown as CompilationError).issues[0]?.message).toBe('Unable to resolve item version');
  });

  it('handles vault unavailable compilation and constructor fallback messages', () => {
    const compiler = new Compiler();
    const vaultUnavailable: SecretLookup = {
      resolveValue: () => {
        throw new AppError('vault_unavailable', 'vault down', 503);
      },
    };
    const repo = new MemoryRepo(
      new Map([
        ['ctx', [contextVersion('ctx', 'ctx', 'secret {{secret:A}}')]],
        ['cfg', [configVersion('cfg', 'cfg', 'k', { a: '{{secret:A}}' })]],
      ]),
    );
    let error: unknown;
    try {
      compiler.compile({ projectId: 'p', refs: [{ itemId: 'ctx' }, { itemId: 'cfg' }], configPathManaged: false }, repo, new SecretResolver(vaultUnavailable));
    } catch (e) {
      error = e;
    }
    expect((error as CompilationError).code).toBe('vault_unavailable');
    expect((error as CompilationError).statusCode).toBe(503);
    const empty = new CompilationError([]);
    expect(empty.message).toBe('Compilation failed');
    const conflict = new CompilationError([
      { code: 'config_conflict', key: 'k', itemId: 'i1', slug: 's1', message: 'conflict' },
      { code: 'config_conflict', key: 'k', itemId: 'i1', slug: 's1', message: 'duplicate issue' },
      { code: 'config_conflict', key: 'other', itemId: 'i2', slug: 's2', displayName: 'Display', message: 'conflict2' },
    ]);
    expect(conflict.conflicts?.length).toBe(2);
    expect(conflict.conflicts?.[0]?.blocks.length).toBe(1);
    // preview removed and changed paths
    const manifest = compiler.compile(
      { projectId: 'p', refs: [{ itemId: 'ctx' }], configPathManaged: false },
      new MemoryRepo(new Map([['ctx', [contextVersion('ctx', 'ctx', 'plain')]]])),
      resolverWith(),
    );
    const preview = buildPreview(manifest, [
      { path: 'context/ctx.md', contentHash: 'different' },
      { path: 'old/file.txt', contentHash: 'x' },
    ]);
    expect(preview.diff.changed).toEqual(['context/ctx.md']);
    expect(preview.diff.removed).toEqual(['old/file.txt']);
    expect(preview.diff.added).toEqual(['opencode.json']);
  });
});
