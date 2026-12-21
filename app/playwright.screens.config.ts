import { defineConfig } from '@playwright/test';

// `npm run screens`: saves 1280×800 screenshots of every main page to tests/screens/*.png.
export default defineConfig({
  testDir: './tests',
  testMatch: ['**/screens.spec.ts'],
  timeout: 180_000,
  workers: 1,
  reporter: [['list']],
  use: { baseURL: 'http://127.0.0.1:4173/', viewport: { width: 1280, height: 800 }, colorScheme: 'dark', deviceScaleFactor: 1 },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'npx vite build && npx vite preview --port 4173 --strictPort --host 127.0.0.1',
    url: 'http://127.0.0.1:4173/',
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
