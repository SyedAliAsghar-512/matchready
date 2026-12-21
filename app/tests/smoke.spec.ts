import { expect, test } from '@playwright/test';
import { NAV, seedOnboarded, trackErrors, useMockBackend } from './helpers';

test.beforeEach(async ({ page }) => {
  await useMockBackend(page);
});

test('onboarding completes and starts the first Full check', async ({ page }) => {
  const errors = trackErrors(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Check your connection before you drop in' })).toBeVisible();
  await page.getByRole('button', { name: 'Get started' }).click();
  await expect(page.getByRole('heading', { name: 'Plug in an Ethernet cable' })).toBeVisible();
  // The mock "plugs in" the cable after a few polls; the step must auto-continue.
  await expect(page.getByRole('heading', { name: 'Your internet provider' })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Yes, that is right' }).click();
  await expect(page.getByRole('heading', { name: 'Which city are you in?' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'How do you play?' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Share anonymous results?' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Permissions, explained' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Run your first Full check' })).toBeVisible();
  await page.getByRole('button', { name: 'Start Full check' }).click();
  await expect(page.getByRole('heading', { name: 'Full check running' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('a Full check runs to results', async ({ page }) => {
  const errors = trackErrors(page);
  await seedOnboarded(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Pre-match check' })).toBeVisible();
  await page.getByRole('group', { name: 'Check length' }).getByRole('button', { name: 'Full' }).click();
  await page.getByRole('button', { name: 'Start check' }).click();
  await expect(page.getByRole('heading', { name: 'Full check running' })).toBeVisible();
  await expect(page.getByText('Ping under load')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Check results' })).toBeVisible({ timeout: 40_000 });
  await expect(page.getByRole('img', { name: /Match readiness: \d+ out of 100/ })).toBeVisible();
  await expect(page.getByText('What to fix first')).toBeVisible();
  await expect(page.getByRole('img', { name: /Connection map/ })).toBeVisible();
  await page.getByRole('button', { name: 'Show technical details' }).click();
  await expect(page.getByRole('dialog')).toContainText('Technical details');
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

test('every sidebar page renders with no console errors', async ({ page }) => {
  const errors = trackErrors(page);
  await seedOnboarded(page);
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Main' });
  for (const n of NAV) {
    await nav.getByRole('link', { name: n.label, exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: n.heading })).toBeVisible();
    await page.waitForTimeout(700);
  }
  // Tabs inside pages
  await nav.getByRole('link', { name: 'Servers', exact: true }).click();
  for (const t of ['Community servers', 'Find my server', 'Read game ping', 'Regions']) {
    await page.getByRole('tab', { name: t }).click();
    await page.waitForTimeout(300);
  }
  await nav.getByRole('link', { name: 'Phone & Wi-Fi', exact: true }).click();
  for (const t of ['Wi-Fi analyzer', 'Devices on your network', 'Phone setup', 'Router guide', 'Phone test']) {
    await page.getByRole('tab', { name: t }).click();
    await page.waitForTimeout(400);
  }
  await nav.getByRole('link', { name: 'Fix Center', exact: true }).click();
  for (const t of ['Restart modem', 'Myths', 'Gear', 'Booster test', 'More Mbps?', 'Line checks', 'Fixes']) {
    await page.getByRole('tab', { name: t }).click();
    await page.waitForTimeout(250);
  }
  await nav.getByRole('link', { name: 'Reports', exact: true }).click();
  for (const t of ['Complaint tracker', 'Evidence mode', 'ISP report']) {
    await page.getByRole('tab', { name: t }).click();
    await page.waitForTimeout(250);
  }
  await nav.getByRole('link', { name: 'Squad', exact: true }).click();
  for (const t of ['Tournament certificate', 'Organizer', 'Squad check']) {
    await page.getByRole('tab', { name: t }).click();
    await page.waitForTimeout(250);
  }
  expect(errors).toEqual([]);
});

test('the ISP report preview renders', async ({ page }) => {
  const errors = trackErrors(page);
  await seedOnboarded(page);
  await page.goto('/#/reports');
  const paper = page.getByRole('article', { name: 'ISP report preview' });
  await expect(paper).toBeVisible();
  await expect(paper).toContainText('Internet quality report');
  await expect(paper).toContainText('PTA quality limits');
  await expect(paper).toContainText('Request:');
  await page.getByRole('button', { name: 'Copy WhatsApp text' }).click();
  await expect(page.getByText('WhatsApp text copied')).toBeVisible();
  expect(errors).toEqual([]);
});

test('Settings "Check for updates" shows a state', async ({ page }) => {
  const errors = trackErrors(page);
  await seedOnboarded(page, { autoUpdate: false });
  await page.goto('/#/settings');
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  await page.getByRole('button', { name: 'Check for updates' }).click();
  const status = page.getByTestId('update-status');
  await expect(status).toHaveText(/Checking for updates|up to date|Downloading|is ready/);
  await expect(status).toHaveText(/up to date|Downloading|is ready/, { timeout: 15_000 });
  expect(errors).toEqual([]);
});
