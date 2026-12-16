import { expect, test, type APIRequestContext } from '@playwright/test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { P1, apiJson, createItemViaApi, csrfToken, expectNoSeriousAccessibilityViolations, targetRoot, uniqueName, resolveDriftIfNeeded } from './helpers';

async function clearProject(request: APIRequestContext, token: string, projectId: string) {
  let state = await apiJson<{ token: string; current: { refs: Array<{ itemId: string }> }; autoApply: boolean }>(
    request,
    'GET',
    `/api/projects/${projectId}`,
  );
  for (const ref of state.body.current.refs) {
    const res = await apiJson<typeof state.body>(request, 'POST', `/api/projects/${projectId}/current/toggle`, token, {
      expectedToken: state.body.token,
      itemId: ref.itemId,
      enabled: false,
    });
    state = { ...state, body: res.body };
  }
  if (state.body.autoApply) {
    await apiJson(request, 'POST', `/api/projects/${projectId}/auto-apply`, token, {
      expectedToken: state.body.token,
      autoApply: false,
    });
  }
  await resolveDriftIfNeeded(request, token, projectId);
}

test('shows redacted history/snapshot diffs, blocks restore on missing credential, records failed attempts, and restores with pinned versions', async ({ page, request }) => {
  const token = await csrfToken(request);
  await clearProject(request, token, P1);
  const suffix = uniqueName('hist').replace(/[^a-z0-9]/g, '_');
  const keyName = `HIST_KEY_${suffix}`;
  const oldSecret = `SENTINEL-HISTORY-OLD-${suffix}`;
  const newSecret = `SENTINEL-HISTORY-NEW-${suffix}`;
  await apiJson(request, 'POST', '/api/secrets', token, { name: keyName, value: oldSecret, scope: 'global' });
  const slug = uniqueName('hist-ctx').replace(/[^a-z0-9-]/g, '-');
  const item = await createItemViaApi(request, token, {
    category: 'context',
    slug,
    displayName: `History Context ${suffix}`,
    body: `Version one {{secret:${keyName}}}`,
  });
  const v1VersionId = item.latestVersionId;
  const p1 = await apiJson<{ token: string }>(request, 'GET', `/api/projects/${P1}`);
  await apiJson(request, 'POST', `/api/projects/${P1}/current/toggle`, token, {
    expectedToken: p1.body.token,
    itemId: item.id,
    enabled: true,
  });
  // Apply requires an idempotency key header; use request.fetch directly.
  const applyCall = async (key: string) => {
    const res = await request.fetch(`http://127.0.0.1:3100/api/projects/${P1}/apply`, {
      method: 'POST',
      headers: { 'x-changent-csrf': token, 'content-type': 'application/json', 'idempotency-key': key },
      data: {},
    });
    expect(res.status()).toBe(200);
    return (await res.json()) as { snapshot: { id: string } };
  };
  const first = await applyCall(`hist-v1-${Date.now()}`);
  await apiJson(request, 'PATCH', `/api/items/${item.id}`, token, {
    expectedToken: (await apiJson<{ token: string }>(request, 'GET', `/api/items/${item.id}`)).body.token,
    body: `Version two {{secret:${keyName}}}`,
  });
  const second = await applyCall(`hist-v2-${Date.now()}`);
  expect(second.snapshot.id).not.toBe(first.snapshot.id);
  const ourSnapshots = (await apiJson<{ snapshots: Array<{ id: string; files: Array<{ path: string }> }> }>(request, 'GET', `/api/projects/${P1}/snapshots?limit=200`)).body.snapshots.filter(
    (snap) => snap.files.some((f) => f.path === `context/${slug}.md`),
  );
  const ourV1Snapshot = ourSnapshots.find((snap) => snap.id === first.snapshot.id)!;
  expect(ourV1Snapshot.id).toBe(first.snapshot.id);

  await page.goto(`/projects/${P1}/history`);
  await expect(page.getByRole('heading', { name: 'Project history' })).toBeVisible();
  await expect(page.locator('body')).not.toContainText(oldSecret);
  const snapshotEntries = page.locator('li.history-entry').filter({ has: page.getByRole('button', { name: 'Restore this snapshot' }) });
  await expect(snapshotEntries.first()).toBeVisible();
  // Inspect newest snapshot detail: resolved versions, managed paths, placeholder-only logical diff
  await snapshotEntries.first().getByRole('button', { name: 'Inspect snapshot' }).click();
  const detailDialog = page.getByRole('dialog', { name: 'Snapshot detail' });
  await expect(detailDialog).toContainText('Resolved item versions');
  await expect(detailDialog).toContainText(`v2`);
  await expect(detailDialog).toContainText('context/' + slug + '.md');
  await expect(detailDialog).toContainText('Logical diff (placeholders only)');
  await expect(detailDialog).toContainText(`Version one {{secret:${keyName}}}`);
  await expect(detailDialog).toContainText(`Version two {{secret:${keyName}}}`);
  await expect(detailDialog).not.toContainText(oldSecret);
  await expect(detailDialog).not.toContainText(newSecret);
  await detailDialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(detailDialog).toBeHidden();

  // Delete credential -> restore blocked atomically and failed attempt visible in history
  await apiJson(request, 'DELETE', `/api/secrets/${keyName}?scope=global`, token);
  await page.reload();
  const oldSnapshotEntry = page.locator(`li.history-entry[data-snapshot-id="${first.snapshot.id}"]`);
  await oldSnapshotEntry.getByRole('button', { name: 'Restore this snapshot' }).click();
  const confirmDialog = page.getByRole('dialog', { name: 'Restore project snapshot?' });
  await expect(confirmDialog).toContainText('pinned');
  await expect(confirmDialog).toContainText('current credential values');
  await expect(confirmDialog).toContainText('missing credential blocks');
  await confirmDialog.getByRole('button', { name: 'Restore snapshot' }).click();
  await expect(confirmDialog.getByRole('alert').first()).toContainText(`Missing credential: ${keyName}`);
  await confirmDialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirmDialog).toBeHidden();
  const stateAfterBlocked = await apiJson<{ pinnedCount: number }>(request, 'GET', `/api/projects/${P1}`);
  expect(stateAfterBlocked.body.pinnedCount).toBe(0);
  await page.reload();
  await expect(page.locator('li.history-entry', { hasText: `Missing credential: ${keyName}` })).toBeVisible();
  await expect(page.locator('body')).not.toContainText(oldSecret);

  // Re-add current credential, simulate network failure once, then restore successfully with current credential value
  await apiJson(request, 'POST', '/api/secrets', token, { name: keyName, value: newSecret, scope: 'global' });
  await page.reload();
  const oldSnapshotEntry2 = page.locator(`li.history-entry[data-snapshot-id="${first.snapshot.id}"]`);
  await oldSnapshotEntry2.getByRole('button', { name: 'Restore this snapshot' }).click();
  const confirm2 = page.getByRole('dialog', { name: 'Restore project snapshot?' });
  await page.route('**/restore', (route) => route.abort(), { times: 1 });
  await confirm2.getByRole('button', { name: 'Restore snapshot' }).click();
  await expect(confirm2.getByRole('alert').first()).toContainText(/Cannot reach the Changent server/i);
  await confirm2.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm2).toBeHidden();
  expect((await apiJson<{ pinnedCount: number }>(request, 'GET', `/api/projects/${P1}`)).body.pinnedCount).toBe(0);
  await page.reload();
  const oldSnapshotEntry3 = page.locator(`li.history-entry[data-snapshot-id="${first.snapshot.id}"]`);
  await oldSnapshotEntry3.getByRole('button', { name: 'Restore this snapshot' }).click();
  const confirm3 = page.getByRole('dialog', { name: 'Restore project snapshot?' });
  await confirm3.getByRole('button', { name: 'Restore snapshot' }).click();
  await expect(confirm3).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Apply status' })).toContainText('Restored project from snapshot');
  await expect(page.getByRole('status').filter({ hasText: 'Apply status' })).toContainText(/restart or reload OpenCode/i);
  const restoredState = await apiJson<{ pinnedCount: number; current: { refs: Array<{ itemId: string; versionId: string | null }> }; headless: boolean }>(
    request,
    'GET',
    `/api/projects/${P1}`,
  );
  expect(restoredState.body.pinnedCount).toBe(1);
  expect(restoredState.body.current.refs[0]).toEqual({ itemId: item.id, versionId: v1VersionId });
  expect(restoredState.body.headless).toBe(true);
  // Live target rendered with current credential value, not old credential value
  const live = readFileSync(join(targetRoot(P1), 'context', `${slug}.md`), 'utf8');
  expect(live).toBe(`Version one ${newSecret}`);
  // New appended history entries visible; old records retained; no resolved values in UI
  await expect(page.locator('li.history-entry', { hasText: 'Project restore' }).or(page.locator('li.history-entry', { hasText: 'Apply' })).first()).toBeVisible();
  await expect(page.locator('body')).not.toContainText(oldSecret);
  await expect(page.locator('body')).not.toContainText(newSecret);
  const snaps = await apiJson<{ snapshots: Array<{ trigger: string }>; total: number }>(request, 'GET', `/api/projects/${P1}/snapshots`);
  expect(snaps.body.total).toBeGreaterThanOrEqual(3);
  expect(snaps.body.snapshots[0]?.trigger).toBe('restore');
  // Inspect newest restored snapshot still redacts resolved secret
  const newestRestore = (await apiJson<{ snapshots: Array<{ id: string; trigger: string }> }>(request, 'GET', `/api/projects/${P1}/snapshots`)).body.snapshots.find((snap) => snap.trigger === 'restore')!;
  const restoredEntry = page.locator(`li.history-entry[data-snapshot-id="${newestRestore.id}"]`);
  await restoredEntry.getByRole('button', { name: 'Inspect snapshot' }).click();
  const restoredDetail = page.getByRole('dialog', { name: 'Snapshot detail' });
  await expect(restoredDetail).toContainText(`{{secret:${keyName}}}`);
  await expect(restoredDetail).not.toContainText(newSecret);
  await restoredDetail.getByRole('button', { name: 'Close', exact: true }).click();
  await expectNoSeriousAccessibilityViolations(page);
});

test('resolves drift from the workspace with encrypted-preimage confirmation, cancel, and restore-last-applied', async ({ page, request }) => {
  const token = await csrfToken(request);
  await clearProject(request, token, P1);
  const suffix = uniqueName('driftui').replace(/[^a-z0-9]/g, '_');
  const slug = uniqueName('drift-ctx').replace(/[^a-z0-9-]/g, '-');
  const item = await createItemViaApi(request, token, {
    category: 'context',
    slug,
    displayName: `Drift Context ${suffix}`,
    body: `Desired v1 ${suffix}`,
  });
  const p1 = await apiJson<{ token: string }>(request, 'GET', `/api/projects/${P1}`);
  await apiJson(request, 'POST', `/api/projects/${P1}/current/toggle`, token, {
    expectedToken: p1.body.token,
    itemId: item.id,
    enabled: true,
  });
  await request.fetch(`http://127.0.0.1:3100/api/projects/${P1}/apply`, {
    method: 'POST',
    headers: { 'x-changent-csrf': token, 'content-type': 'application/json', 'idempotency-key': `drift-init-${Date.now()}` },
    data: {},
  });
  const livePath = join(targetRoot(P1), 'context', `${slug}.md`);
  expect(existsSync(livePath)).toBe(true);
  const externalSentinel = `SENTINEL-EXTERNAL-DRIFT-${suffix}`;
  writeFileSync(livePath, externalSentinel);
  await page.goto(`/projects/${P1}/current`);
  await expect(page.getByText('External changes detected').first()).toBeVisible();
  await page.getByRole('button', { name: 'Resolve external changes' }).click();
  const driftDialog = page.getByRole('dialog', { name: 'Resolve external changes' });
  await expect(driftDialog).toContainText(`context/${slug}.md`);
  await expect(driftDialog).toContainText('modified');
  await driftDialog.getByRole('button', { name: 'Overwrite with app state' }).click();
  await expect(driftDialog).toContainText('Confirm overwrite with app state');
  await expect(driftDialog).toContainText('encrypted pre-image');
  await expect(driftDialog).toContainText(`context/${slug}.md`);
  await driftDialog.getByRole('button', { name: 'Back' }).click();
  // Cancel/Edit leaves target untouched
  await driftDialog.getByRole('button', { name: 'Cancel / edit Current' }).click();
  await expect(driftDialog).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Apply status' })).toContainText('Target files were left unchanged');
  await expect(page.getByText('External changes detected').first()).toBeVisible();
  expect(readFileSync(livePath, 'utf8')).toBe(externalSentinel);
  // Overwrite confirm restores desired file and removes drift
  await page.getByRole('button', { name: 'Resolve external changes' }).click();
  const driftDialog2 = page.getByRole('dialog', { name: 'Resolve external changes' });
  await driftDialog2.getByRole('button', { name: 'Overwrite with app state' }).click();
  await driftDialog2.getByRole('button', { name: 'Capture pre-image and overwrite' }).click();
  await expect(driftDialog2).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Apply status' })).toContainText('External changes resolved');
  expect(readFileSync(livePath, 'utf8')).toBe(`Desired v1 ${suffix}`);
  await expect(page.locator('body')).not.toContainText(externalSentinel);
  // History shows drift resolution snapshot with placeholder-only diff
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Project history' })).toBeVisible();
  await expect(page.locator('li.history-entry', { hasText: 'Drift resolved' })).toBeVisible();
  // Create external drift + pending Current v2, then restore last applied (v1) with confirmation
  await apiJson(request, 'PATCH', `/api/items/${item.id}`, token, {
    expectedToken: (await apiJson<{ token: string }>(request, 'GET', `/api/items/${item.id}`)).body.token,
    body: `Desired v2 ${suffix}`,
  });
  writeFileSync(livePath, `External two ${suffix}`);
  await page.goto(`/projects/${P1}/current`);
  await page.getByRole('button', { name: 'Resolve external changes' }).click();
  const driftDialog3 = page.getByRole('dialog', { name: 'Resolve external changes' });
  await driftDialog3.getByRole('button', { name: 'Restore last applied' }).click();
  await expect(driftDialog3).toContainText('capture an encrypted pre-image');
  await expect(driftDialog3).toContainText('current credential values');
  await driftDialog3.getByRole('button', { name: 'Capture pre-image and restore last applied' }).click();
  await expect(driftDialog3).toBeHidden();
  expect(readFileSync(livePath, 'utf8')).toBe(`Desired v1 ${suffix}`);
  const stateAfterRestore = await apiJson<{ pendingUpdateCount: number }>(request, 'GET', `/api/projects/${P1}`);
  expect(stateAfterRestore.body.pendingUpdateCount).toBe(1);
  // Missing file drift reports no pre-image note
  rmSync(livePath);
  await page.reload();
  await page.getByRole('button', { name: 'Resolve external changes' }).click();
  const driftDialog4 = page.getByRole('dialog', { name: 'Resolve external changes' });
  await expect(driftDialog4).toContainText('missing');
  await expect(driftDialog4).toContainText('no pre-image exists');
  await driftDialog4.getByRole('button', { name: 'Cancel / edit Current' }).click();
  await expect(driftDialog4).toBeHidden();
});

test('offers item version restore and profile revision restore with confirmation and visible appended history', async ({ page, request }) => {
  const token = await csrfToken(request);
  await clearProject(request, token, P1);
  const suffix = uniqueName('restoreui').replace(/[^a-z0-9]/g, '_');
  const slug = uniqueName('restore-item').replace(/[^a-z0-9-]/g, '-');
  const item = await createItemViaApi(request, token, {
    category: 'context',
    slug,
    displayName: `Restore Item ${suffix}`,
    body: 'Item content v1',
  });
  const v1Id = item.latestVersionId;
  const itemNow = await apiJson<{ token: string }>(request, 'GET', `/api/items/${item.id}`);
  await apiJson(request, 'PATCH', `/api/items/${item.id}`, token, { expectedToken: itemNow.body.token, body: 'Item content v2' });
  const p1st = await apiJson<{ token: string }>(request, 'GET', `/api/projects/${P1}`);
  await apiJson(request, 'POST', `/api/projects/${P1}/current/toggle`, token, {
    expectedToken: p1st.body.token,
    itemId: item.id,
    enabled: true,
  });
  await page.goto('/library');
  await page.getByLabel('Search library').fill(slug);
  const card = page.locator('article.item-summary-card', { hasText: slug });
  await card.getByRole('button', { name: 'Version history' }).click();
  const historyDialog = page.getByRole('dialog', { name: new RegExp(`History — Restore Item ${suffix}`) });
  await expect(historyDialog).toContainText('Version 2');
  await historyDialog.getByRole('button', { name: 'Restore version' }).click();
  const confirmPanel = historyDialog.getByRole('region', { name: 'Confirm item version restore' });
  await expect(confirmPanel).toContainText('Older and newer versions stay immutable');
  await expect(confirmPanel).toContainText('Unpinned project references become pending updates');
  await expect(confirmPanel).toContainText('pinned references stay unchanged');
  await confirmPanel.getByRole('button', { name: 'Confirm version restore' }).click();
  await expect(historyDialog.getByRole('status').filter({ hasText: 'Item restored' })).toContainText('Restored version 1 as new latest version 3');
  await expect(historyDialog.getByRole('status').filter({ hasText: 'Item restored' })).toContainText('alpha (unpinned');
  await expect(historyDialog).toContainText('Version 3');
  await expect(historyDialog).toContainText('Version 1');
  await expect(historyDialog).toContainText('Version 2');
  await expect(historyDialog).toContainText('Latest');
  await historyDialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  await expect(historyDialog).toBeHidden();
  const detail = await apiJson<{ latestVersionNumber: number; latestVersionId: string; content: { body: string } }>(
    request,
    'GET',
    `/api/items/${item.id}`,
  );
  expect(detail.body.latestVersionNumber).toBe(3);
  expect(detail.body.content.body).toBe('Item content v1');
  const versions = await apiJson<{ versions: Array<{ id: string; versionNumber: number; restoredFrom?: string }> }>(
    request,
    'GET',
    `/api/items/${item.id}/versions`,
  );
  expect(versions.body.versions.map((v) => v.versionNumber)).toEqual([3, 2, 1]);
  expect(versions.body.versions[0]?.restoredFrom).toBe(v1Id);
  const pendingState = await apiJson<{ refStates: Array<{ pendingUpdate: boolean }> }>(request, 'GET', `/api/projects/${P1}`);
  expect(pendingState.body.refStates[0]?.pendingUpdate).toBe(true);

  // Archived item history remains visible but restore is unavailable
  await clearProject(request, token, P1);
  await apiJson(request, 'POST', `/api/items/${item.id}/archive`, token, {
    expectedToken: (await apiJson<{ token: string }>(request, 'GET', `/api/items/${item.id}`)).body.token,
  });
  await page.goto('/library');
  await page.getByLabel('Show archived').check();
  await page.getByLabel('Search library').fill(slug);
  const archivedCard = page.locator('article.item-summary-card', { hasText: slug });
  await archivedCard.getByRole('button', { name: 'Version history' }).click();
  const archivedHistory = page.getByRole('dialog', { name: new RegExp(`History — Restore Item ${suffix}`) });
  await expect(archivedHistory).toContainText('Archived — restore unavailable');
  await expect(archivedHistory.getByRole('button', { name: 'Restore version' })).toHaveCount(0);
  await archivedHistory.getByRole('button', { name: 'Close', exact: true }).last().click();
  await expect(archivedHistory).toBeHidden();

  // Profile revision restore UI: older selection restored as new revision, project Current untouched and becomes Headless
  await clearProject(request, token, P1);
  const a = await createItemViaApi(request, token, {
    category: 'context',
    slug: `pr-a-${slug}`,
    displayName: `Profile Restore A ${suffix}`,
    body: 'a',
  });
  const b = await createItemViaApi(request, token, {
    category: 'context',
    slug: `pr-b-${slug}`,
    displayName: `Profile Restore B ${suffix}`,
    body: 'b',
  });
  const profileName = uniqueName('Restore Profile');
  const created = await apiJson<{ id: string; token: string }>(request, 'POST', '/api/profiles', token, { name: profileName });
  let ptoken = created.body.token;
  const toggled = await apiJson<{ token: string }>(request, 'POST', `/api/profiles/${created.body.id}/items`, token, {
    expectedToken: ptoken,
    itemId: a.id,
    enabled: true,
  });
  ptoken = toggled.body.token;
  await apiJson(request, 'POST', `/api/profiles/${created.body.id}/items`, token, {
    expectedToken: ptoken,
    itemId: b.id,
    enabled: true,
  });
  // Project Current matches the [a,b] profile selection
  let state = await apiJson<{ token: string }>(request, 'GET', `/api/projects/${P1}`);
  await apiJson(request, 'POST', `/api/projects/${P1}/current/toggle`, token, {
    expectedToken: state.body.token,
    itemId: a.id,
    enabled: true,
  });
  state = await apiJson<{ token: string }>(request, 'GET', `/api/projects/${P1}`);
  await apiJson(request, 'POST', `/api/projects/${P1}/current/toggle`, token, {
    expectedToken: state.body.token,
    itemId: b.id,
    enabled: true,
  });
  const currentBefore = await apiJson<{ token: string; current: { refs: Array<{ itemId: string }> }; matchedProfileId: string | null }>(
    request,
    'GET',
    `/api/projects/${P1}`,
  );
  expect(currentBefore.body.matchedProfileId).toBe(created.body.id);
  await page.goto(`/projects/${P1}/profile/${created.body.id}`);
  await page.getByRole('button', { name: 'Profile history' }).click();
  const profileHistory = page.getByRole('dialog', { name: `Profile history — ${profileName}` });
  await expect(profileHistory).toContainText('Template updated');
  const restoreBtn = profileHistory
    .locator('.history-entry')
    .filter({ hasText: /Template updated \(1 enabled item\)/ })
    .getByRole('button', { name: 'Restore this selection' });
  await restoreBtn.click();
  const restoreConfirm = profileHistory.getByRole('region', { name: 'Confirm profile restore' });
  await expect(restoreConfirm).toContainText('project Current selections');
  await expect(restoreConfirm).toContainText('not changed');
  await restoreConfirm.getByRole('button', { name: 'Confirm profile restore' }).click();
  await expect(profileHistory.getByRole('status').filter({ hasText: 'Profile restored' })).toContainText('Headless');
  await expect(profileHistory).toContainText('profile.restored');
  await profileHistory.getByRole('button', { name: 'Close', exact: true }).last().click();
  await expect(profileHistory).toBeHidden();
  const currentAfter = await apiJson<{ current: { refs: Array<{ itemId: string }> }; headless: boolean; matchedProfileId: string | null }>(
    request,
    'GET',
    `/api/projects/${P1}`,
  );
  expect(currentAfter.body.current.refs.map((r) => r.itemId).sort()).toEqual([a.id, b.id].sort());
  expect(currentAfter.body.headless).toBe(true);
  expect(currentAfter.body.matchedProfileId).toBeNull();
  const profileAfter = await apiJson<{ enabled: { context: string[] } }>(request, 'GET', `/api/profiles/${created.body.id}?view=false`);
  expect(profileAfter.body.enabled.context).toEqual([a.id]);
  await expect(page.getByText('Project Current is Headless')).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page);
});
