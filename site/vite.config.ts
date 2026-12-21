import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import { PAGES } from './tooling/pages.ts';
import { siteHtml } from './tooling/plugin.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, here, 'VITE_'), ...process.env };
  const apiBase = env.VITE_API_BASE || 'https://matchready-api.aligee512.workers.dev';

  return {
    root: here,
    base: '/matchready/',
    appType: 'mpa',
    publicDir: 'public',
    plugins: [siteHtml({ siteUrl: 'https://syedaliasghar-512.github.io/matchready/', apiBase })],
    server: {
      port: 5317,
      fs: {
        // shared design tokens and content/faq.json live next to site/
        allow: [here, path.resolve(here, '../shared'), path.resolve(here, '../content')],
      },
    },
    preview: { port: 4317, host: '127.0.0.1' },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      target: 'es2020',
      assetsInlineLimit: 0,
      rollupOptions: {
        input: Object.fromEntries(PAGES.map((p) => [p.key, path.resolve(here, p.file)])),
      },
    },
  };
});
