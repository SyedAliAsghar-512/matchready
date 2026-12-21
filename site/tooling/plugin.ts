// Build-time HTML plugin: shared head/header/footer, icons, screenshot frames and the FAQ.
// Markers in the page HTML:
//   <!--mr:head-->  <!--mr:header-->  <!--mr:footer-->  <!--mr:faq-->
//   <!--mr:icon name="phone" size="18"-->
//   <!--mr:shot name="results" label="Results"-->
//   {{base}}  -> the Vite base ("/matchready/")
import fs from 'node:fs';
import path from 'node:path';
import type { Plugin, ResolvedConfig } from 'vite';
import { BUILTIN_FAQ, type FaqItem } from '../src/data/faq.ts';
import { icon } from '../src/lib/icons.ts';
import { escapeHtml, renderInline, renderMarkdownLite } from '../src/lib/markdown.ts';
import { footer, head, header, screenshot } from './partials.ts';
import { PAGES, type PageDef } from './pages.ts';

export interface SiteHtmlOptions {
  siteUrl: string;
  apiBase: string;
}

function attrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/([a-z-]+)="([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

function pngSize(file: string): { width: number; height: number } | null {
  try {
    const buf = fs.readFileSync(file);
    if (buf.length < 24 || buf.toString('ascii', 1, 4) !== 'PNG') return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  } catch {
    return null;
  }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function faqPath(root: string): string {
  return path.resolve(root, '../content/faq.json');
}

export function loadFaq(root: string, warn: (m: string) => void = () => {}): { items: FaqItem[]; source: 'content' | 'builtin' } {
  const file = faqPath(root);
  if (!fs.existsSync(file)) return { items: BUILTIN_FAQ, source: 'builtin' };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { items?: unknown };
    const items = Array.isArray(data.items)
      ? data.items.filter(
          (i): i is FaqItem =>
            !!i && typeof (i as FaqItem).q === 'string' && typeof (i as FaqItem).a === 'string' && (i as FaqItem).q.trim() !== '',
        )
      : [];
    if (items.length) return { items, source: 'content' };
    warn('content/faq.json has no valid { q, a } items; using the built-in FAQ.');
  } catch (e) {
    warn(`content/faq.json could not be parsed (${(e as Error).message}); using the built-in FAQ.`);
  }
  return { items: BUILTIN_FAQ, source: 'builtin' };
}

function slug(s: string, used: Set<string>): string {
  let base = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'q';
  let id = base;
  let n = 2;
  while (used.has(id)) id = `${base}-${n++}`;
  used.add(id);
  return id;
}

export function renderFaq(items: FaqItem[]): string {
  const used = new Set<string>();
  return items
    .map((it) => {
      const id = slug(it.q, used);
      return `<details class="faq-item" id="${id}">
        <summary><span class="faq-q">${renderInline(it.q)}</span>${icon('chevron', 16, 'icon faq-chevron')}</summary>
        <div class="faq-a prose">${renderMarkdownLite(it.a, { headingOffset: 3 })}</div>
      </details>`;
    })
    .join('\n');
}

function csp(page: PageDef, apiBase: string): string {
  const connect = new Set<string>(["'self'", 'https://api.github.com']);
  try {
    const origin = new URL(apiBase).origin;
    connect.add(origin);
    connect.add(origin.replace(/^http/, 'ws'));
  } catch {
    /* invalid API base: same-origin only */
  }
  if (page.wideConnect) {
    connect.add('https:');
    connect.add('wss:');
  }
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${[...connect].join(' ')}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

export function siteHtml(opts: SiteHtmlOptions): Plugin {
  let config: ResolvedConfig;
  return {
    name: 'matchready-site-html',
    configResolved(c) {
      config = c;
    },
    configureServer(server) {
      const faq = faqPath(config.root);
      const screens = path.resolve(config.root, 'public/screens');
      server.watcher.add([faq, screens]);
      server.watcher.on('all', (_e, file) => {
        if (file === faq || file.startsWith(screens)) server.ws.send({ type: 'full-reload' });
      });
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html, ctx) {
        const root = config.root;
        const base = config.base;
        const rel = path.relative(root, ctx.filename).split(path.sep).join('/');
        const page = PAGES.find((p) => p.file === rel) ?? PAGES.find((p) => p.key === '404')!;
        const isBuild = config.command === 'build';

        const title = decodeEntities(/<title>([^<]*)<\/title>/.exec(html)?.[1]?.trim() ?? 'MatchReady');
        const description = decodeEntities(/<meta name="description" content="([^"]*)"/.exec(html)?.[1] ?? '');
        const ogPng = fs.existsSync(path.resolve(root, 'public/og.png'));

        let out = html
          .replace(
            '<!--mr:head-->',
            head({
              page,
              base,
              siteUrl: opts.siteUrl,
              title,
              description,
              ogImage: ogPng ? { file: 'og.png', type: 'image/png' } : { file: 'og.svg', type: 'image/svg+xml' },
              csp: isBuild ? csp(page, opts.apiBase) : null,
            }),
          )
          .replace('<!--mr:header-->', header(page, base))
          .replace('<!--mr:footer-->', footer(base))
          .replace(/<!--mr:icon ([^>]*?)-->/g, (_m, a: string) => {
            const at = attrs(a);
            return icon(at.name ?? '', Number(at.size ?? 18), at.class ? `icon ${at.class}` : 'icon');
          })
          .replace(/<!--mr:shot ([^>]*?)-->/g, (_m, a: string) => {
            const at = attrs(a);
            const name = (at.name ?? '').replace(/[^a-z0-9-]/gi, '');
            const dims = pngSize(path.resolve(root, 'public/screens', `${name}.png`));
            return screenshot(base, name, at.label ?? name, dims);
          });

        if (out.includes('<!--mr:faq-->')) {
          const faq = loadFaq(root, (m) => config.logger.warn(m));
          out = out.replace('<!--mr:faq-->', renderFaq(faq.items));
        }
        return out.replace(/\{\{base\}\}/g, base).replace(/\{\{title\}\}/g, escapeHtml(title));
      },
    },
  };
}
