import { expect, test, type APIRequestContext } from '@playwright/test';
import { P1, P2, apiJson, createItemViaApi, csrfToken, expectNoSeriousAccessibilityViolations, uniqueName, resolveDriftIfNeeded } from './helpers';

async function clearProject(request: APIRequestContext, token: string, projectId: string) {
  let state = await apiJson<{ token: string; current: { refs: Array<{ itemId: string }> }; autoApply: boolean }>(
    request,
    'GET',
    `/api/projects/${projectId}`,
  );
  for (const ref of state.body.current.refs) {
    const res = await apiJson<{ token: string; current: { refs: Array<{ itemId: string }> }; autoApply: boolean }>(
      request,
      'POST',
      `/api/projects/${projectId}/current/toggle`,
      token,
      { expectedToken: state.body.token, itemId: ref.itemId, enabled: false },
    );
    state = { ...state, body: res.body };
  }
  if (state.body.autoApply) {
    const res = await apiJson<{ state: { token: string } }>(
      request,
      'POST',
      `/api/projects/${projectId}/auto-apply`,
      token,
      { expectedToken: state.body.token, autoApply: false },
    );
    void res;
  }
  await resolveDriftIfNeeded(request, token, projectId);
}

test('toggles Current items, saves a profile, applies manually, honors auto-apply, and shows reload guidance', async ({ page, request }) => {
  const token = await csrfToken(request);
  await clearProject(request, token, P1);
  const suffix = uniqueName('cur').replace(/[^a-z0-9-]/g, '-');
  const cfg = await createItemViaApi(request, token, {
    category: 'config',
    slug: `cfg-${suffix}`,
    displayName: `Current Config ${suffix}`,
    configKey: `provider_${suffix.replace(/-/g, '_')}`,
    value: { enabled: true },
  });
  await createItemViaApi(request, token, {
    category: 'context',
    slug: `ctx-${suffix}`,
    displayName: `Current Context ${suffix}`,
    body: 'Context body',
  });
  await createItemViaApi(request, token, {
    category: 'context',
    slug: `ctx2-${suffix}`,
    displayName: `Second Context ${suffix}`,
    body: 'Second body',
  });

  await page.goto(`/projects/${P1}/current`);
  await expect(page.getByRole('heading', { name: 'alpha' })).toBeVisible();
  const sections = ['Config', 'Context', 'Skills', 'Agents'];
  for (const section of sections) {
    await expect(page.getByRole('region', { name: `${section} section` })).toBeVisible();
  }
  // Initially empty active section counts and disabled Apply
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeDisabled();
  await expect(page.locator('.apply-reason')).toBeVisible();

  // Toggle config on -> pending; Headless because no saved profile matches
  await page.getByRole('button', { name: new RegExp(`Toggle Current Config ${suffix}: Disabled`) }).click();
  await expect(page.getByRole('button', { name: new RegExp(`Toggle Current Config ${suffix}: Enabled`) })).toBeVisible();
  await expect(page.getByText(/Headless — no saved profile matches Current/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
  expect((await apiJson<{ current: { refs: Array<{ itemId: string }> } }>(request, 'GET', `/api/projects/${P1}`)).body.current.refs.map((r) => r.itemId)).toContain(cfg.id);

  // Save Current as profile -> matching indicator and new tab
  const profileName = uniqueName('Current Profile');
  await page.getByRole('button', { name: 'Save Current as profile' }).click();
  const saveDialog = page.getByRole('dialog', { name: 'Save Current as profile' });
  await saveDialog.getByLabel('Profile name').fill(profileName);
  await saveDialog.getByRole('button', { name: 'Save profile' }).click();
  await expect(saveDialog).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Saved Current as profile' })).toContainText(profileName);
  await expect(page.getByRole('button', { name: profileName })).toBeVisible();
  await expect(page.getByText(`Matches profile: ${profileName}`)).toBeVisible();

  // Manual Apply (auto-apply off) writes files and shows reload guidance
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Apply status' })).toContainText(/applied to disk/i);
  await expect(page.getByRole('status').filter({ hasText: 'Apply status' })).toContainText(/Restart or reload OpenCode/i);
  await expect(page.getByRole('status').filter({ hasText: 'Apply status' })).toContainText(/not reloaded/i);
  await expect(page.getByText('Applied — up to date').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeDisabled();
  const snapshots = await apiJson<{ total: number }>(request, 'GET', `/api/projects/${P1}/snapshots`);
  expect(snapshots.body.total).toBeGreaterThanOrEqual(1);

  // Toggle another item with auto-apply off -> pending
  await page.getByRole('button', { name: new RegExp(`Toggle Current Context ${suffix}: Disabled`) }).click();
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
  await expect(page.getByText('Changes pending').first()).toBeVisible();

  // Turning Auto-apply on with pending work immediately applies and reports result
  await page.getByRole('switch', { name: 'Auto-apply' }).check();
  await expect(page.getByRole('switch', { name: 'Auto-apply' })).toBeChecked();
  await expect(page.getByRole('status').filter({ hasText: 'Apply status' })).toContainText('Auto-apply is on and applied pending changes');
  await expect(page.getByText('Applied — up to date').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeDisabled();
  const projectAfterAuto = await apiJson<{ autoApply: boolean }>(request, 'GET', `/api/projects/${P1}`);
  expect(projectAfterAuto.body.autoApply).toBe(true);

  // Toggle with auto-apply on applies automatically
  await page.getByRole('button', { name: new RegExp(`Toggle Second Context ${suffix}: Disabled`) }).click();
  await expect(page.getByRole('button', { name: new RegExp(`Toggle Second Context ${suffix}: Enabled`) })).toBeVisible();
  await expect(page.getByText('Applied — up to date').first()).toBeVisible();
  // Current state persists across refresh
  await page.reload();
  await expect(page.getByRole('button', { name: new RegExp(`Toggle Second Context ${suffix}: Enabled`) })).toBeVisible();
  // Turn auto-apply off persists
  await page.getByRole('switch', { name: 'Auto-apply' }).uncheck();
  await expect(page.getByRole('switch', { name: 'Auto-apply' })).not.toBeChecked();
  expect((await apiJson<{ autoApply: boolean }>(request, 'GET', `/api/projects/${P1}`)).body.autoApply).toBe(false);
  await expectNoSeriousAccessibilityViolations(page);
});

test('shows pinned/outdated badges, updates to latest, filters sections, and recovers truthfully from apply network failure', async ({ page, request }) => {
  const token = await csrfToken(request);
  await clearProject(request, token, P2);
  const suffix = uniqueName('pin').replace(/[^a-z0-9-]/g, '-');
  const ctx = await createItemViaApi(request, token, {
    category: 'context',
    slug: `pin-${suffix}`,
    displayName: `Pinned Context ${suffix}`,
    body: 'version one',
  });
  // Enable and pin current version via API
  const s0 = await apiJson<{ token: string }>(request, 'GET', `/api/projects/${P2}`);
  await apiJson(request, 'POST', `/api/projects/${P2}/current/toggle`, token, {
    expectedToken: s0.body.token,
    itemId: ctx.id,
    enabled: true,
  });
  const s1 = await apiJson<{ token: string }>(request, 'GET', `/api/projects/${P2}`);
  await apiJson(request, 'POST', `/api/projects/${P2}/current/pin`, token, {
    expectedToken: s1.body.token,
    itemId: ctx.id,
    versionId: ctx.latestVersionId,
  });
  // Publish a newer version; pinned project shows Pinned not Outdated
  await apiJson(request, 'PATCH', `/api/items/${ctx.id}`, token, {
    expectedToken: (await apiJson<{ token: string }>(request, 'GET', `/api/items/${ctx.id}`)).body.token,
    body: 'version two',
  });
  await page.goto(`/projects/${P2}/current`);
  const card = page.locator('article.item-card', { hasText: `Pinned Context ${suffix}` });
  await expect(card).toContainText(/Pinned/);
  await expect(card).not.toContainText('Outdated');
  // Filter sections by unique text
  await page.getByLabel('Context filter').fill(suffix);
  await expect(card).toBeVisible();
  await page.getByLabel('Context filter').fill('no-such-item-xyz');
  await expect(page.getByText(/No active items match this filter/)).toBeVisible();
  await page.getByLabel('Context filter').fill('');
  // Update to latest removes pin and becomes pending
  await card.getByRole('button', { name: 'Update to latest' }).click();
  await expect(card).not.toContainText(/Pinned v/);
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
  expect((await apiJson<{ pinnedCount: number }>(request, 'GET', `/api/projects/${P2}`)).body.pinnedCount).toBe(0);

  // Apply network failure leaves truthful pending state; retry succeeds
  await page.route('**/api/projects/*/apply', (route) => route.abort(), { times: 1 });
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByRole('alert').first()).toContainText(/Cannot reach the Changent server/i);
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
  await page.reload();
  await expect(page.getByText('Changes pending').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Apply status' })).toContainText(/Restart or reload OpenCode/i);
  await expect(page.getByText('Applied — up to date').first()).toBeVisible();
});

test('shows config conflicts naming blocks, missing-secret links, disables Apply with reasons, and resumes after fixes', async ({ page, request }) => {
  const token = await csrfToken(request);
  await clearProject(request, token, P2);
  const suffix = uniqueName('block').replace(/[^a-z0-9-]/g, '-');
  const key = `provider_${suffix.replace(/-/g, '_')}`;
  const a = await createItemViaApi(request, token, {
    category: 'config',
    slug: `dup-a-${suffix}`,
    displayName: `Duplicate A ${suffix}`,
    configKey: key,
    value: { a: 1 },
  });
  const b = await createItemViaApi(request, token, {
    category: 'config',
    slug: `dup-b-${suffix}`,
    displayName: `Duplicate B ${suffix}`,
    configKey: key,
    value: { b: 2 },
  });
  const secretItem = await createItemViaApi(request, token, {
    category: 'context',
    slug: `secret-${suffix}`,
    displayName: `Secret Context ${suffix}`,
    body: 'Use {{secret:MISSING_KEY_' + suffix.replace(/-/g, '_').toUpperCase() + '}}',
  });
  const missingKey = 'MISSING_KEY_' + suffix.replace(/-/g, '_').toUpperCase();
  // Enable duplicate config blocks via API to reach conflict state
  let st = await apiJson<{ token: string }>(request, 'GET', `/api/projects/${P2}`);
  await apiJson(request, 'POST', `/api/projects/${P2}/current/toggle`, token, {
    expectedToken: st.body.token,
    itemId: a.id,
    enabled: true,
  });
  st = await apiJson<{ token: string }>(request, 'GET', `/api/projects/${P2}`);
  await apiJson(request, 'POST', `/api/projects/${P2}/current/toggle`, token, {
    expectedToken: st.body.token,
    itemId: b.id,
    enabled: true,
  });
  st = await apiJson<{ token: string }>(request, 'GET', `/api/projects/${P2}`);
  await apiJson(request, 'POST', `/api/projects/${P2}/current/toggle`, token, {
    expectedToken: st.body.token,
    itemId: secretItem.id,
    enabled: true,
  });
  await page.goto(`/projects/${P2}/current`);
  // Conflict notice lists root key and both blocks; both cards have Conflict badge
  const notice = page.getByText('Apply blocked').locator('..');
  await expect(page.getByText(`Conflicting root key ${key}`)).toBeVisible();
  await expect(page.locator('.error-details li', { hasText: `Conflicting root key ${key}` })).toContainText(`Duplicate A ${suffix}`);
  await expect(page.locator('.error-details li', { hasText: `Conflicting root key ${key}` })).toContainText(`Duplicate B ${suffix}`);
  await expect(page.locator('article.item-card', { hasText: `Duplicate A ${suffix}` })).toContainText('Config key conflict');
  await expect(page.locator('article.item-card', { hasText: `Duplicate B ${suffix}` })).toContainText('Config key conflict');
  // Missing secret is linked by name to Secrets page
  const secretLink = page.getByRole('link', { name: missingKey });
  await expect(secretLink).toBeVisible();
  expect(await secretLink.getAttribute('href')).toBe(`/secrets?focus=${missingKey}`);
  await expect(page.locator('article.item-card', { hasText: `Secret Context ${suffix}` })).toContainText(`Missing secret: ${missingKey}`);
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeDisabled();
  await expect(page.locator('.apply-reason')).toContainText('blocked');

  // Resolve conflict by toggling duplicate B off via UI
  await page.getByRole('button', { name: new RegExp(`Toggle Duplicate B ${suffix}: Enabled`) }).click();
  await expect(page.locator('article.item-card', { hasText: `Duplicate B ${suffix}` })).not.toContainText('Config key conflict');
  // Missing secret still blocks
  await expect(page.getByText('Apply blocked')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeDisabled();
  // Add missing credential via API, reload; Apply becomes enabled
  await apiJson(request, 'POST', '/api/secrets', token, { name: missingKey, value: 'test-secret-value', scope: 'global' });
  await page.reload();
  await expect(page.getByText('Changes pending').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Apply status' })).toContainText(/Restart or reload OpenCode/i);
  void notice;
});
