import type { Page } from '@playwright/test';

/** Keep tests hermetic: use the mock backend even when VITE_API_BASE points at a live Worker. */
export async function useMockBackend(page: Page) {
  await page.addInitScript(() => localStorage.setItem('mr.backend', 'mock'));
}

/** Skip onboarding: the browser mock reads settings from localStorage. */
export async function seedOnboarded(page: Page, extra: Record<string, unknown> = {}) {
  await page.addInitScript((x) => {
    if (!sessionStorage.getItem('mr.seeded')) {
      localStorage.setItem('mr.mock.settings', JSON.stringify({ onboarded: true, city: 'Lahore', ispOverride: 'ptcl', gameRegion: 'me', ...x }));
      sessionStorage.setItem('mr.seeded', '1');
    }
  }, extra);
}

/** Collect console errors and uncaught exceptions. */
export function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  return errors;
}

export const NAV = [
  { label: 'Home', heading: 'Pre-match check' },
  { label: 'Live Monitor', heading: 'Live Monitor' },
  { label: 'Servers', heading: 'Servers' },
  { label: 'Phone & Wi-Fi', heading: 'Phone & Wi-Fi' },
  { label: 'Network', heading: 'Network' },
  { label: 'Squad', heading: 'Squad' },
  { label: 'Streaming', heading: 'Streaming' },
  { label: 'Fix Center', heading: 'Fix Center' },
  { label: 'Reports', heading: 'Reports' },
  { label: 'History', heading: 'History' },
  { label: 'Learn', heading: 'Learn' },
  { label: 'Settings', heading: 'Settings' },
];
