import { expect, test } from '@playwright/test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as yazl from 'yazl';
import { apiJson, csrfToken, expectNoSeriousAccessibilityViolations, uniqueName } from './helpers';

function makeZip(entries: Array<{ path: string; data: Buffer | string; mode?: number }>): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const zip = new yazl.ZipFile();
    for (const entry of entries) {
      zip.addBuffer(typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data, entry.path, {
        ...(entry.mode ? { mode: entry.mode } : {}),
      });
    }
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on('error', rejectPromise);
    zip.outputStream.on('end', () => resolvePromise(Buffer.concat(chunks)));
    zip.end();
  });
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function rawZip(entries: Array<{ path: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, entry.data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + entry.data.length;
  }
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, eocd]);
}

test('uploads a ZIP skill, browses files safely, edits/adds/removes as new versions, and downloads binaries', async ({ page, request }) => {
  const token = await csrfToken(request);
  const workdir = mkdtempSync(join(tmpdir(), 'changent-e2e-skill-'));
  const skillMd = '---\nname: ui-skill\ndescription: Uploaded UI skill\n---\n\n# UI Skill\n\n<img src=x onerror="window.__xss=1"> Token {{secret:UI_KEY}}\n';
  const zipBuffer = await makeZip([
    { path: 'SKILL.md', data: skillMd },
    { path: 'notes.txt', data: 'notes text\n' },
    { path: 'scripts/run.sh', data: '#!/bin/sh\necho hi\n', mode: 0o100755 },
    { path: 'assets/logo.bin', data: Buffer.from([0, 1, 2, 255, 0]) },
  ]);
  const zipPath = join(workdir, 'ui-skill.zip');
  writeFileSync(zipPath, zipBuffer);
  const slug = uniqueName('ui-skill').replace(/[^a-z0-9-]/g, '-');
  await page.goto('/library');
  await page.getByRole('button', { name: 'Upload skill' }).click();
  const dialog = page.getByRole('dialog', { name: 'Upload skill bundle' });
  await dialog.getByLabel('Slug').fill(slug);
  await dialog.getByLabel('Display name').fill('UI Uploaded Skill');
  await dialog.getByLabel('ZIP archive file').setInputFiles(zipPath);
  await dialog.getByRole('button', { name: 'Upload skill' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Library updated' })).toContainText('Uploaded skill "UI Uploaded Skill"');

  await page.getByLabel('Search library').fill(slug);
  const card = page.locator('article.item-summary-card', { hasText: slug });
  await expect(card).toContainText('Source: upload');
  await expect(card).toContainText('Unattached');
  await card.getByRole('button', { name: /Files & editor/ }).click();
  const viewer = page.getByRole('dialog', { name: /Skill bundle — UI Uploaded Skill/ });
  await expect(viewer).toBeVisible();
  await expect(viewer).toContainText('Source: upload');
  await expect(viewer).toContainText('never executes bundle scripts');
  await expect(viewer.locator('img')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
  await expect(viewer.locator('.placeholder-token').first()).toContainText('{{secret:UI_KEY}}');
  await viewer.getByRole('button', { name: /notes\.txt/ }).click();
  await expect(viewer.getByLabel('Skill file text editor')).toHaveValue('notes text\n');

  // Binary file is opaque metadata + download, no execute action
  await viewer.getByRole('button', { name: /assets\/logo\.bin/ }).click();
  await expect(viewer).toContainText('Binary asset');
  const downloadLink = viewer.getByRole('link', { name: 'Download binary file' });
  await expect(downloadLink).toBeVisible();
  const href = await downloadLink.getAttribute('href');
  expect(href).toContain('download=1');
  const download = await request.get(`http://127.0.0.1:3100${href}`);
  expect(download.status()).toBe(200);
  expect(Buffer.from(await download.body())).toEqual(Buffer.from([0, 1, 2, 255, 0]));
  await expect(viewer.getByRole('button', { name: /execute|run script/i })).toHaveCount(0);

  // Edit text file as new version
  await viewer.getByRole('button', { name: /SKILL\.md/ }).click();
  await viewer.getByLabel('Skill file text editor').fill(skillMd + '\nEdited in UI.\n');
  await viewer.getByRole('button', { name: 'Save file as new version' }).click();
  await expect(viewer.getByRole('status').filter({ hasText: 'Skill updated' })).toContainText('Saved "SKILL.md"');
  // Add file
  await viewer.getByLabel('New file path').fill('extra/guide.md');
  await viewer.getByLabel('New file content').fill('# Extra guide\n');
  await viewer.getByRole('button', { name: 'Add file' }).click();
  await expect(viewer.getByRole('button', { name: /extra\/guide\.md/ })).toBeVisible();
  // Remove notes.txt (SKILL.md remove disabled)
  await viewer.getByRole('button', { name: /notes\.txt/ }).click();
  await viewer.getByRole('button', { name: 'Remove file' }).click();
  await expect(viewer.getByRole('button', { name: /notes\.txt/ })).toHaveCount(0);
  await viewer.getByRole('button', { name: /SKILL\.md/ }).click();
  await expect(viewer.getByRole('button', { name: 'Remove file' })).toBeDisabled();
  await viewer.getByRole('button', { name: 'Close', exact: true }).last().click();
  await expect(viewer).toBeHidden();

  const items = await apiJson<{ items: Array<{ id: string; latestVersionNumber: number; provenance: { source: string; originalName?: string } }> }>(
    request,
    'GET',
    `/api/items?q=${encodeURIComponent(slug)}`,
  );
  expect(items.body.items[0]?.latestVersionNumber).toBe(4);
  expect(items.body.items[0]?.provenance.source).toBe('upload');
  const files = await apiJson<{ files: Array<{ path: string; binary: boolean; executable: boolean }> }>(
    request,
    'GET',
    `/api/items/${items.body.items[0]!.id}/files`,
  );
  expect(files.body.files.map((f) => f.path)).toEqual(['SKILL.md', 'assets/logo.bin', 'extra/guide.md', 'scripts/run.sh']);
  expect(files.body.files.find((f) => f.path === 'scripts/run.sh')?.executable).toBe(true);
  void token;
  rmSync(workdir, { recursive: true, force: true });
  await expectNoSeriousAccessibilityViolations(page);
});

test('uploads a folder bundle and rejects malicious ZIP archives without leaving library entries', async ({ page, request }) => {
  const workdir = mkdtempSync(join(tmpdir(), 'changent-e2e-folder-'));
  const folder = join(workdir, 'my-folder');
  mkdirSync(join(folder, 'sub'), { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), '---\nname: folder-skill\ndescription: Folder upload\n---\nFolder body\n');
  writeFileSync(join(folder, 'sub', 'readme.txt'), 'folder file\n');
  const slug = uniqueName('folder-skill').replace(/[^a-z0-9-]/g, '-');
  await page.goto('/library');
  await page.getByRole('button', { name: 'Upload skill' }).click();
  const dialog = page.getByRole('dialog', { name: 'Upload skill bundle' });
  await dialog.getByRole('button', { name: 'Folder' }).click();
  await dialog.getByLabel('Slug').fill(slug);
  await dialog.getByLabel('Display name').fill('Folder Skill UI');
  await dialog.getByLabel('Skill folder files').setInputFiles(folder);
  await expect(dialog).toContainText(/2 files selected/);
  await dialog.getByRole('button', { name: 'Upload skill' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Library updated' })).toContainText('Uploaded skill "Folder Skill UI"');
  const items = await apiJson<{ items: Array<{ id: string; provenance: { originalName?: string } }> }>(
    request,
    'GET',
    `/api/items?q=${encodeURIComponent(slug)}`,
  );
  expect(items.body.items.length).toBe(1);
  expect(items.body.items[0]?.provenance.originalName).toBe('my-folder');
  const files = await apiJson<{ files: Array<{ path: string }> }>(request, 'GET', `/api/items/${items.body.items[0]!.id}/files`);
  expect(files.body.files.map((f) => f.path)).toEqual(['SKILL.md', 'sub/readme.txt']);

  // Malicious zip-slip archive is rejected with an actionable error and no item is created
  const badZipPath = join(workdir, 'evil.zip');
  writeFileSync(badZipPath, rawZip([{ path: '../escape.txt', data: Buffer.from('evil') }]));
  const badSlug = uniqueName('evil-skill').replace(/[^a-z0-9-]/g, '-');
  await page.goto('/library');
  await page.getByRole('button', { name: 'Upload skill' }).click();
  const badDialog = page.getByRole('dialog', { name: 'Upload skill bundle' });
  await badDialog.getByLabel('Slug').fill(badSlug);
  await badDialog.getByLabel('Display name').fill('Evil Skill');
  await badDialog.getByLabel('ZIP archive file').setInputFiles(badZipPath);
  await badDialog.getByRole('button', { name: 'Upload skill' }).click();
  await expect(badDialog.getByRole('alert').first()).toContainText(/archive|path|relative|invalid/i);
  await expect(badDialog).toBeVisible();
  const noItems = await apiJson<{ items: unknown[] }>(request, 'GET', `/api/items?q=${encodeURIComponent(badSlug)}`);
  expect(noItems.body.items.length).toBe(0);
  await badDialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(badDialog).toBeHidden();
  rmSync(workdir, { recursive: true, force: true });
});

test('previews and commits GitHub skill/agent imports, updates explicitly, handles ambiguity, and shows private errors', async ({ page, request }) => {
  const token = await csrfToken(request);
  await page.goto('/library');
  await page.getByRole('button', { name: 'Import from GitHub' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import from public GitHub' });
  const slug = uniqueName('gh-skill').replace(/[^a-z0-9-]/g, '-');
  await dialog.getByLabel('GitHub repository').fill('fixture/skills');
  await dialog.getByRole('button', { name: 'Preview import' }).click();
  const previewPanel = dialog.getByLabel('GitHub import preview');
  await expect(previewPanel).toContainText('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  await expect(previewPanel).toContainText('skills/demo');
  await expect(previewPanel).toContainText('assets/logo.bin');
  await expect(previewPanel).toContainText('scripts/run.sh');
  await dialog.getByLabel('Imported item slug').fill(slug);
  await dialog.getByLabel('Imported item display name').fill('GitHub Demo Skill');
  await dialog.getByRole('button', { name: 'Create item from GitHub' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Library updated' })).toContainText('Imported skill');
  const createdList = await apiJson<{ items: Array<{ id: string; provenance: { source: string; commitSha: string }; latestVersionNumber: number }> }>(
    request,
    'GET',
    `/api/items?q=${encodeURIComponent(slug)}`,
  );
  expect(createdList.body.items[0]?.provenance).toMatchObject({ source: 'github', commitSha: 'a'.repeat(40) });
  const itemId = createdList.body.items[0]!.id;
  const filesV1 = await apiJson<{ files: Array<{ path: string }> }>(request, 'GET', `/api/items/${itemId}/files`);
  expect(filesV1.body.files.map((f) => f.path)).toContain('SKILL.md');

  // Explicit update import from skills-v2 creates a new immutable version
  await page.getByRole('button', { name: 'Import from GitHub' }).click();
  const updateDialog = page.getByRole('dialog', { name: 'Import from public GitHub' });
  await updateDialog.getByLabel('GitHub repository').fill('fixture/skills-v2');
  await updateDialog.getByRole('button', { name: 'Preview import' }).click();
  await expect(updateDialog.getByLabel('GitHub import preview')).toContainText('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  await updateDialog.getByLabel('Import target').selectOption(itemId);
  await updateDialog.getByLabel('Imported item display name').fill('GitHub Demo Skill v2');
  await updateDialog.getByRole('button', { name: 'Update item from GitHub' }).click();
  await expect(updateDialog).toBeHidden();
  const detail = await apiJson<{ latestVersionNumber: number; displayName: string; provenance: { commitSha: string } }>(
    request,
    'GET',
    `/api/items/${itemId}`,
  );
  expect(detail.body.latestVersionNumber).toBe(2);
  expect(detail.body.displayName).toBe('GitHub Demo Skill v2');
  expect(detail.body.provenance.commitSha).toBe('b'.repeat(40));
  const versions = await apiJson<{ versions: unknown[] }>(request, 'GET', `/api/items/${itemId}/versions`);
  expect(versions.body.versions.length).toBe(2);

  // Ambiguous repository requires choosing an explicit subpath before commit
  await page.getByRole('button', { name: 'Import from GitHub' }).click();
  const multiDialog = page.getByRole('dialog', { name: 'Import from public GitHub' });
  await multiDialog.getByLabel('GitHub repository').fill('fixture/multi');
  await multiDialog.getByRole('button', { name: 'Preview import' }).click();
  const multiPreview = multiDialog.getByLabel('GitHub import preview');
  await expect(multiPreview).toContainText('Multiple candidates');
  await expect(multiPreview).toContainText('Choose a subpath');
  const commitButton = multiDialog.getByRole('button', { name: 'Create item from GitHub' });
  await expect(commitButton).toBeDisabled();
  await multiPreview.getByRole('button', { name: /beta-skill|Beta/ }).click();
  await expect(multiPreview).toContainText('skills/beta');
  await expect(commitButton).toBeEnabled();
  const multiSlug = uniqueName('gh-beta').replace(/[^a-z0-9-]/g, '-');
  await multiDialog.getByLabel('Imported item slug').fill(multiSlug);
  await multiDialog.getByLabel('Imported item display name').fill('GitHub Beta Skill');
  await commitButton.click();
  await expect(multiDialog).toBeHidden();
  const multiCreated = await apiJson<{ items: Array<{ subpath?: string; provenance: { repoPath: string; source: string } }> }>(
    request,
    'GET',
    `/api/items?q=${encodeURIComponent(multiSlug)}`,
  );
  expect(multiCreated.body.items[0]?.provenance).toMatchObject({ source: 'github', repoPath: 'skills/beta' });

  // Ambiguous agent import can also be selected explicitly
  await page.getByRole('button', { name: 'Import from GitHub' }).click();
  const agentDialog = page.getByRole('dialog', { name: 'Import from public GitHub' });
  await agentDialog.getByLabel('GitHub repository').fill('fixture/agents');
  await agentDialog.getByRole('button', { name: 'Preview import' }).click();
  await expect(agentDialog.getByLabel('GitHub import preview')).toContainText('agents/helper.md');
  const agentSlug = uniqueName('gh-agent').replace(/[^a-z0-9-]/g, '-');
  await agentDialog.getByLabel('Imported item slug').fill(agentSlug);
  await agentDialog.getByLabel('Imported item display name').fill('GitHub Agent');
  await agentDialog.getByRole('button', { name: 'Create item from GitHub' }).click();
  await expect(agentDialog).toBeHidden();
  const agentList = await apiJson<{ items: Array<{ category: string; provenance: { commitSha: string } }> }>(
    request,
    'GET',
    `/api/items?q=${encodeURIComponent(agentSlug)}`,
  );
  expect(agentList.body.items[0]?.category).toBe('agent');
  expect(agentList.body.items[0]?.provenance.commitSha).toBe('c'.repeat(40));

  // Private repository failure is clear and recoverable
  await page.getByRole('button', { name: 'Import from GitHub' }).click();
  const privateDialog = page.getByRole('dialog', { name: 'Import from public GitHub' });
  await privateDialog.getByLabel('GitHub repository').fill('fixture/private');
  await privateDialog.getByRole('button', { name: 'Preview import' }).click();
  await expect(privateDialog.getByRole('alert').first()).toContainText(/private|not found/i);
  await privateDialog.getByLabel('GitHub repository').fill('fixture/skills');
  await privateDialog.getByRole('button', { name: 'Preview import' }).click();
  await expect(privateDialog.getByLabel('GitHub import preview')).toContainText('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  await privateDialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(privateDialog).toBeHidden();
  void token;
});
