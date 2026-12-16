import { expect, test } from '@playwright/test';

test('application shell loads and reports server connection', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /OpenCode/i })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Server connected');
});
