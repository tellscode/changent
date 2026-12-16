import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const GITHUB = 'https://github.com/tellscode/changent';
const DOWNLOAD = 'https://github.com/tellscode/changent/releases/latest';
const LICENSE = 'https://github.com/tellscode/changent/blob/main/LICENSE';

async function noSeriousA11y(page: import('@playwright/test').Page) {
  const results = await new AxeBuilder({ page }).analyze();
  const serious = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(serious, JSON.stringify(serious, null, 2)).toEqual([]);
}

test('landing page has hero CTAs, required sections, exact URLs, and visible real screenshot without scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('OpenCode configuration');
  const download = page.getByRole('link', { name: 'Download', exact: true }).first();
  const github = page.getByRole('link', { name: 'View on GitHub' }).first();
  await expect(download).toBeVisible();
  await expect(github).toBeVisible();
  await expect(download).toHaveAttribute('href', DOWNLOAD);
  await expect(github).toHaveAttribute('href', GITHUB);
  expect(await download.evaluate((el) => el.getBoundingClientRect().bottom <= window.innerHeight)).toBe(true);
  const heroImg = page.locator('.hero-visual img');
  await expect(heroImg).toBeVisible();
  expect(await heroImg.getAttribute('src')).toBe('/screenshots/current-workspace.png');
  expect((await heroImg.getAttribute('alt'))?.length ?? 0).toBeGreaterThan(30);
  await expect(page.locator('main')).toContainText('Project-scoped, not global');
  await expect(page.locator('main')).toContainText('How it works');
  await expect(page.locator('main')).toContainText('Security & local-first');
  await expect(page.locator('main')).toContainText('MIT');
  await expect(page.locator('main')).toContainText('restart or reload OpenCode');
  await expect(page.locator('main')).toContainText('Not a hosted service');
  await expect(page.getByRole('link', { name: 'Star & inspect on GitHub' })).toHaveAttribute('href', GITHUB);
  await expect(page.getByRole('link', { name: 'Read the MIT license' }).first()).toHaveAttribute('href', LICENSE);
  const footer = page.getByRole('contentinfo');
  for (const name of ['Docs', 'Examples', 'GitHub', 'Download', 'MIT License']) {
    await expect(footer.getByRole('link', { name, exact: true })).toBeVisible();
  }
  await noSeriousA11y(page);
});

test('mobile landing keeps download and GitHub actions near the top with no horizontal overflow and accessible navigation', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const download = page.getByRole('link', { name: 'Download', exact: true }).first();
  const github = page.getByRole('link', { name: 'View on GitHub' }).first();
  await expect(download).toBeVisible();
  await expect(github).toBeVisible();
  expect(await github.evaluate((el) => el.getBoundingClientRect().top < window.innerHeight)).toBe(true);
  let overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  expect(overflow).toBe(true);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Changent home' })).toBeFocused();
  await page.goto('/docs/getting-started');
  overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  expect(overflow).toBe(true);
  await noSeriousA11y(page);
});

test('theme toggle and reduced-motion preferences work with local assets only', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  await page.goto('/');
  await page.getByRole('button', { name: /Switch to dark theme/ }).click();
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  await page.reload();
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior)).toBe('auto');
  const externalRequests: string[] = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) && url.protocol.startsWith('http')) externalRequests.push(req.url());
  });
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  expect(externalRequests).toEqual([]);
});

test('all documentation pages, sidebar, previous/next navigation, internal links, examples copy buttons, 404, and metadata work', async ({ page }) => {
  await page.goto('/docs');
  await expect(page.getByRole('heading', { name: 'Changent documentation' })).toBeVisible();
  const sidebarLinks = page.getByRole('complementary', { name: 'Documentation navigation' }).getByRole('link');
  const count = await sidebarLinks.count();
  expect(count).toBeGreaterThanOrEqual(11);
  const seen = new Set<string>();
  for (let i = 0; i < count; i += 1) {
    const href = await sidebarLinks.nth(i).getAttribute('href');
    if (href && href.startsWith('/docs/')) seen.add(href);
  }
  const docPaths = Array.from(seen);
  expect(docPaths.length).toBeGreaterThanOrEqual(10);
  for (const path of docPaths) {
    const res = await page.goto(path);
    expect(res?.status()).toBe(200);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Documentation previous and next' })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    expect(overflow, path).toBe(true);
  }
  // Previous/next link works
  await page.goto('/docs/getting-started');
  await page.getByRole('link', { name: /Next:/ }).click();
  await expect(page).toHaveURL(/\/docs\/install-and-first-run$/);
  await noSeriousA11y(page);
  // Examples with copy feedback and code blocks readable
  await page.goto('/examples');
  await expect(page.getByRole('heading', { name: 'Copyable, accurate examples' })).toBeVisible();
  await expect(page.locator('.example-card').first()).toContainText('provider');
  await expect(page.locator('.example-card').nth(1)).toContainText('instructions');
  await expect(page.locator('.example-card')).toHaveCount(6);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const copy = page.getByRole('button', { name: 'Copy code' }).first();
  await copy.click();
  await expect(page.getByRole('button', { name: 'Copied' }).first()).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('{{secret:provider_api_key}}');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  expect(overflow).toBe(true);
  await noSeriousA11y(page);
  // Internal links resolve
  const links = await page.locator('a[href^="/"]').evaluateAll((els) => els.map((el) => el.getAttribute('href') ?? ''));
  for (const href of [...new Set(links)]) {
    const res = await page.request.get(new URL(href, 'http://127.0.0.1:3020').toString());
    expect(res.status(), href).toBeLessThan(400);
  }
  // 404 and discovery assets
  const notFound = await page.goto('/does-not-exist');
  expect(notFound?.status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'This page is not part of Changent' })).toBeVisible();
  const robots = await page.request.get('/robots.txt');
  expect(robots.status()).toBe(200);
  expect(await robots.text()).toContain('Sitemap: http://localhost:3001/sitemap.xml');
  const sitemap = await page.request.get('/sitemap.xml');
  const sitemapText = await sitemap.text();
  expect(sitemapText).toContain('/docs/getting-started');
  expect(sitemapText).toContain('/examples');
  const og = await page.request.get('/og.png');
  expect(og.status()).toBe(200);
  expect(og.headers()['content-type']).toContain('image/png');
  const favicon = await page.request.get('/favicon.svg');
  expect(favicon.status()).toBe(200);
  // Canonical/meta/OG tags and headers
  const home = await page.request.get('/');
  expect(home.headers()['content-security-policy']).toContain("default-src 'self'");
  expect(home.headers()['x-content-type-options']).toBe('nosniff');
  await page.goto('/');
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', 'http://localhost:3001');
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute('content', /\/og\.png$/);
  await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute('content', 'summary_large_image');
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute('href', '/favicon.svg');
});
