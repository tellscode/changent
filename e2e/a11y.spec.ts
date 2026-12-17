import { expect, test } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { renameSync, existsSync } from 'node:fs';
import { P1, P2, expectNoSeriousAccessibilityViolations, targetRoot } from './helpers';

let emptyServer: ChildProcess | null = null;

async function startEmptyServer(): Promise<void> {
  emptyServer = spawn(process.execPath, ['scripts/e2e-empty-server.mjs'], {
    env: { ...process.env, E2E_PORT: '3199' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch('http://127.0.0.1:3199/api/health');
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('empty server did not start');
}

test.afterAll(async () => {
  if (emptyServer) {
    emptyServer.kill('SIGTERM');
    emptyServer = null;
  }
});

test('first-run onboarding shows exact host commands, empty states, and read-only Access & Help', async ({ page }) => {
  await startEmptyServer();
  await page.goto('http://127.0.0.1:3199/projects');
  await expect(page.getByRole('heading', { name: 'Authorize your first project' })).toBeVisible();
  await expect(page.locator('.code-block').first()).toContainText('make add-project NAME=my-project PROJECT_PATH=/absolute/path/to/project');
  await expect(page.locator('.code-block').first()).toContainText('make restart');
  await expect(page.locator('button', { hasText: /add project|remove project/i })).toHaveCount(0);
  await expect(page.getByLabel('Project switcher')).toHaveCount(0);
  await expectNoSeriousAccessibilityViolations(page);

  await page.getByRole('link', { name: 'Library', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Reusable configuration items' })).toBeVisible();
  await expect(page.getByText('No library items yet')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create first item' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Upload skill' })).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page);

  await page.getByRole('link', { name: 'Secrets', exact: true }).click();
  await expect(page.getByText('No credentials stored')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add first credential' })).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page);

  await page.getByRole('link', { name: 'Access & Help' }).click();
  await expect(page.getByRole('heading', { name: 'Host-owned authorization' })).toBeVisible();
  const text = await page.locator('main').innerText();
  for (const expected of [
    '/data',
    '/app/config/access.json',
    '/run/secrets/app_master_key',
    'make add-project NAME=my-project PROJECT_PATH=/absolute/path/to/project',
    'make restart',
    'make authorized',
    'make remove-project',
    'make restart',
    'Full replacement',
    'Headless',
    'current credential values',
    'OpenCode reload',
    'master key',
    'unrecoverable',
    'no built-in',
  ]) {
    expect(text.toLowerCase()).toContain(expected.toLowerCase());
  }
  await expect(page.locator('button', { hasText: /authorize|add project|remove project/i })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Open project workspace' })).toHaveCount(0);
  await expectNoSeriousAccessibilityViolations(page);
});

test('unavailable targets are explained without hiding other projects', async ({ page }) => {
  const p2Target = targetRoot(P2);
  const moved = `${p2Target}-temporarily-away`;
  expect(existsSync(p2Target)).toBe(true);
  renameSync(p2Target, moved);
  try {
    await page.goto('/projects');
    await expect(page.getByRole('heading', { name: 'Project workspaces' })).toBeVisible();
    await expect(page.locator('article.project-card', { hasText: 'alpha' })).toContainText('Available');
    const beta = page.locator('article.project-card', { hasText: 'beta' });
    await expect(beta).toContainText('Unavailable');
    await expect(beta).toContainText('target mount is missing');
    await page.goto(`/projects/${P2}/current`);
    await expect(page.getByText('Target unavailable').first()).toBeVisible();
    await expect(page.getByText(/target mount is missing|host mount is missing/i).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeDisabled();
    await expect(page.locator('.apply-reason')).toContainText('unavailable');
  } finally {
    if (existsSync(moved)) renameSync(moved, p2Target);
  }
  await page.goto(`/projects/${P2}/current`);
  await expect(page.locator('.notice-bad').filter({ hasText: 'Target unavailable' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'beta' })).toBeVisible();
});

test('primary pages, dialogs, keyboard flows, and responsive viewports have no overflow or critical accessibility issues', async ({ page }) => {
  const routes = ['/library', '/secrets', '/access', `/projects/${P1}/current`, `/projects/${P1}/history`];
  for (const viewport of [
    { name: 'desktop', width: 1280, height: 800 },
    { name: 'tablet', width: 768, height: 1024 },
    { name: 'mobile', width: 390, height: 844 },
  ]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    for (const route of routes) {
      await page.goto(route);
      await page.waitForLoadState('networkidle');
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(overflow.scrollWidth, `${route} at ${viewport.name}`).toBeLessThanOrEqual(overflow.innerWidth + 1);
    }
  }
  // Mobile dialogs fit viewport and close with Escape, returning focus
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/library');
  const createButton = page.getByRole('button', { name: 'Create item' }).first();
  await createButton.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Create library item' });
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box && box.width).toBeLessThanOrEqual(390);
  const dialogOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  expect(dialogOverflow).toBe(true);
  await expectNoSeriousAccessibilityViolations(page);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(createButton).toBeFocused();

  // Desktop accessibility and dialogs across primary pages
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const route of routes) {
    await page.goto(route);
    await page.waitForLoadState('networkidle');
    await expectNoSeriousAccessibilityViolations(page);
  }
  // Library dialogs
  await page.goto('/library');
  await page.getByRole('button', { name: 'Create item' }).first().click();
  await expect(page.getByRole('dialog', { name: 'Create library item' })).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Upload skill' }).click();
  await expect(page.getByRole('dialog', { name: 'Upload skill bundle' })).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Import from GitHub' }).click();
  await expect(page.getByRole('dialog', { name: 'Import from public GitHub' })).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page);
  await page.keyboard.press('Escape');
  // Secrets dialog
  await page.goto('/secrets');
  await page.getByRole('button', { name: 'Add credential' }).click();
  await expect(page.getByRole('dialog', { name: 'Add credential' })).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page);
  await page.keyboard.press('Escape');
  // Project new profile dialog and history empty/action
  await page.goto(`/projects/${P1}/current`);
  await page.getByRole('button', { name: /New profile/ }).click();
  await expect(page.getByRole('dialog', { name: 'New profile' })).toBeVisible();
  await expectNoSeriousAccessibilityViolations(page);
  await page.keyboard.press('Escape');
  await page.goto(`/projects/${P1}/history`);
  await expect(page.getByRole('heading', { name: 'Project history' })).toBeVisible();
  const historyText = await page.locator('main').innerText();
  if (historyText.includes('No project history yet')) {
    await expect(page.getByRole('link', { name: 'Go to Current and apply' })).toBeVisible();
  }
});
