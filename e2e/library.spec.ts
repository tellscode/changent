import { expect, test } from '@playwright/test';
import { apiJson, createItemViaApi, csrfToken, expectNoSeriousAccessibilityViolations, uniqueName } from './helpers';

test('creates config/context/agent items with validation, placeholder preview, discard, and keyboard dialog operation', async ({ page, request }) => {
  const slug = uniqueName('cfg-ui').replace(/[^a-z0-9-]/g, '-');
  await page.goto('/library');
  const createButton = page.getByRole('button', { name: 'Create item' }).first();
  await createButton.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Create library item' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Create library item');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(createButton).toBeFocused();

  await createButton.click();
  const createDialog = page.getByRole('dialog', { name: 'Create library item' });
  await createDialog.getByLabel('Item category').selectOption('config');
  await createDialog.getByLabel('Slug *').fill(slug);
  await createDialog.getByLabel('Display name *').fill('UI Config Block');
  await createDialog.getByLabel('Root config key').fill('instructions');
  await createDialog.getByLabel('JSON value').fill('{"ok": true}');
  await expect(createDialog).toContainText('reserved');
  await createDialog.getByRole('button', { name: 'Create item' }).click();
  await expect(createDialog.getByText(/Config key .*instructions.* is reserved/).first()).toBeVisible();
  // Invalid JSON feedback
  await createDialog.getByLabel('Root config key').fill(`provider_${slug.replace(/-/g, '_')}`);
  await createDialog.getByLabel('JSON value').fill('{"broken": ');
  await expect(createDialog).toContainText('Invalid JSON');
  // Valid JSON with placeholder preview
  await createDialog.getByLabel('JSON value').fill('{"apiKey": "{{secret:API_TOKEN}}", "nested": {"a": 1}}');
  await expect(createDialog.locator('.placeholder-token')).toContainText('{{secret:API_TOKEN}}');
  await expect(createDialog.locator('.preview-block')).toContainText('"apiKey"');
  await createDialog.getByRole('button', { name: 'Create item' }).click();
  await expect(createDialog).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Library updated' })).toContainText('Created "UI Config Block"');

  const list = await apiJson<{ items: Array<{ id: string; slug: string; category: string; unattached: boolean }> }>(
    request,
    'GET',
    `/api/items?q=${encodeURIComponent(slug)}`,
  );
  expect(list.body.items.length).toBe(1);
  expect(list.body.items[0]).toMatchObject({ slug, category: 'config', unattached: true });

  // Discard leaves no revision and no item
  const discardSlug = uniqueName('discard-ui').replace(/[^a-z0-9-]/g, '-');
  await page.goto('/library');
  await page.getByRole('button', { name: 'Create item' }).first().click();
  const discardDialog = page.getByRole('dialog', { name: 'Create library item' });
  await discardDialog.getByLabel('Item category').selectOption('context');
  await discardDialog.getByLabel('Slug *').fill(discardSlug);
  await discardDialog.getByLabel('Display name *').fill('Discard Me');
  await discardDialog.getByLabel('Context Markdown body').fill('not saved');
  await discardDialog.getByRole('button', { name: 'Discard' }).click();
  await expect(discardDialog).toBeHidden();
  const afterDiscard = await apiJson<{ items: unknown[] }>(request, 'GET', `/api/items?q=${encodeURIComponent(discardSlug)}`);
  expect(afterDiscard.body.items.length).toBe(0);

  // Agent reserved built-in name rejected with field-level feedback, then fixed and saved
  await page.goto('/library');
  await page.getByRole('button', { name: 'Create item' }).first().click();
  const agentDialog = page.getByRole('dialog', { name: 'Create library item' });
  await agentDialog.getByLabel('Item category').selectOption('agent');
  await agentDialog.getByLabel('Slug *').fill('build');
  await agentDialog.getByLabel('Display name *').fill('Agent UI');
  await agentDialog
    .getByLabel('Agent Markdown')
    .fill('---\ndescription: UI agent\nmode: subagent\n---\nAgent body');
  await agentDialog.getByRole('button', { name: 'Create item' }).click();
  await expect(agentDialog.getByRole('alert').first()).toContainText(/reserved/i);
  const agentSlug = uniqueName('agent-ui').replace(/[^a-z0-9-]/g, '-');
  await agentDialog.getByLabel('Slug *').fill(agentSlug);
  await agentDialog.getByRole('button', { name: 'Create item' }).click();
  await expect(agentDialog).toBeHidden();
  const agentList = await apiJson<{ items: Array<{ slug: string; category: string }> }>(
    request,
    'GET',
    `/api/items?q=${encodeURIComponent(agentSlug)}`,
  );
  expect(agentList.body.items[0]).toMatchObject({ slug: agentSlug, category: 'agent' });
  await expectNoSeriousAccessibilityViolations(page);
});

test('edits create versions, discards cleanly, surfaces stale saves, and shows history and placeholders', async ({ page, request }) => {
  const token = await csrfToken(request);
  const slug = uniqueName('ctx-edit').replace(/[^a-z0-9-]/g, '-');
  const created = await createItemViaApi(request, token, {
    category: 'context',
    slug,
    displayName: 'Editable Context',
    body: 'Hello {{secret:EDIT_KEY}}',
  });
  await page.goto('/library');
  await page.getByLabel('Search library').fill(slug);
  const card = page.locator('article.item-summary-card', { hasText: slug });
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Edit' }).click();
  const dialog = page.getByRole('dialog', { name: /Edit Editable Context/ });
  await expect(dialog.locator('.placeholder-token')).toContainText('{{secret:EDIT_KEY}}');
  await dialog.getByLabel('Context Markdown body').fill('Hello {{secret:EDIT_KEY}} v2');
  await dialog.getByRole('button', { name: 'Save new version' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Library updated' })).toContainText('version 2');
  const versionsAfter = await apiJson<{ versions: unknown[] }>(request, 'GET', `/api/items/${created.id}/versions`);
  expect(versionsAfter.body.versions.length).toBe(2);

  // Discard leaves versions unchanged
  await card.getByRole('button', { name: 'Edit' }).click();
  const discardDialog = page.getByRole('dialog', { name: /Edit Editable Context/ });
  await discardDialog.getByLabel('Context Markdown body').fill('discarded change');
  await discardDialog.getByRole('button', { name: 'Discard' }).click();
  await expect(discardDialog).toBeHidden();
  const versionsAfterDiscard = await apiJson<{ versions: unknown[] }>(request, 'GET', `/api/items/${created.id}/versions`);
  expect(versionsAfterDiscard.body.versions.length).toBe(2);

  // Stale save surfaced instead of overwriting silently
  const current = await apiJson<{ token: string }>(request, 'GET', `/api/items/${created.id}`);
  await card.getByRole('button', { name: 'Edit' }).click();
  const staleDialog = page.getByRole('dialog', { name: /Edit Editable Context/ });
  await apiJson(request, 'PATCH', `/api/items/${created.id}`, token, {
    expectedToken: current.body.token,
    body: 'changed elsewhere',
  });
  await staleDialog.getByLabel('Context Markdown body').fill('stale local edit');
  await staleDialog.getByRole('button', { name: 'Save new version' }).click();
  await expect(staleDialog.getByRole('alert')).toContainText(/changed this state/i);
  await staleDialog.getByRole('button', { name: 'Discard' }).click();
  await expect(staleDialog).toBeHidden();

  // History dialog shows immutable versions and provenance
  await card.getByRole('button', { name: 'Version history' }).click();
  const historyDialog = page.getByRole('dialog', { name: /History — Editable Context/ });
  await expect(historyDialog).toContainText('Version 3');
  await expect(historyDialog).toContainText('Version 1');
  await expect(historyDialog).toContainText('Latest');
  await historyDialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(historyDialog).toBeHidden();
});

test('archives only unreferenced items, shows referencing profiles, keeps archived history, and shows unattached/reference badges', async ({ page, request }) => {
  const token = await csrfToken(request);
  const slug = uniqueName('ctx-archive').replace(/[^a-z0-9-]/g, '-');
  const item = await createItemViaApi(request, token, {
    category: 'context',
    slug,
    displayName: 'Archive Candidate',
    body: 'archive body',
  });
  const profileName = uniqueName('Archive Profile');
  const profile = await apiJson<{ id: string; token: string }>(request, 'POST', '/api/profiles', token, { name: profileName });
  await apiJson(request, 'POST', `/api/profiles/${profile.body.id}/items`, token, {
    expectedToken: profile.body.token,
    itemId: item.id,
    enabled: true,
  });
  await page.goto('/library');
  await page.getByLabel('Search library').fill(slug);
  let card = page.locator('article.item-summary-card', { hasText: slug });
  await expect(card).toContainText('Used by 1');
  const disabledArchive = card.getByRole('button', { name: 'Archive' });
  await expect(disabledArchive).toBeDisabled();
  await expect(disabledArchive).toHaveAttribute('title', /Referenced by 1 profile/);
  // Remove reference via API, reload, archive through UI
  const profileNow = await apiJson<{ token: string }>(request, 'GET', `/api/profiles/${profile.body.id}?view=false`);
  await apiJson(request, 'POST', `/api/profiles/${profile.body.id}/items`, token, {
    expectedToken: profileNow.body.token,
    itemId: item.id,
    enabled: false,
  });
  await page.reload();
  await page.getByLabel('Search library').fill(slug);
  card = page.locator('article.item-summary-card', { hasText: slug });
  await expect(card).toContainText('Unattached');
  const archiveButton = card.getByRole('button', { name: 'Archive' });
  await expect(archiveButton).toBeEnabled();
  await archiveButton.click();
  const archiveDialog = page.getByRole('dialog', { name: /Archive "Archive Candidate"/ });
  await expect(archiveDialog).toContainText('Archiving is terminal');
  await archiveDialog.getByRole('button', { name: 'Archive item' }).click();
  await expect(archiveDialog).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Library updated' })).toContainText('Archived');
  await expect(page.locator('article.item-summary-card', { hasText: slug })).toHaveCount(0);
  // Archived item remains reachable in history via Show archived
  await page.getByLabel('Show archived').check();
  card = page.locator('article.item-summary-card', { hasText: slug });
  await expect(card).toBeVisible();
  await expect(card).toContainText('Archived');
  await card.getByRole('button', { name: 'Version history' }).click();
  const historyDialog = page.getByRole('dialog', { name: /History — Archive Candidate/ });
  await expect(historyDialog).toContainText('Version 1');
  const apiArchived = await apiJson<{ items: Array<{ slug: string; archivedAt: string | null }> }>(
    request,
    'GET',
    `/api/items?q=${encodeURIComponent(slug)}&includeArchived=true`,
  );
  expect(apiArchived.body.items[0]?.archivedAt).toBeTruthy();
});
