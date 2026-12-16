import { expect, test } from '@playwright/test';
import { P1, apiJson, createItemViaApi, csrfToken, expectNoSeriousAccessibilityViolations, uniqueName } from './helpers';

test('adds a write-only credential with a sentinel value and proves it never appears in DOM, storage, URLs, console, or responses', async ({ page }) => {
  const name = 'SENTINEL_KEY_' + Date.now().toString().slice(-6);
  const sentinel = `SENTINEL-VALUE-${Math.random().toString(36).slice(2)}-DO-NOT-LEAK`;
  const consoleMessages: string[] = [];
  const responseBodies: string[] = [];
  page.on('console', (message) => consoleMessages.push(message.text()));
  page.on('response', async (response) => {
    if (response.url().includes('/api/secrets')) {
      try {
        responseBodies.push(await response.text());
      } catch {
        // response body unavailable
      }
    }
  });
  await page.goto('/secrets');
  await expect(page.getByRole('heading', { name: 'Write-only credentials' })).toBeVisible();
  await expect(page.getByText('Vault available')).toBeVisible();
  await page.getByRole('button', { name: 'Add credential' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add credential' });
  await dialog.getByLabel('Credential name').fill(name);
  const valueInput = dialog.getByLabel('Credential value');
  await expect(valueInput).toHaveAttribute('type', 'password');
  await valueInput.fill(sentinel);
  await dialog.getByRole('button', { name: 'Save credential' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Secrets updated' })).toContainText(`Saved credential "${name}"`);
  const card = page.locator('article.credential-card', { hasText: name });
  await expect(card).toBeVisible();
  await expect(card).toContainText('Global');
  await expect(card).toContainText('Updated');
  // Value is absent everywhere allowed to be inspected
  await expect(page.locator('body')).not.toContainText(sentinel);
  expect(await page.locator('input[type="password"]').count()).toBe(0);
  const storage = await page.evaluate(() => ({
    local: JSON.stringify({ ...localStorage }),
    session: JSON.stringify({ ...sessionStorage }),
    url: window.location.href,
    text: document.body.innerText,
  }));
  expect(storage.local).not.toContain(sentinel);
  expect(storage.session).not.toContain(sentinel);
  expect(storage.url).not.toContain(sentinel);
  expect(storage.text).not.toContain(sentinel);
  expect(consoleMessages.join('\n')).not.toContain(sentinel);
  expect(responseBodies.join('\n')).not.toContain(sentinel);
  expect(responseBodies.some((body) => body.includes(name))).toBe(true);
  await expectNoSeriousAccessibilityViolations(page);
});

test('shows credential usage, replaces values write-only, deletes with warning, and marks item placeholders unresolved', async ({ page, request }) => {
  const token = await csrfToken(request);
  const suffix = uniqueName('usage').replace(/[^a-z0-9]/g, '_');
  const name = `USAGE_KEY_${suffix}`;
  const sentinel1 = `SENTINEL-ONE-${suffix}`;
  const sentinel2 = `SENTINEL-TWO-${suffix}`;
  const itemSlug = uniqueName('secret-ctx').replace(/[^a-z0-9-]/g, '-');
  // Create item and credential, then reference item in P1 Current
  await apiJson(request, 'POST', '/api/secrets', token, { name, value: sentinel1, scope: 'global' });
  const item = await createItemViaApi(request, token, {
    category: 'context',
    slug: itemSlug,
    displayName: `Secret Context ${suffix}`,
    body: `Uses {{secret:${name}}} in a template`,
  });
  let p1 = await apiJson<{ token: string; autoApply: boolean; current: { refs: Array<{ itemId: string }> } }>(
    request,
    'GET',
    `/api/projects/${P1}`,
  );
  if (p1.body.autoApply) {
    const res = await apiJson<{ state: { token: string } }>(request, 'POST', `/api/projects/${P1}/auto-apply`, token, {
      expectedToken: p1.body.token,
      autoApply: false,
    });
    p1 = { ...p1, body: { ...p1.body, token: res.body.state.token } };
  }
  if (!p1.body.current.refs.some((r) => r.itemId === item.id)) {
    p1 = {
      ...p1,
      body: (
        await apiJson<typeof p1.body>(request, 'POST', `/api/projects/${P1}/current/toggle`, token, {
          expectedToken: p1.body.token,
          itemId: item.id,
          enabled: true,
        })
      ).body,
    };
  }

  await page.goto('/secrets');
  const card = page.locator('article.credential-card', { hasText: name });
  await expect(card).toBeVisible();
  await expect(card).toContainText(`Secret Context ${suffix}`);
  await expect(card.getByRole('link', { name: 'alpha' })).toBeVisible();
  // Replace value: password-style, cleared, new sentinel absent from DOM
  await card.getByRole('button', { name: 'Replace value' }).click();
  const replaceDialog = page.getByRole('dialog', { name: `Replace value — ${name}` });
  const replaceInput = replaceDialog.getByLabel('Credential value');
  await expect(replaceInput).toHaveAttribute('type', 'password');
  await replaceInput.fill(sentinel2);
  await replaceDialog.getByRole('button', { name: 'Replace value' }).click();
  await expect(replaceDialog).toBeHidden();
  await expect(page.locator('body')).not.toContainText(sentinel1);
  await expect(page.locator('body')).not.toContainText(sentinel2);
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  // Delete warns with usage, then credential disappears and item shows unresolved placeholder warning
  await card.getByRole('button', { name: 'Delete' }).click();
  const deleteDialog = page.getByRole('dialog', { name: `Delete credential "${name}"?` });
  await expect(deleteDialog).toContainText('In use');
  await expect(deleteDialog).toContainText(`Secret Context ${suffix}`);
  await expect(deleteDialog).toContainText('alpha');
  await deleteDialog.getByRole('button', { name: 'Delete credential' }).click();
  await expect(deleteDialog).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Secrets updated' })).toContainText('unresolved-reference warnings');
  await expect(page.locator('article.credential-card', { hasText: name })).toHaveCount(0);
  // Library shows secret placeholder names and unresolved-reference warning with link back to Secrets by name
  await page.goto('/library');
  await page.getByLabel('Search library').fill(itemSlug);
  const libraryCard = page.locator('article.item-summary-card', { hasText: itemSlug });
  await expect(libraryCard).toContainText(`{{secret:${name}}}`);
  await expect(libraryCard).toContainText('Unresolved placeholder');
  const addLink = libraryCard.getByRole('link', { name: `Add ${name}` });
  expect(await addLink.getAttribute('href')).toBe(`/secrets?focus=${name}`);
  await addLink.click();
  await expect(page).toHaveURL(new RegExp(`/secrets\\?focus=${name}`));
  await expect(page.getByText(`Missing credential: ${name}`)).toBeVisible();
  await expect(page.getByLabel('Filter credentials')).toHaveValue(name);
});

test('supports global and per-project overrides with scope filters and distinct cards', async ({ page, request }) => {
  const token = await csrfToken(request);
  const name = 'OVERRIDE_KEY_' + Date.now().toString().slice(-6);
  await apiJson(request, 'POST', '/api/secrets', token, { name, value: `override-global-${name}`, scope: 'global' });
  await page.goto('/secrets');
  await page.getByRole('button', { name: 'Add credential' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add credential' });
  await dialog.getByLabel('Credential name').fill(name);
  await dialog.getByLabel('Credential value').fill(`override-project-${name}`);
  await dialog.getByLabel('Credential scope').selectOption('project');
  await dialog.getByLabel('Project override target').selectOption(P1);
  await dialog.getByRole('button', { name: 'Save credential' }).click();
  await expect(dialog).toBeHidden();
  await page.getByLabel('Filter credentials').fill(name);
  const cards = page.locator('article.credential-card', { hasText: name });
  await expect(cards).toHaveCount(2);
  await expect(cards.filter({ hasText: 'Global' })).toBeVisible();
  await expect(cards.filter({ hasText: 'Project override · alpha' })).toBeVisible();
  await page.getByRole('button', { name: 'Global', exact: true }).click();
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText('Global');
  await page.getByRole('button', { name: 'Per-project overrides' }).click();
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText('Project override · alpha');
  await page.getByRole('button', { name: 'All scopes' }).click();
  await expect(cards).toHaveCount(2);
  // Values never rendered
  await expect(page.locator('body')).not.toContainText(`override-global-${name}`);
  await expect(page.locator('body')).not.toContainText(`override-project-${name}`);
});
