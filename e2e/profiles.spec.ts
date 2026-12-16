import { expect, test, type APIRequestContext } from '@playwright/test';
import { P1, P2, apiJson, createItemViaApi, csrfToken, expectNoSeriousAccessibilityViolations, uniqueName, resolveDriftIfNeeded } from './helpers';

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

test('creates/renames/clones/archives profiles, edits templates without changing live files, and applies with confirmation', async ({ page, request }) => {
  const token = await csrfToken(request);
  await clearProject(request, token, P1);
  const p1SnapsBase = (await apiJson<{ total: number }>(request, 'GET', `/api/projects/${P1}/snapshots`)).body.total;
  const suffix = uniqueName('prof').replace(/[^a-z0-9-]/g, '-');
  const item = await createItemViaApi(request, token, {
    category: 'context',
    slug: `prof-ctx-${suffix}`,
    displayName: `Profile Context ${suffix}`,
    body: 'profile context body',
  });

  await page.goto(`/projects/${P1}/current`);
  await page.getByRole('button', { name: /New profile/ }).click();
  const newDialog = page.getByRole('dialog', { name: 'New profile' });
  const profileName = uniqueName('Profile UI');
  await newDialog.getByLabel('Profile name').fill(profileName);
  await newDialog.getByLabel('Profile description').fill('Created from workspace');
  await newDialog.getByRole('button', { name: 'Create profile' }).click();
  await expect(newDialog).toBeHidden();
  await expect(page.getByRole('button', { name: profileName, exact: true })).toBeVisible();
  const profileState = await apiJson<{ profiles: Array<{ id: string; name: string }> }>(request, 'GET', '/api/profiles');
  const profileId = profileState.body.profiles.find((p) => p.name === profileName)!.id;
  await expect(page).toHaveURL(new RegExp(`/projects/${P1}/profile/${profileId}$`));
  const workspace = page.locator('.project-workspace');
  await expect(workspace).toContainText('Editing this profile saves the template immediately');
  await expect(workspace).toContainText('No project Current selection or applied files are changed until you choose Apply profile to project');

  // Toggle item in profile template: persists immediately, does not touch project Current or live files
  await page.getByRole('button', { name: new RegExp(`Toggle Profile Context ${suffix}: Disabled`) }).click();
  await expect(page.getByRole('button', { name: new RegExp(`Toggle Profile Context ${suffix}: Enabled`) })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Profile template updated' })).toContainText('No project Current selection or applied files were changed');
  const p1State = await apiJson<{ current: { refs: unknown[] }; headless: boolean; matchedProfileId: string | null; token: string }>(request, 'GET', `/api/projects/${P1}`);
  expect(p1State.body.current.refs).toEqual([]);
  expect(p1State.body.matchedProfileId).not.toBe(profileId);
  expect((await apiJson<{ total: number }>(request, 'GET', `/api/projects/${P1}/snapshots`)).body.total).toBe(p1SnapsBase);

  // Rename profile
  const renamed = uniqueName('Profile Renamed');
  await page.getByRole('button', { name: 'Rename', exact: true }).click();
  const renameDialog = page.getByRole('dialog', { name: 'Rename profile' });
  await renameDialog.getByLabel('Profile name').fill(renamed);
  await renameDialog.getByRole('button', { name: 'Save name' }).click();
  await expect(renameDialog).toBeHidden();
  await expect(page.getByRole('button', { name: renamed, exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: renamed })).toBeVisible();

  // Clone profile -> new independent tab
  const clonedName = uniqueName('Profile Clone');
  await page.getByRole('button', { name: 'Clone', exact: true }).click();
  const cloneDialog = page.getByRole('dialog', { name: 'Clone profile' });
  await cloneDialog.getByLabel('Profile name').fill(clonedName);
  await cloneDialog.getByRole('button', { name: 'Clone profile' }).click();
  await expect(cloneDialog).toBeHidden();
  await expect(page.getByRole('button', { name: clonedName, exact: true })).toBeVisible();
  const cloneState = await apiJson<{ profiles: Array<{ id: string; name: string; enabled: { context: string[] } }> }>(request, 'GET', '/api/profiles');
  const clone = cloneState.body.profiles.find((p) => p.name === clonedName)!;
  expect(clone.enabled.context).toEqual([item.id]);
  // Archive clone -> tab removed, project Current still unchanged
  await page.getByRole('button', { name: 'Archive', exact: true }).click();
  const archiveDialog = page.getByRole('dialog', { name: new RegExp(`Archive "${clonedName}"`) });
  await archiveDialog.getByRole('button', { name: 'Archive profile' }).click();
  await expect(archiveDialog).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/projects/${P1}/current$`));
  await expect(page.getByRole('button', { name: clonedName, exact: true })).toHaveCount(0);
  expect((await apiJson<{ current: { refs: unknown[] } }>(request, 'GET', `/api/projects/${P1}`)).body.current.refs).toEqual([]);

  // Return to original profile tab and apply: headless/differs requires confirmation; Cancel leaves files/Current unchanged
  await page.getByRole('button', { name: renamed, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${P1}/profile/${profileId}$`));
  await page.getByRole('button', { name: 'Apply profile to project' }).click();
  const confirmDialog = page.getByRole('dialog', { name: 'Replace Current and apply this profile?' });
  await expect(confirmDialog).toContainText('discarding local Current changes');
  await expect(confirmDialog).toContainText('always writes files even when auto-apply is off');
  await confirmDialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirmDialog).toBeHidden();
  expect((await apiJson<{ current: { refs: unknown[] } }>(request, 'GET', `/api/projects/${P1}`)).body.current.refs).toEqual([]);
  expect((await apiJson<{ total: number }>(request, 'GET', `/api/projects/${P1}/snapshots`)).body.total).toBe(p1SnapsBase);
  // Confirm applies even with auto-apply off, replaces Current with latest refs, updates match state
  await page.getByRole('button', { name: 'Apply profile to project' }).click();
  const confirmDialog2 = page.getByRole('dialog', { name: 'Replace Current and apply this profile?' });
  await confirmDialog2.getByRole('button', { name: 'Replace Current and apply' }).click();
  await expect(confirmDialog2).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Apply status' })).toContainText(`Applied profile "${renamed}"`);
  await expect(page.getByRole('status').filter({ hasText: 'Apply status' })).toContainText('Restart or reload OpenCode');
  const afterApply = await apiJson<{ current: { refs: Array<{ itemId: string; versionId: string | null }> }; matchedProfileId: string | null; autoApply: boolean }>(
    request,
    'GET',
    `/api/projects/${P1}`,
  );
  expect(afterApply.body.current.refs).toEqual([{ itemId: item.id, versionId: null }]);
  expect(afterApply.body.matchedProfileId).toBe(profileId);
  expect(afterApply.body.autoApply).toBe(false);
  const snaps = await apiJson<{ snapshots: Array<{ trigger: string; sourceProfileId: string | null }>; total: number }>(
    request,
    'GET',
    `/api/projects/${P1}/snapshots`,
  );
  expect(snaps.body.total).toBe(p1SnapsBase + 1);
  expect(snaps.body.snapshots[0]).toMatchObject({ trigger: 'profile', sourceProfileId: profileId });

  // Edit applied profile template (toggle off): project Current/files unchanged, project becomes Headless
  await page.getByRole('button', { name: new RegExp(`Toggle Profile Context ${suffix}: Enabled`) }).click();
  await expect(page.getByRole('button', { name: new RegExp(`Toggle Profile Context ${suffix}: Disabled`) })).toBeVisible();
  const afterEdit = await apiJson<{ current: { refs: unknown[] }; headless: boolean; matchedProfileId: string | null }>(
    request,
    'GET',
    `/api/projects/${P1}`,
  );
  expect(afterEdit.body.current.refs).toEqual([{ itemId: item.id, versionId: null }]);
  expect(afterEdit.body.headless).toBe(true);
  expect(afterEdit.body.matchedProfileId).toBeNull();
  expect((await apiJson<{ total: number }>(request, 'GET', `/api/projects/${P1}/snapshots`)).body.total).toBe(p1SnapsBase + 1);
  // Re-apply edited profile (now empty selection) requires confirmation and removes Current item/files via new snapshot
  await page.getByRole('button', { name: 'Apply profile to project' }).click();
  const confirm3 = page.getByRole('dialog', { name: 'Replace Current and apply this profile?' });
  await confirm3.getByRole('button', { name: 'Replace Current and apply' }).click();
  await expect(confirm3).toBeHidden();
  expect((await apiJson<{ current: { refs: unknown[] } }>(request, 'GET', `/api/projects/${P1}`)).body.current.refs).toEqual([]);
  expect((await apiJson<{ total: number }>(request, 'GET', `/api/projects/${P1}/snapshots`)).body.total).toBe(p1SnapsBase + 2);
  await expectNoSeriousAccessibilityViolations(page);
});

test('profile apply preflight failure leaves Current and files unchanged, and applies independently per project', async ({ page, request }) => {
  const token = await csrfToken(request);
  await clearProject(request, token, P1);
  await clearProject(request, token, P2);
  const p2SnapsBase = (await apiJson<{ total: number }>(request, 'GET', `/api/projects/${P2}/snapshots`)).body.total;
  const suffix = uniqueName('ind').replace(/[^a-z0-9-]/g, '-');
  const item = await createItemViaApi(request, token, {
    category: 'context',
    slug: `ind-ctx-${suffix}`,
    displayName: `Independent Context ${suffix}`,
    body: 'independent body',
  });
  const profileName = uniqueName('Independent Profile');
  const created = await apiJson<{ id: string; token: string }>(request, 'POST', '/api/profiles', token, { name: profileName });
  await apiJson(request, 'POST', `/api/profiles/${created.body.id}/items`, token, {
    expectedToken: created.body.token,
    itemId: item.id,
    enabled: true,
  });
  // Apply profile to P1 through UI with confirmation
  await page.goto(`/projects/${P1}/profile/${created.body.id}`);
  await page.getByRole('button', { name: 'Apply profile to project' }).click();
  const confirm = page.getByRole('dialog', { name: 'Replace Current and apply this profile?' });
  await confirm.getByRole('button', { name: 'Replace Current and apply' }).click();
  await expect(confirm).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Apply status' })).toContainText('Applied profile');
  // P2 completely independent
  const p2 = await apiJson<{ current: { refs: unknown[] }; matchedProfileId: string | null }>(request, 'GET', `/api/projects/${P2}`);
  expect(p2.body.current.refs).toEqual([]);
  expect(p2.body.matchedProfileId).not.toBe(created.body.id);
  expect((await apiJson<{ total: number }>(request, 'GET', `/api/projects/${P2}/snapshots`)).body.total).toBe(p2SnapsBase);
  // Enable auto-apply on P2; applying profile to P2 still works and leaves P1 unchanged
  const p2st = await apiJson<{ token: string }>(request, 'GET', `/api/projects/${P2}`);
  await apiJson(request, 'POST', `/api/projects/${P2}/auto-apply`, token, { expectedToken: p2st.body.token, autoApply: true });
  await page.getByLabel('Project switcher').selectOption(P2);
  await page.getByRole('button', { name: profileName, exact: true }).click();
  await page.getByRole('button', { name: 'Apply profile to project' }).click();
  const confirm2 = page.getByRole('dialog', { name: 'Replace Current and apply this profile?' });
  await confirm2.getByRole('button', { name: 'Replace Current and apply' }).click();
  await expect(confirm2).toBeHidden();
  const p1AfterP2 = await apiJson<{ current: { refs: Array<{ itemId: string }> }; matchedProfileId: string | null }>(request, 'GET', `/api/projects/${P1}`);
  expect(p1AfterP2.body.current.refs.map((r) => r.itemId)).toEqual([item.id]);
  expect(p1AfterP2.body.matchedProfileId).toBe(created.body.id);
  const p2After = await apiJson<{ current: { refs: Array<{ itemId: string }> }; matchedProfileId: string | null; autoApply: boolean }>(request, 'GET', `/api/projects/${P2}`);
  expect(p2After.body.current.refs.map((r) => r.itemId)).toEqual([item.id]);
  expect(p2After.body.matchedProfileId).toBe(created.body.id);
  expect(p2After.body.autoApply).toBe(true);

  // Preflight failure: profile with two config blocks sharing root key leaves Current/files unchanged
  const cfgA = await createItemViaApi(request, token, {
    category: 'config',
    slug: `conf-a-${suffix}`,
    displayName: `Conflict A ${suffix}`,
    configKey: `dup_${suffix.replace(/-/g, '_')}`,
    value: 1,
  });
  const cfgB = await createItemViaApi(request, token, {
    category: 'config',
    slug: `conf-b-${suffix}`,
    displayName: `Conflict B ${suffix}`,
    configKey: `dup_${suffix.replace(/-/g, '_')}`,
    value: 2,
  });
  const badProfileName = uniqueName('Conflict Profile');
  const bad = await apiJson<{ id: string; token: string }>(request, 'POST', '/api/profiles', token, { name: badProfileName });
  let bt = bad.body.token;
  const addA = await apiJson<{ token: string }>(request, 'POST', `/api/profiles/${bad.body.id}/items`, token, {
    expectedToken: bt,
    itemId: cfgA.id,
    enabled: true,
  });
  bt = addA.body.token;
  await apiJson(request, 'POST', `/api/profiles/${bad.body.id}/items`, token, { expectedToken: bt, itemId: cfgB.id, enabled: true });
  await page.getByLabel('Project switcher').selectOption(P2);
  const p2Before = await apiJson<{ current: { refs: unknown[] }; token: string }>(request, 'GET', `/api/projects/${P2}`);
  const p2SnapsBefore = (await apiJson<{ total: number }>(request, 'GET', `/api/projects/${P2}/snapshots`)).body.total;
  await page.getByRole('button', { name: badProfileName, exact: true }).click();
  await page.getByRole('button', { name: 'Apply profile to project' }).click();
  const confirmBad = page.getByRole('dialog', { name: 'Replace Current and apply this profile?' });
  await confirmBad.getByRole('button', { name: 'Replace Current and apply' }).click();
  await expect(confirmBad).toBeHidden();
  await expect(page.getByRole('alert').first()).toContainText(/config key conflict/i);
  const p2AfterBad = await apiJson<{ current: { refs: unknown[] }; token: string }>(request, 'GET', `/api/projects/${P2}`);
  expect(p2AfterBad.body.token).toBe(p2Before.body.token);
  expect(p2AfterBad.body.current.refs).toEqual(p2Before.body.current.refs);
  expect((await apiJson<{ total: number }>(request, 'GET', `/api/projects/${P2}/snapshots`)).body.total).toBe(p2SnapsBefore);
});
