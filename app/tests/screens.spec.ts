// `npm run screens` — saves 1280×800 screenshots of every main page (mock mode) to tests/screens/.
import { test, type Page } from '@playwright/test';
import { seedOnboarded, useMockBackend } from './helpers';

test.beforeEach(async ({ page }) => {
  await useMockBackend(page);
});

const DIR = 'tests/screens';
const shot = (page: Page, name: string) => page.screenshot({ path: `${DIR}/${name}.png` });
const go = async (page: Page, hash: string, wait = 900) => {
  await page.goto(`/#${hash}`);
  await page.waitForTimeout(wait);
};
const scrollContent = (page: Page, y: number) => page.evaluate((v) => document.querySelector('.content')?.scrollTo({ top: v }), y);

test('onboarding screens', async ({ page }) => {
  await page.goto('/');
  await page.waitForTimeout(600);
  await shot(page, '01-onboarding-welcome');
  await page.getByRole('button', { name: 'Get started' }).click();
  await page.waitForTimeout(900);
  await shot(page, '02-onboarding-ethernet');
  await page.getByRole('heading', { name: 'Your internet provider' }).waitFor({ timeout: 15000 });
  await page.getByRole('button', { name: 'Yes, that is right' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.waitForTimeout(400);
  await shot(page, '03-onboarding-game');
});

test('home, check and results', async ({ page }) => {
  await seedOnboarded(page);
  await go(page, '/', 1200);
  await shot(page, '04-home');
  await page.getByRole('button', { name: 'Start check' }).click();
  await page.waitForTimeout(6500);
  await shot(page, '05-home-running');
  await page.getByRole('heading', { name: 'Check results' }).waitFor({ timeout: 40000 });
  await page.waitForTimeout(1800);
  await shot(page, '06-home-results');
  await scrollContent(page, 640);
  await page.waitForTimeout(500);
  await shot(page, '07-home-results-lower');
  await scrollContent(page, 0);
  await page.getByRole('button', { name: 'Show technical details' }).click();
  await page.getByRole('tab', { name: 'Route' }).click();
  await page.waitForTimeout(500);
  await shot(page, '08-home-technical-details');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Share card' }).click();
  await page.waitForTimeout(500);
  await shot(page, '09-home-share-card');
});

test('live monitor and widget', async ({ page }) => {
  await seedOnboarded(page);
  await go(page, '/monitor', 1200);
  await page.getByRole('button', { name: 'Start monitoring' }).click();
  await page.waitForTimeout(12000);
  await shot(page, '10-live-monitor');
  await page.getByRole('button', { name: 'Stop' }).click();
  await page.waitForTimeout(1200);
  await scrollContent(page, 0);
  await shot(page, '11-live-monitor-after-match');
  const w = await page.context().newPage();
  await w.setViewportSize({ width: 1280, height: 800 });
  await w.goto('/#/widget');
  await w.waitForTimeout(6500);
  await w.screenshot({ path: `${DIR}/12-widget.png`, clip: { x: 0, y: 0, width: 260, height: 96 } });
});

test('servers', async ({ page }) => {
  await seedOnboarded(page);
  await go(page, '/servers', 4000);
  await shot(page, '13-servers-regions');
  await go(page, '/servers?tab=community', 1200);
  await shot(page, '14-servers-community');
  await go(page, '/servers?tab=find', 800);
  await shot(page, '15-servers-find-my-server');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.waitForTimeout(400);
  await shot(page, '16-servers-find-prepare');
  await go(page, '/servers?tab=read', 800);
  await shot(page, '17-servers-read-game-ping');
  await page.getByRole('tab', { name: 'Type it in' }).click();
  await page.waitForTimeout(800);
  await shot(page, '18-servers-read-manual');
  await go(page, '/servers/203.0.113.24', 1000);
  await page.getByRole('button', { name: 'Trace route' }).click();
  await page.waitForTimeout(3200);
  await shot(page, '19-server-detail');
});

test('phone and wifi', async ({ page }) => {
  await seedOnboarded(page);
  await go(page, '/phone', 800);
  await page.getByRole('button', { name: 'Start phone test' }).click();
  await page.waitForTimeout(9000);
  await shot(page, '20-phone-test-running');
  await page.waitForTimeout(8000);
  await scrollContent(page, 380);
  await page.waitForTimeout(400);
  await shot(page, '21-phone-test-result');
  await go(page, '/phone?tab=wifi', 1200);
  await shot(page, '22-wifi-analyzer');
  await go(page, '/phone?tab=devices', 2000);
  await shot(page, '23-devices');
  await go(page, '/phone?tab=brands', 800);
  await shot(page, '24-phone-setup-guides');
  await go(page, '/phone?tab=router', 1000);
  await shot(page, '25-router-guide');
});

test('network, streaming, fix center', async ({ page }) => {
  await seedOnboarded(page);
  await go(page, '/network', 3500);
  await shot(page, '26-network');
  await scrollContent(page, 600);
  await page.waitForTimeout(300);
  await shot(page, '27-network-cards');
  await go(page, '/streaming', 600);
  await page.getByRole('button', { name: 'Start upload test' }).click();
  await page.waitForTimeout(8800);
  await page.getByRole('button', { name: 'Run game + stream test' }).click();
  await page.waitForTimeout(1200);
  await shot(page, '28-streaming');
  await go(page, '/fix', 900);
  await shot(page, '29-fix-center');
  await go(page, '/fix?fix=bufferbloat-fix', 900);
  await shot(page, '30-fix-detail');
  await go(page, '/fix?tab=restart', 600);
  await page.getByRole('button', { name: /Turn the ONT|Switch|off/i }).first().click().catch(() => undefined);
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: 'Start timer' }).click().catch(() => undefined);
  await page.waitForTimeout(2200);
  await shot(page, '31-fix-restart-guide');
  await go(page, '/fix?tab=myths', 800);
  await shot(page, '32-fix-myths');
  await go(page, '/fix?tab=line', 500);
  await page.getByLabel('Rx optical power (dBm)').fill('-26.4');
  await page.waitForTimeout(200);
  await shot(page, '33-fix-line-checks');
});

test('squad', async ({ page }) => {
  await seedOnboarded(page);
  await go(page, '/squad', 600);
  await shot(page, '34-squad');
  await page.getByRole('button', { name: 'Create room' }).click();
  await page.waitForTimeout(9500);
  await shot(page, '35-squad-lobby');
  await page.getByRole('button', { name: 'Start together' }).click();
  await page.waitForTimeout(13000);
  await shot(page, '36-squad-results');
  await go(page, '/squad?tab=organizer', 500);
  await page.getByLabel('Event name').fill('Lahore Weekly Scrims #14');
  await page.getByRole('button', { name: 'Create event' }).click();
  await page.waitForTimeout(1200);
  await shot(page, '37-squad-organizer');
});

test('reports, history, learn, settings', async ({ page }) => {
  await seedOnboarded(page);
  await go(page, '/reports', 1500);
  await shot(page, '38-reports-isp-report');
  await scrollContent(page, 700);
  await page.waitForTimeout(300);
  await shot(page, '39-reports-isp-report-lower');
  await go(page, '/reports?tab=tickets', 600);
  await shot(page, '40-reports-complaints');
  await go(page, '/reports?tab=evidence', 600);
  await shot(page, '41-reports-evidence');
  await go(page, '/history', 1500);
  await shot(page, '42-history');
  await scrollContent(page, 620);
  await page.waitForTimeout(300);
  await shot(page, '43-history-heatmap');
  await go(page, '/learn', 800);
  await shot(page, '44-learn');
  await go(page, '/settings', 600);
  await shot(page, '45-settings');
  await page.getByRole('button', { name: 'Check for updates' }).click();
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: 'Updates', exact: true }).click();
  await page.waitForTimeout(800);
  await shot(page, '46-settings-updates');
  await page.getByRole('button', { name: 'About', exact: true }).click();
  await page.waitForTimeout(800);
  await shot(page, '47-settings-about');
});

test('sub-20 ms game ping (Karachi user)', async ({ page }) => {
  await seedOnboarded(page, { city: 'Karachi' });
  await go(page, '/servers', 4000);
  await shot(page, '48-servers-regions-near-server');
  await go(page, '/servers?tab=read', 800);
  await page.getByRole('tab', { name: 'Read from screen' }).click();
  await page.getByRole('button', { name: 'Read now' }).click();
  await page.waitForTimeout(1800);
  await shot(page, '49-read-game-ping-near-server');
});

test('find my server: Android with no cable (PCAPdroid)', async ({ page }) => {
  await seedOnboarded(page, { city: 'Karachi', device: 'android' });
  await page.goto('/?link=wifi&os=macos#/servers?tab=find');
  await page.waitForTimeout(900);
  await scrollContent(page, 230);
  await page.waitForTimeout(300);
  await shot(page, '52-servers-find-android-choose');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.waitForTimeout(500);
  await scrollContent(page, 230);
  await page.waitForTimeout(300);
  await shot(page, '50-servers-find-android');
  await page.getByRole('button', { name: 'I have the file' }).click();
  await page.getByText(/connected\. On the phone/).waitFor({ timeout: 10000 });
  await scrollContent(page, 230);
  await page.waitForTimeout(300);
  await shot(page, '53-servers-find-android-send');
  await page.getByText('Your match server').waitFor({ timeout: 10000 });
  await page.waitForTimeout(400);
  await scrollContent(page, 230);
  await page.waitForTimeout(300);
  await shot(page, '51-servers-find-android-result');
  // A server-list recording chosen on this computer instead of the QR upload
  await page.getByRole('button', { name: 'Send another file' }).click();
  await page.getByRole('radio', { name: /The server list, opened twice/ }).click();
  const pcap = Buffer.alloc(24);
  pcap.writeUInt32LE(0xa1b2c3d4, 0);
  await page.getByTestId('capture-file').setInputFiles({ name: 'PCAPdroid_21_Dec_19_30_12.pcap', mimeType: 'application/vnd.tcpdump.pcap', buffer: pcap });
  await page.getByRole('table').filter({ hasText: 'Test server' }).waitFor({ timeout: 10000 });
  await page.waitForTimeout(300);
  await scrollContent(page, 230);
  await page.waitForTimeout(300);
  await shot(page, '54-servers-find-android-server-list');
});
