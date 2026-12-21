import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { mockApi, mockReleases, previewPath, watchErrors } from './mocks';

const PAGES: { name: string; path: string; h1: RegExp; ready?: string }[] = [
  { name: 'index', path: '/matchready/', h1: /Is it your Wi-Fi, your router, or your ISP\?/, ready: '[data-dl-meta] .num' },
  { name: 'features', path: '/matchready/features/', h1: /Everything MatchReady checks/ },
  { name: 'status', path: '/matchready/status/', h1: /Is something wrong right now\?/, ready: '[data-region="me"]' },
  { name: 'install', path: '/matchready/install/', h1: /Opening MatchReady the first time/ },
  { name: 'faq', path: '/matchready/faq/', h1: /Questions players ask/ },
  { name: 'changelog', path: '/matchready/changelog/', h1: /What changed/, ready: '.release' },
  { name: 'privacy', path: '/matchready/privacy/', h1: /What stays on your computer/ },
  { name: 'about', path: '/matchready/about/', h1: /Made by Syed Ali Asghar \(Fast Ali\)/ },
  { name: '404', path: '/matchready/404.html', h1: /This page doesn't exist/ },
  { name: 'squad', path: '/matchready/squad/?code=K7P29X', h1: /Join your squad's check/, ready: '[data-room-preview] .status' },
  { name: 'squad-nocode', path: '/matchready/squad/', h1: /Join your squad's check/ },
  { name: 'cert', path: '/matchready/cert/?id=abc123', h1: /Verify a connection certificate/, ready: '[data-cert-state="valid"]' },
];

for (const p of PAGES) {
  test(`${p.name} loads cleanly`, async ({ page }, info) => {
    const errors = watchErrors(page);
    await mockReleases(page);
    await mockApi(page);
    await page.goto(p.path);
    await expect(page.locator('h1')).toHaveText(p.h1);
    if (p.ready) await expect(page.locator(p.ready).first()).toBeVisible();

    // Shared chrome is present.
    await expect(page.locator('footer.site-footer')).toContainText('Not affiliated with KRAFTON, Level Infinite or Tencent');
    await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveCount(1);
    await expect(page.locator('meta[property="og:image"]')).toHaveCount(1);

    // Nothing pokes out sideways on a phone.
    const width = page.viewportSize()!.width;
    const overflow = (await page.evaluate(() => document.documentElement.scrollWidth)) - width;
    expect(overflow, 'horizontal overflow in px').toBeLessThanOrEqual(0);

    // No external scripts or fonts.
    const external = await page.evaluate(() =>
      [...document.querySelectorAll('script[src], link[rel="stylesheet"]')]
        .map((e) => (e as HTMLScriptElement).src || (e as HTMLLinkElement).href)
        .filter((u) => new URL(u).origin !== location.origin),
    );
    expect(external).toEqual([]);

    await page.waitForLoadState('networkidle');
    await page.screenshot({ path: previewPath(`${p.name}-${info.project.name}`), fullPage: true });
    expect(errors).toEqual([]);
  });
}

test('mobile menu opens and closes', async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', 'menu is only collapsed on small screens');
  await mockReleases(page);
  await page.goto('/matchready/features/');
  const btn = page.locator('.menu-btn');
  await expect(page.locator('#site-nav')).toBeHidden();
  await btn.click();
  await expect(page.locator('#site-nav')).toBeVisible();
  await expect(btn).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(page.locator('#site-nav')).toBeHidden();
});

test('status page shows incidents and regions, never IPs', async ({ page }) => {
  await mockApi(page);
  await page.goto('/matchready/status/');
  await expect(page.locator('.incident.is-active h3')).toHaveText('Submarine cable fault: slow international internet');
  await expect(page.locator('.incident.is-active')).toContainText('PTCL, StormFiber');
  await expect(page.locator('.incident.is-active')).toContainText('+45 ms');
  await expect(page.locator('.sources a')).toHaveCount(1); // javascript: link dropped
  await expect(page.locator('[data-region="me"]')).toContainText('Slower than usual');
  await expect(page.locator('[data-region="me"]')).toContainText('96');
  await expect(page.locator('[data-region="krjp"]')).toContainText('Not enough data');
  await expect(page.locator('[data-recent]')).toContainText('Evening slowdown to Asia');
  const text = await page.locator('main').innerText();
  expect(text).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/);
});

test('status page has a clear offline state', async ({ page }) => {
  await mockApi(page, { offline: true });
  await page.goto('/matchready/status/');
  await expect(page.locator('[data-conn]')).toContainText("Can't reach the status service");
  await expect(page.locator('[data-incidents]')).toContainText('will appear here');
});

test('changelog renders release notes safely', async ({ page }) => {
  await mockReleases(page);
  await page.goto('/matchready/changelog/');
  const first = page.locator('.release').first();
  await expect(first.locator('h2')).toHaveText('1.2.0');
  await expect(first).toContainText('Latest');
  await expect(first.locator('.release-notes h4').first()).toHaveText('Added');
  await expect(first.locator('.release-notes li')).toHaveCount(4);
  await expect(first.locator('.release-notes code').first()).toHaveText('KRJP');
  await expect(first.locator('.release-assets li')).toHaveCount(3);
  // Raw HTML stays text; javascript: links don't become links.
  expect(await page.evaluate(() => (window as unknown as { __pwned?: boolean }).__pwned)).toBeUndefined();
  await expect(first.locator('.release-notes script, .release-notes img')).toHaveCount(0);
  await expect(first.locator('.release-notes a[href^="javascript"]')).toHaveCount(0);
  await expect(first.locator('.release-notes')).toContainText('<script>');
  await expect(page.locator('.release')).toHaveCount(2);
});

test('changelog falls back to GitHub when the API fails', async ({ page }) => {
  await mockReleases(page, { fail: true });
  await page.goto('/matchready/changelog/');
  await expect(page.locator('[data-releases]')).toContainText("Couldn't load releases");
  await expect(page.locator('[data-releases] a')).toHaveAttribute('href', 'https://github.com/SyedAliAsghar-512/matchready/releases');
});

test('cert page verifies valid and unknown certificates', async ({ page }) => {
  await mockApi(page);
  await page.goto('/matchready/cert/?id=abc123');
  const valid = page.locator('[data-cert-state="valid"]');
  await expect(valid).toContainText('Valid certificate');
  await expect(valid).toContainText('84');
  await expect(valid).toContainText('PTCL');
  await expect(valid).toContainText('Middle East');
  expect(await valid.innerText()).not.toContain('198.51.100.20');

  await page.fill('#cert-id', 'https://syedaliasghar-512.github.io/matchready/cert/?id=nope99');
  await page.click('[data-cert-form] button[type="submit"]');
  await expect(page.locator('[data-cert-state="invalid"]')).toContainText('Not found');
  await expect(page).toHaveURL(/\?id=nope99$/);
});

test('faq lists questions and filters them', async ({ page }) => {
  await page.goto('/matchready/faq/');
  const items = page.locator('.faq-item');
  expect(await items.count()).toBeGreaterThan(5);
  await page.fill('#faq-filter', 'banned');
  await expect(page.locator('.faq-item:visible')).toHaveCount(1);
  await page.locator('.faq-item:visible summary').click();
  await expect(page.locator('.faq-item:visible .faq-a')).toBeVisible();
});

test('404 page turns short squad links into the join page', async ({ page }) => {
  await mockApi(page);
  // GitHub Pages answers unknown paths with 404.html; vite preview doesn't, so emulate it.
  const notFound = fs.readFileSync(fileURLToPath(new URL('../dist/404.html', import.meta.url)), 'utf8');
  await page.route(/\/matchready\/(squad|cert)\/[A-Za-z0-9_-]+$/, (r) => r.fulfill({ status: 404, contentType: 'text/html', body: notFound }));
  await page.goto('/matchready/squad/K7P29X');
  await expect(page).toHaveURL(/\/matchready\/squad\/\?code=K7P29X$/);
  await expect(page.locator('[data-room-title]')).toHaveText('Room K7P-29X');
});

test('404 page turns short certificate links into the verify page', async ({ page }) => {
  await mockApi(page);
  const notFound = fs.readFileSync(fileURLToPath(new URL('../dist/404.html', import.meta.url)), 'utf8');
  await page.route(/\/matchready\/(squad|cert)\/[A-Za-z0-9_-]+$/, (r) => r.fulfill({ status: 404, contentType: 'text/html', body: notFound }));
  await page.goto('/matchready/cert/abc123');
  await expect(page).toHaveURL(/\/matchready\/cert\/\?id=abc123$/);
  await expect(page.locator('[data-cert-state="valid"]')).toContainText('Valid certificate');
});
