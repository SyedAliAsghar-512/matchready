// Renders public/og.svg -> og.png (1200x630) and the logo -> favicon-32.png + apple-touch-icon.png,
// using the Playwright Chromium that the tests already need. Run: npm run og
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const pub = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');

async function render(page, svg, w, h, out, bg = 'transparent') {
  await page.setViewportSize({ width: w, height: h });
  await page.setContent(
    `<!doctype html><html><body style="margin:0;background:${bg}">` +
      `<div style="width:${w}px;height:${h}px">${svg.replace('<svg ', `<svg style="width:${w}px;height:${h}px;display:block" `)}</div>` +
      '</body></html>',
  );
  await page.screenshot({ path: path.join(pub, out), omitBackground: bg === 'transparent', clip: { x: 0, y: 0, width: w, height: h } });
  console.log('wrote', out);
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const og = await readFile(path.join(pub, 'og.svg'), 'utf8');
  const logo = await readFile(path.join(pub, 'logo.svg'), 'utf8');
  await render(page, og, 1200, 630, 'og.png', '#08090c');
  await render(page, logo, 32, 32, 'favicon-32.png');
  // iOS masks the corners itself, so the touch icon is a full square.
  const touch = logo
    .replace(/<rect width="32" height="32" rx="7"/, '<rect width="32" height="32" rx="0"')
    .replace(/<rect x="0.5"[^>]*\/>/, '');
  await render(page, touch, 180, 180, 'apple-touch-icon.png', '#0d0f14');
} finally {
  await browser.close();
}
