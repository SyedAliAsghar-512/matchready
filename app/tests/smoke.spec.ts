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

test('Find my server: Android with no cable records with PCAPdroid', async ({ page }) => {
  const errors = trackErrors(page);
  await seedOnboarded(page, { city: 'Karachi', device: 'android' });
  // A Mac on Wi-Fi with no Ethernet: PCAPdroid is the recommended setup.
  await page.goto('/?link=wifi&os=macos#/servers?tab=find');
  const option = page.getByRole('radio', { name: /Android, no cable \(PCAPdroid\)/ });
  await expect(option).toHaveAttribute('aria-checked', 'true');
  await expect(option).toContainText('Recommended');
  const matrix = page.getByRole('table', { name: 'Which setup works with which device' });
  await expect(matrix).toContainText('Yes, no cable');
  await expect(matrix).toContainText('Mac only');
  await page.getByRole('button', { name: 'Continue' }).click();

  // Steps on the phone
  await expect(page.getByText('No admin password needed')).toBeVisible();
  await expect(page.locator('li', { hasText: 'from Google Play' })).toBeVisible();
  await expect(page.locator('li', { hasText: 'Target app' })).toContainText('PUBG MOBILE');
  await expect(page.getByText(/It doesn't change your game traffic/)).toBeVisible();
  await page.getByRole('button', { name: 'I have the file' }).click();

  // Send from the phone: QR → phone joins → file arrives → analysed → phone://capture
  await expect(page.getByRole('img', { name: /QR code for http/ })).toBeVisible();
  await expect(page.getByText(/connected\. On the phone/)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/Got the file/)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('Your match server')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/Recorded on the phone \(PCAPdroid\)/)).toBeVisible();
  await expect(page.getByText('203.0.113.31', { exact: true })).toBeVisible();
  await expect(page.getByText(/Data center: Tencent Cloud · Dubai, AE/)).toBeVisible();
  await expect(page.getByText('measured on the phone')).toBeVisible();

  // Then a server-list recording chosen on this computer
  await page.getByRole('button', { name: 'Send another file' }).click();
  await page.getByRole('radio', { name: /The server list, opened twice/ }).click();
  const fileInput = page.getByTestId('capture-file');
  await fileInput.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('this is not a capture') });
  await expect(page.getByText(/isn't a traffic recording/)).toBeVisible();
  const pcap = Buffer.alloc(24);
  pcap.writeUInt32LE(0xa1b2c3d4, 0); // classic pcap magic
  await fileInput.setInputFiles({ name: 'PCAPdroid_21_Dec_19_30_12.pcap', mimeType: 'application/vnd.tcpdump.pcap', buffer: pcap });
  const regions = page.getByRole('table').filter({ hasText: 'Ping from this PC' });
  await expect(regions).toContainText('Middle East');
  await expect(regions).toContainText('Dubai');
  await expect(regions).toContainText('Not confirmed');
  // the player types what the game's list shows; the unconfirmed server gets its region
  await expect(page.getByText("What does the game's server list show?")).toBeVisible();
  await expect(page.getByText(/Recorded on the phone \(PCAPdroid\)/)).toBeVisible();
  expect(errors).toEqual([]);
});
