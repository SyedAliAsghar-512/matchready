// Every HTML page of the site. `path` is the public path under the base ('' = home).
export interface PageDef {
  key: string;
  file: string;
  path: string;
  nav?: string;
  noindex?: boolean;
  /** Pages that talk to arbitrary region hosts (fetch no-cors timing) need a wider connect-src. */
  wideConnect?: boolean;
  header?: 'full' | 'minimal';
}

export const PAGES: PageDef[] = [
  { key: 'home', file: 'index.html', path: '' },
  { key: 'features', file: 'features/index.html', path: 'features/', nav: 'Features' },
  { key: 'install', file: 'install/index.html', path: 'install/', nav: 'Install' },
  { key: 'status', file: 'status/index.html', path: 'status/', nav: 'Status' },
  { key: 'faq', file: 'faq/index.html', path: 'faq/', nav: 'FAQ' },
  { key: 'changelog', file: 'changelog/index.html', path: 'changelog/', nav: 'Changelog' },
  { key: 'privacy', file: 'privacy/index.html', path: 'privacy/' },
  { key: 'about', file: 'about/index.html', path: 'about/' },
  { key: 'squad', file: 'squad/index.html', path: 'squad/', wideConnect: true, header: 'minimal' },
  { key: 'cert', file: 'cert/index.html', path: 'cert/', noindex: true },
  { key: '404', file: '404.html', path: '404.html', noindex: true },
];

export const NAV = PAGES.filter((p) => p.nav);
