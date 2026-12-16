import { expect, test } from '@playwright/test';
import { P1, P2, createProfileViaApi, csrfToken, expectNoSeriousAccessibilityViolations, uniqueName } from './helpers';

test('shell loads projects, global status, and has no critical accessibility violations', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(new RegExp(`/projects/${P1}/current$`));
  await expect(page.getByRole('heading', { name: 'alpha' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toContainText('Library');
  await expect(page.getByLabel('Application status')).toContainText('Vault:');
  await expect(page.getByLabel('Application status')).toContainText('Available');
  await expect(page.getByLabel('Project switcher')).toHaveValue(P1);
  await expectNoSeriousAccessibilityViolations(page);
});

test('primary navigation works by keyboard and deep links survive refresh', async ({ page, request }) => {
  await page.goto('/');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeFocused();
  const libraryLink = page.getByRole('link', { name: 'Library', exact: true });
  await libraryLink.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/library$/);
  await expect(page.getByRole('heading', { name: 'Reusable configuration items' })).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(/\/library$/);
  await expect(page.getByRole('heading', { name: 'Reusable configuration items' })).toBeVisible();
  await page.getByRole('link', { name: 'Secrets', exact: true }).click();
  await expect(page).toHaveURL(/\/secrets$/);
  await expect(page.getByRole('heading', { name: 'Write-only credentials' })).toBeVisible();
  await page.getByRole('link', { name: 'Access & Help' }).click();
  await expect(page).toHaveURL(/\/access$/);
  await expect(page.getByRole('heading', { name: 'Host-owned authorization' })).toBeVisible();
  void request;
});

test('project and profile tabs are URL-reflected and project switcher navigates', async ({ page, request }) => {
  const token = await csrfToken(request);
  const profileName = uniqueName('Shell Profile');
  const profileId = await createProfileViaApi(request, profileName, token);
  await page.goto(`/projects/${P1}/profile/${profileId}`);
  await expect(page.getByRole('heading', { name: 'alpha' })).toBeVisible();
  await expect(page.getByRole('button', { name: profileName })).toHaveAttribute('aria-current', 'page');
  await page.reload();
  await expect(page.getByRole('button', { name: profileName })).toHaveAttribute('aria-current', 'page');
  await page.getByLabel('Project switcher').selectOption(P2);
  await expect(page).toHaveURL(new RegExp(`/projects/${P2}/current$`));
  await expect(page.getByRole('heading', { name: 'beta' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Current', exact: true })).toHaveAttribute('aria-current', 'page');
});

test('connection dialog traps focus, closes with Escape, and passes accessibility check', async ({ page }) => {
  await page.goto('/');
  const statusButton = page.getByRole('button', { name: 'Connection and status details' });
  await statusButton.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Connection and status' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Files are written only');
  expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await expectNoSeriousAccessibilityViolations(page);
  // Tab stays within the dialog
  for (let i = 0; i < 5; i += 1) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(statusButton).toBeFocused();
});

test('network error shows a truthful, safe error state with retry', async ({ page }) => {
  await page.route('**/api/bootstrap', (route) => route.abort());
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('Unable to load Changent');
  await expect(page.getByRole('alert')).toContainText('Cannot reach the Changent server');
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
});
