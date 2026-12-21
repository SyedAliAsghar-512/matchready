import { expect, test, type Browser } from '@playwright/test';
import { mockReleases, RELEASE, watchErrors } from './mocks';

const UA = {
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
};

const url = (name: string) => RELEASE.assets.find((a) => a.name === name)!.browser_download_url;

async function open(browser: Browser, ua: string, baseURL: string | undefined, opts: { fail?: boolean } = {}) {
  const ctx = await browser.newContext({ userAgent: ua, baseURL, viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  await mockReleases(page, opts);
  await page.goto('/matchready/');
  return { ctx, page, errors };
}

test.describe('download buttons', () => {
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== 'desktop', 'OS detection does not depend on the viewport; run once');
  });

  test('macOS visitors get the universal .dmg', async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await open(browser, UA.mac, baseURL);
    const box = page.locator('[data-download="full"]');
    const primary = box.locator('[data-dl-primary]');
    await expect(primary).toHaveAttribute('href', url('MatchReady_1.2.0_universal.dmg'));
    await expect(primary).toContainText('Download for macOS');
    await expect(primary).toContainText('Universal .dmg · 20.8 MB');
    await expect(box.locator('[data-dl-other=".exe"]')).toHaveAttribute('href', url('MatchReady_1.2.0_x64-setup.exe'));
    await expect(box.locator('[data-dl-other=".msi"]')).toHaveAttribute('href', url('MatchReady_1.2.0_x64_en-US.msi'));
    await expect(box.locator('[data-dl-meta]')).toContainText('Version 1.2.0');
    await expect(box.locator('[data-dl-meta]')).toContainText('18 Dec 2026');
    await expect(page.locator('[data-download="intro"] [data-dl-meta]')).toContainText('Free. No account.');
    // The intro button picks the same file.
    await expect(page.locator('[data-download="intro"] [data-dl-primary]')).toHaveAttribute('href', url('MatchReady_1.2.0_universal.dmg'));
    expect(errors).toEqual([]);
    await ctx.close();
  });

  test('Windows visitors get the .exe installer, with .msi offered', async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await open(browser, UA.windows, baseURL);
    const box = page.locator('[data-download="full"]');
    const primary = box.locator('[data-dl-primary]');
    await expect(primary).toHaveAttribute('href', url('MatchReady_1.2.0_x64-setup.exe'));
    await expect(primary).toContainText('Download for Windows');
    await expect(box.locator('[data-dl-other=".msi"]')).toHaveAttribute('href', url('MatchReady_1.2.0_x64_en-US.msi'));
    await expect(box.locator('[data-dl-other=".dmg"]')).toHaveAttribute('href', url('MatchReady_1.2.0_universal.dmg'));
    // Signature files and updater bundles are never offered.
    await expect(page.locator('a[href$=".sig"], a[href$=".tar.gz"], a[href$="latest.json"]')).toHaveCount(0);
    expect(errors).toEqual([]);
    await ctx.close();
  });

  test('phone visitors see every file and a note about Squad Check', async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await open(browser, UA.android, baseURL);
    const box = page.locator('[data-download="full"]');
    await expect(box.locator('[data-dl-primary]')).toBeHidden();
    await expect(box.locator('[data-dl-other]')).toHaveCount(3);
    await expect(box.locator('[data-dl-note]').first()).toContainText("You're on a phone");
    await expect(box.locator('[data-dl-note] a').first()).toHaveAttribute('href', '/matchready/squad/');
    expect(errors).toEqual([]);
    await ctx.close();
  });

  test('still downloads directly when the GitHub API is unavailable', async ({ browser, baseURL }) => {
    const { ctx, page } = await open(browser, UA.windows, baseURL, { fail: true });
    const primary = page.locator('[data-download="full"] [data-dl-primary]');
    await expect(page.locator('[data-download="full"] [data-dl-meta]')).toContainText('All versions on GitHub');
    await expect(primary).toHaveAttribute('href', 'https://github.com/SyedAliAsghar-512/matchready/releases/latest/download/MatchReady-Windows-Setup.exe');
    await expect(primary).toContainText('Download for Windows');
    await expect(page.locator('[data-download="full"] [data-dl-other]').first()).toHaveAttribute('href', /MatchReady-(Windows\.msi|macOS\.dmg)$/);
    await ctx.close();
  });
});
