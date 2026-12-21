import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { mockApi, previewPath, SQUAD_LOBBY, watchErrors } from './mocks';

interface Sent {
  type: string;
  [k: string]: unknown;
}

const LEADER_RESULT = {
  score: 86,
  verdict: 'ready',
  light: false,
  regions: [
    { regionId: 'me', ms: 68, jitterMs: 2.1, lossPct: 0 },
    { regionId: 'asia', ms: 121, jitterMs: 3.4, lossPct: 0 },
    { regionId: 'eu', ms: 139, jitterMs: 2.9, lossPct: 0 },
  ],
  issues: [],
};

const ZAYN_RESULT = {
  score: 61,
  verdict: 'playable',
  light: false,
  regions: [
    { regionId: 'me', ms: 92, jitterMs: 9.5, lossPct: 0.4 },
    { regionId: 'asia', ms: 133, jitterMs: 8.8, lossPct: 0 },
    { regionId: 'eu', ms: 160, jitterMs: 7.0, lossPct: 0 },
  ],
  issues: [{ title: 'Phone Wi-Fi adds spikes', fix: 'Use a cable' }],
};

/**
 * A tiny in-page mock of the SquadRoom Durable Object: answers hello with state, starts the test,
 * then publishes results. Records everything the page sends.
 */
async function mockSquadSocket(page: Page, opts: { dropFirst?: boolean } = {}) {
  const sent: Sent[] = [];
  const urls: string[] = [];
  let connections = 0;
  await page.routeWebSocket(/\/v1\/squad\/K7P29X\/ws/, (ws: WebSocketRoute) => {
    connections++;
    urls.push(ws.url());
    const members: Record<string, unknown>[] = SQUAD_LOBBY.members.map((m) => ({ ...m }));
    const state = (phase: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ type: 'state', state: { ...SQUAD_LOBBY, phase, members, ...extra } });

    if (opts.dropFirst && connections === 1) {
      // Simulate a dropped connection right after it opens (phone switched apps).
      setTimeout(() => ws.close({ code: 1001, reason: "going away" }), 200);
      return;
    }

    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw)) as Sent;
      sent.push(msg);
      if (msg.type === 'hello') {
        if (!members.some((m) => m.nickname === msg.nickname)) {
          members.push({ id: 'm2', nickname: msg.nickname, client: 'web', light: true, connected: true });
        }
        ws.send(state('lobby'));
        // The leader presses Start a moment later.
        setTimeout(() => {
          ws.send(JSON.stringify({ type: 'start', at: Date.now() + 300 }));
          ws.send(state('testing'));
        }, 400);
      }
      if (msg.type === 'result') {
        members[0].result = LEADER_RESULT;
        members[1].result = ZAYN_RESULT;
        const me = members.find((m) => m.id === 'm2');
        if (me) me.result = { score: msg.score, verdict: msg.verdict, regions: msg.regions, issues: msg.issues, light: msg.light };
        ws.send(state('results', { bestRegion: { regionId: 'me', worstMs: 92 } }));
      }
    });
  });
  return { sent, urls, connections: () => connections };
}

test('squad page shows the join UI for a code', async ({ page }) => {
  const errors = watchErrors(page);
  await mockApi(page);
  await page.goto('/matchready/squad/?code=k7p-29x');
  await expect(page.locator('[data-room-title]')).toHaveText('Room K7P-29X');
  await expect(page.locator('[data-room-preview]')).toContainText('Room open');
  await expect(page.locator('[data-room-preview]')).toContainText('2 players, led by Fast Ali');
  await expect(page.locator('#sq-nick')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Join squad' })).toBeVisible();
  await expect(page.locator('.sq-limits')).toContainText("Only the app on a PC can");
  expect(errors).toEqual([]);
});

test('unknown room codes say so', async ({ page }) => {
  await mockApi(page);
  await page.goto('/matchready/squad/?code=ZZZ999');
  await expect(page.locator('[data-view="ended"]')).toBeVisible();
  await expect(page.locator('[data-ended-title]')).toHaveText("Room ZZZ-999 wasn't found");
});

test('nickname is required', async ({ page }) => {
  await mockApi(page);
  await page.goto('/matchready/squad/?code=K7P29X');
  await page.getByRole('button', { name: 'Join squad' }).click();
  await expect(page.locator('[data-nick-error]')).toBeVisible();
  await expect(page.locator('#sq-nick')).toHaveAttribute('aria-invalid', 'true');
});

test('joins, runs the light test when the leader starts, and renders the squad table', async ({ page }, info) => {
  test.setTimeout(90_000);
  const errors = watchErrors(page);
  await mockApi(page);
  const sock = await mockSquadSocket(page);
  await page.goto('/matchready/squad/?code=K7P29X');
  await page.screenshot({ path: previewPath(`squad-join-${info.project.name}`), fullPage: true });

  await page.fill('#sq-nick', 'Ali');
  await page.getByRole('button', { name: 'Join squad' }).click();

  // Lobby: connected, own row present.
  await expect(page.locator('[data-conn]')).toContainText('Connected');
  const table = page.locator('[data-squad-table]');
  await expect(table.locator('tr.is-me')).toContainText('Ali');
  await expect(table.locator('tr.is-me')).toContainText('Phone (light test)');
  await expect(table.locator('tr.is-me .tag-me')).toHaveText('You');

  // The URL follows the contract.
  expect(sock.urls[0]).toMatch(/\/v1\/squad\/K7P29X\/ws\?client=web&nick=Ali$/);
  expect(sock.urls[0].startsWith('wss://')).toBe(true);
  expect(sock.sent[0]).toEqual({ type: 'hello', nickname: 'Ali', client: 'web' });

  // Leader starts: the light test runs and shows progress.
  await expect(page.locator('[data-test]')).toBeVisible();
  await expect(page.locator('[data-stage="server"]')).toBeVisible();
  await page.screenshot({ path: previewPath(`squad-testing-${info.project.name}`), fullPage: true });

  // Results arrive.
  await expect(page.locator('[data-test-note]')).toHaveText('Done · sent to the squad', { timeout: 30_000 });
  await expect(page.locator('[data-phase]')).toContainText('Results are in');
  await expect(table.locator('tbody tr')).toHaveCount(3);
  await expect(table.locator('tr[data-member="m1"]')).toContainText('PC (full test)');
  await expect(table.locator('tr[data-member="m1"]')).toContainText('Leader');
  await expect(table.locator('tr.is-me')).toContainText('Phone (light test)');
  await expect(table.locator('tr.is-me .c-score .score')).toHaveText(/^\d{1,3}$/);
  await expect(page.locator('.sq-best')).toContainText('Middle East');
  await expect(page.locator('.sq-best')).toContainText('worst player 92');
  await expect(page.locator('.sq-fixes')).toBeVisible();

  // What we sent follows the protocol exactly.
  const result = sock.sent.find((m) => m.type === 'result')!;
  expect(result).toBeTruthy();
  expect(result.light).toBe(true);
  expect(typeof result.score).toBe('number');
  expect(['ready', 'playable', 'not-recommended']).toContain(result.verdict);
  expect((result.regions as { regionId: string }[]).map((r) => r.regionId)).toEqual(['me', 'asia', 'eu']);
  for (const r of result.regions as Record<string, unknown>[]) {
    expect(Object.keys(r).sort()).toEqual(['jitterMs', 'lossPct', 'ms', 'regionId']);
  }
  expect(Array.isArray(result.issues)).toBe(true);

  await page.screenshot({ path: previewPath(`squad-results-${info.project.name}`), fullPage: true });

  // Leaving sends bye.
  await page.getByRole('button', { name: 'Leave room' }).click();
  await expect(page.locator('[data-ended-title]')).toHaveText('You left the room');
  await expect.poll(() => sock.sent.some((m) => m.type === 'bye')).toBe(true);
  expect(errors).toEqual([]);
});

test('reconnects after the connection drops', async ({ page }) => {
  await mockApi(page);
  const sock = await mockSquadSocket(page, { dropFirst: true });
  await page.goto('/matchready/squad/?code=K7P29X');
  await page.fill('#sq-nick', 'Ali');
  await page.getByRole('button', { name: 'Join squad' }).click();
  await expect(page.locator('[data-conn]')).toContainText(/Reconnecting/);
  await expect(page.locator('[data-conn]')).toContainText('Connected', { timeout: 10_000 });
  expect(sock.connections()).toBeGreaterThanOrEqual(2);
  await expect(page.locator('[data-squad-table] tr.is-me')).toContainText('Ali');
});
