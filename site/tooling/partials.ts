import { icon } from '../src/lib/icons.ts';
import { escapeHtml } from '../src/lib/markdown.ts';
import { NAV, type PageDef } from './pages.ts';

const GITHUB = 'https://github.com/SyedAliAsghar-512/matchready';

export function header(page: PageDef, base: string): string {
  if ((page.header ?? 'full') === 'minimal') {
    return `<a class="skip" href="#main">Skip to content</a>
<header class="site-header site-header-minimal">
  <div class="wrap header-row">
    <a class="brand" href="${base}" aria-label="MatchReady home">
      <img src="${base}logo.svg" width="24" height="24" alt="">
      <span>MatchReady</span>
    </a>
    <span class="header-context">Squad Check</span>
    <div class="header-actions">
      <a class="header-link" href="${base}">What is MatchReady?</a>
    </div>
  </div>
</header>`;
  }
  const links = NAV.map((p) => {
    const current = p.key === page.key ? ' aria-current="page"' : '';
    return `<a href="${base}${p.path}"${current}>${escapeHtml(p.nav ?? '')}</a>`;
  }).join('\n      ');
  return `<a class="skip" href="#main">Skip to content</a>
<header class="site-header">
  <div class="wrap header-row">
    <a class="brand" href="${base}" aria-label="MatchReady home">
      <img src="${base}logo.svg" width="24" height="24" alt="">
      <span>MatchReady</span>
    </a>
    <nav class="nav" id="site-nav" aria-label="Main">
      ${links}
      <a class="nav-extra" href="${base}squad/">Squad Check</a>
      <a class="nav-extra" href="${GITHUB}">GitHub</a>
    </nav>
    <div class="header-actions">
      <a class="header-link header-gh" href="${GITHUB}">GitHub</a>
      <a class="btn btn-primary btn-sm" href="${base}#download">${icon('download', 16)}<span>Download</span></a>
      <button class="menu-btn" type="button" aria-expanded="false" aria-controls="site-nav" aria-label="Open menu">
        ${icon('menu', 20, 'icon icon-open')}${icon('close', 20, 'icon icon-close')}
      </button>
    </div>
  </div>
</header>`;
}

export function footer(base: string): string {
  return `<footer class="site-footer">
  <div class="wrap">
    <div class="footer-top">
      <div class="footer-brand">
        <a class="brand" href="${base}"><img src="${base}logo.svg" width="22" height="22" alt=""><span>MatchReady</span></a>
        <p>Free network check for PUBG MOBILE players.<br>macOS 11+ and Windows 10/11.</p>
      </div>
      <nav class="footer-links" aria-label="Footer">
        <div>
          <p class="label">App</p>
          <a href="${base}#download">Download</a>
          <a href="${base}features/">Features</a>
          <a href="${base}install/">Install guide</a>
          <a href="${base}changelog/">Changelog</a>
        </div>
        <div>
          <p class="label">Live</p>
          <a href="${base}status/">Network status</a>
          <a href="${base}squad/">Squad Check</a>
          <a href="${base}cert/">Verify a certificate</a>
        </div>
        <div>
          <p class="label">Project</p>
          <a href="${base}faq/">FAQ</a>
          <a href="${base}privacy/">Privacy</a>
          <a href="${base}about/">About</a>
          <a href="${GITHUB}">Source on GitHub</a>
        </div>
      </nav>
    </div>
    <p class="footer-legal">Made by Syed Ali Asghar (Fast Ali). Open source under the MIT licence.
    Not affiliated with KRAFTON, Level Infinite or Tencent. PUBG MOBILE is a trademark of its owner.</p>
  </div>
</footer>`;
}

export interface HeadOptions {
  page: PageDef;
  base: string;
  siteUrl: string;
  title: string;
  description: string;
  ogImage: { file: string; type: string };
  csp: string | null;
}

export function head(o: HeadOptions): string {
  const url = o.siteUrl + (o.page.key === '404' ? '' : o.page.path);
  const img = o.siteUrl + o.ogImage.file;
  const t = escapeHtml(o.title);
  const d = escapeHtml(o.description);
  const lines = [
    o.csp ? `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(o.csp)}">` : '',
    '<meta name="color-scheme" content="dark">',
    '<meta name="theme-color" content="#08090c">',
    '<meta name="referrer" content="strict-origin-when-cross-origin">',
    o.page.noindex ? '<meta name="robots" content="noindex">' : `<link rel="canonical" href="${url}">`,
    `<link rel="icon" href="${o.base}favicon.svg" type="image/svg+xml">`,
    `<link rel="icon" href="${o.base}favicon-32.png" sizes="32x32" type="image/png">`,
    `<link rel="apple-touch-icon" href="${o.base}apple-touch-icon.png">`,
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="MatchReady">',
    `<meta property="og:title" content="${t}">`,
    `<meta property="og:description" content="${d}">`,
    `<meta property="og:url" content="${url}">`,
    `<meta property="og:image" content="${img}">`,
    `<meta property="og:image:type" content="${o.ogImage.type}">`,
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:alt" content="MatchReady: is it your Wi-Fi, your router, or your ISP?">',
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:title" content="${t}">`,
    `<meta name="twitter:description" content="${d}">`,
    `<meta name="twitter:image" content="${img}">`,
  ];
  return lines.filter(Boolean).join('\n    ');
}

export function screenshot(
  base: string,
  name: string,
  label: string,
  dims: { width: number; height: number } | null,
): string {
  const safe = escapeHtml(name);
  const lab = escapeHtml(label);
  if (dims) {
    return `<figure class="shot has-image" data-shot="${safe}">
      <div class="shot-frame"><img src="${base}screens/${safe}.png" width="${dims.width}" height="${dims.height}" alt="MatchReady ${lab}" loading="lazy" decoding="async"></div>
    </figure>`;
  }
  // Screenshot not supplied yet: a neutral frame, no fake UI.
  return `<figure class="shot is-empty" data-shot="${safe}">
      <div class="shot-frame" role="img" aria-label="Screenshot of the ${lab} screen, coming soon"><span class="shot-label">${lab}</span></div>
    </figure>`;
}
