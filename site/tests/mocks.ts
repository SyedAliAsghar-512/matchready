// Route-interception mocks for the GitHub releases API and the MatchReady API.
// API routes match on the path only, so they work whatever VITE_API_BASE the build used.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page, Route } from '@playwright/test';

export const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };

export function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', headers: CORS, body: JSON.stringify(body) });
}

const asset = (name: string, size: number) => ({
  name,
  size,
  content_type: 'application/octet-stream',
  browser_download_url: `https://github.com/SyedAliAsghar-512/matchready/releases/download/v1.2.0/${name}`,
});

export const RELEASE = {
  tag_name: 'v1.2.0',
  name: 'MatchReady 1.2.0',
  html_url: 'https://github.com/SyedAliAsghar-512/matchready/releases/tag/v1.2.0',
  published_at: '2026-12-18T10:00:00Z',
  prerelease: false,
  draft: false,
  body: [
    '## Added',
    '- **Squad Check** for phone-only teammates',
    '- Region estimates for `KRJP`',
    '',
    '## Fixed',
    '1. Wi-Fi scan on Windows 10',
    '2. Report text for [WhatsApp](https://example.com/whatsapp)',
    '',
    '<script>window.__pwned = true</script> [bad](javascript:alert(1)) <img src=x onerror="window.__pwned=true">',
  ].join('\n'),
  assets: [
    asset('latest.json', 2_000),
    asset('MatchReady.app.tar.gz', 15_000_000),
    asset('MatchReady.app.tar.gz.sig', 400),
    asset('MatchReady_1.2.0_x64-setup.exe.sig', 400),
    asset('MatchReady_1.2.0_x64-setup.exe', 9_400_000),
    asset('MatchReady_1.2.0_x64_en-US.msi.sig', 400),
    asset('MatchReady_1.2.0_x64_en-US.msi', 10_100_000),
    asset('MatchReady_1.2.0_universal.dmg', 21_800_000),
  ],
};

export const OLDER_RELEASE = {
  ...RELEASE,
  tag_name: 'v1.1.0',
  name: 'v1.1.0',
  html_url: 'https://github.com/SyedAliAsghar-512/matchready/releases/tag/v1.1.0',
  published_at: '2026-12-02T10:00:00Z',
  body: 'First public build.',
  assets: [],
};

export async function mockReleases(page: Page, opts: { fail?: boolean } = {}) {
  await page.route('https://api.github.com/repos/SyedAliAsghar-512/matchready/releases/latest', (r) =>
    opts.fail ? r.fulfill({ status: 503, headers: CORS, body: 'unavailable' }) : json(r, RELEASE),
  );
  await page.route(/https:\/\/api\.github\.com\/repos\/SyedAliAsghar-512\/matchready\/releases(\?.*)?$/, (r) =>
    opts.fail ? r.fulfill({ status: 503, headers: CORS, body: 'unavailable' }) : json(r, [RELEASE, OLDER_RELEASE]),
  );
}

export const CONFIG = {
  version: 1,
  regions: [
    { id: 'me', name: 'Middle East', targets: [{ provider: 'Test', host: 'me.region.test', port: 443, city: 'Riyadh' }] },
    { id: 'asia', name: 'Asia', targets: [{ provider: 'Test', host: 'asia.region.test', port: 443, city: 'Singapore' }] },
    { id: 'eu', name: 'Europe', targets: [{ provider: 'Test', host: 'eu.region.test', port: 443, city: 'Frankfurt' }] },
  ],
  isps: [],
  incident: null,
};

export const INCIDENTS = {
  active: [
    {
      id: 'inc-1',
      kind: 'cable',
      status: 'active',
      title: 'Submarine cable fault: slow international internet',
      detail: 'Traffic to Europe and the Middle East is taking longer routes.',
      isps: ['ptcl', 'stormfiber'],
      regions: ['me', 'eu'],
      startedAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
      resolvedAt: null,
      sources: [
        { title: 'Cable fault reported', url: 'https://news.example/cable', publisher: 'Example News' },
        { title: 'bad link', url: 'javascript:alert(1)', publisher: 'Bad' },
      ],
      addedMsEstimate: 45,
    },
  ],
  recent: [
    {
      id: 'inc-0',
      kind: 'isp',
      status: 'resolved',
      title: 'Evening slowdown to Asia',
      detail: '',
      isps: ['nayatel'],
      regions: ['asia'],
      startedAt: '2026-12-19T15:00:00Z',
      resolvedAt: '2026-12-19T17:30:00Z',
      sources: [],
      addedMsEstimate: null,
    },
  ],
};

export const REGION_STATUS = {
  regions: [
    { regionId: 'asia', status: 'ok', medianMs: 118, sample: 64, ip: '203.0.113.7' },
    { regionId: 'me', status: 'degraded', medianMs: 96, sample: 212, ip: '203.0.113.8' },
    { regionId: 'eu', status: 'ok', medianMs: 142, sample: 40 },
    { regionId: 'krjp', status: 'unknown', medianMs: null, sample: 2 },
  ],
};

export const SQUAD_LOBBY = {
  code: 'K7P29X',
  expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
  leaderId: 'm1',
  phase: 'lobby',
  members: [
    { id: 'm1', nickname: 'Fast Ali', client: 'app', light: false, connected: true },
    { id: 'm3', nickname: 'Zayn', client: 'app', light: false, connected: true },
  ],
  bestRegion: null,
};

export const CERT_VALID = {
  valid: true,
  issuedAt: '2026-12-20T14:05:00Z',
  summary: {
    score: 84,
    verdict: 'ready',
    kind: 'full',
    nickname: 'Fast Ali',
    ispId: 'ptcl',
    city: 'Lahore',
    wired: true,
    bufferbloatGrade: 'A',
    ip: '198.51.100.20',
    regions: [
      { regionId: 'me', medianMs: 71, jitterMs: 3.2, lossPct: 0 },
      { regionId: 'asia', medianMs: 122, jitterMs: 4.1, lossPct: 0.3 },
    ],
  },
};

/** Mocks every MatchReady API endpoint the site calls. */
export async function mockApi(page: Page, opts: { offline?: boolean } = {}) {
  const off = (r: Route) => r.abort('internetdisconnected');
  await page.route(/\/v1\/incidents(\?|$)/, (r) => (opts.offline ? off(r) : json(r, INCIDENTS)));
  await page.route(/\/v1\/regions\/status(\?|$)/, (r) => (opts.offline ? off(r) : json(r, REGION_STATUS)));
  await page.route(/\/v1\/config(\?|$)/, (r) => (opts.offline ? off(r) : json(r, CONFIG)));
  await page.route(/\/v1\/ping(\?|$)/, (r) => (opts.offline ? off(r) : r.fulfill({ status: 204, headers: CORS })));
  await page.route(/\/v1\/speed\/down(\?|$)/, (r) =>
    opts.offline ? off(r) : r.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/octet-stream' }, body: Buffer.alloc(2 * 1024 * 1024) }),
  );
  await page.route(/\/v1\/squad\/[A-Za-z0-9]+$/, (r) => {
    if (opts.offline) return off(r);
    const code = new URL(r.request().url()).pathname.split('/').pop();
    return code === 'K7P29X' ? json(r, SQUAD_LOBBY) : json(r, { error: 'not found' }, 404);
  });
  await page.route(/\/v1\/cert\/[^/?]+$/, (r) => {
    if (opts.offline) return off(r);
    const id = new URL(r.request().url()).pathname.split('/').pop();
    return id === 'abc123' ? json(r, CERT_VALID) : json(r, { error: 'not found' }, 404);
  });
  // Region timing targets (fetch no-cors). Small delay so the timings look like real ones.
  await page.route(/^https:\/\/[a-z]+\.region\.test\//, async (r) => {
    if (opts.offline) return off(r);
    await new Promise((res) => setTimeout(res, 15));
    return r.fulfill({ status: 200, contentType: 'text/plain', body: 'ok' });
  });
}

/** Collects console errors and uncaught exceptions. */
export function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  return errors;
}

export function previewPath(name: string) {
  const dir = fileURLToPath(new URL('../previews/', import.meta.url));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${name}.png`);
}
