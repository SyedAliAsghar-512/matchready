// Download buttons: detect the visitor's OS and pick the right installer from the latest GitHub release.
import { RELEASES_URL } from './config';
import { clear, h } from './lib/dom';
import { formatBytes, formatDate } from './lib/format';
import {
  detectOS,
  getLatestRelease,
  pickAssets,
  versionLabel,
  type OS,
  type PickedAssets,
  type Release,
  type ReleaseAsset,
} from './lib/releases';

interface Choice {
  label: string;
  sub: string;
  href: string;
  asset: ReleaseAsset | null;
}

function ext(a: ReleaseAsset): string {
  return a.name.slice(a.name.lastIndexOf('.'));
}

function sub(a: ReleaseAsset, what: string): string {
  const size = formatBytes(a.size);
  return size ? `${what} · ${size}` : what;
}

const MAC = (a: ReleaseAsset): Choice => ({ label: 'Download for macOS', sub: sub(a, 'Universal .dmg'), href: a.browser_download_url, asset: a });
const WIN_EXE = (a: ReleaseAsset): Choice => ({ label: 'Download for Windows', sub: sub(a, 'Installer .exe'), href: a.browser_download_url, asset: a });
const WIN_MSI = (a: ReleaseAsset): Choice => ({ label: 'Download for Windows', sub: sub(a, 'Installer .msi'), href: a.browser_download_url, asset: a });

interface Plan {
  primary: Choice | null;
  others: { text: string; href: string; ext: string }[];
  note: string | null;
}

export function plan(os: OS, p: PickedAssets): Plan {
  const others: Plan['others'] = [];
  const add = (a: ReleaseAsset | null, text: string) => {
    if (a) others.push({ text, href: a.browser_download_url, ext: ext(a) });
  };
  if (os === 'mac') {
    const primary = p.mac ? MAC(p.mac) : null;
    add(p.winExe, 'Windows (.exe)');
    add(p.winMsi, 'Windows (.msi)');
    return { primary, others, note: primary ? null : 'No macOS build in this release yet.' };
  }
  if (os === 'windows') {
    const primary = p.winExe ? WIN_EXE(p.winExe) : p.winMsi ? WIN_MSI(p.winMsi) : null;
    if (p.winExe) add(p.winMsi, 'Windows .msi installer');
    add(p.mac, 'macOS (.dmg)');
    return { primary, others, note: primary ? null : 'No Windows build in this release yet.' };
  }
  // Phones and other systems: show every file, no automatic pick.
  add(p.winExe, 'Windows (.exe)');
  add(p.winMsi, 'Windows (.msi)');
  add(p.mac, 'macOS (.dmg)');
  const note =
    os === 'mobile'
      ? "You're on a phone. MatchReady runs on a Mac or Windows PC, so open this page there. No PC? Ask your squad leader for a Squad Check link: it runs a light test right in this browser."
      : 'MatchReady is built for macOS and Windows. There is no Linux build yet.';
  return { primary: null, others, note };
}

function render(root: HTMLElement, os: OS, release: Release | null) {
  const primaryEl = root.querySelector<HTMLAnchorElement>('[data-dl-primary]');
  const labelEl = root.querySelector<HTMLElement>('[data-dl-label]');
  const subEl = root.querySelector<HTMLElement>('[data-dl-sub]');
  const othersEl = root.querySelector<HTMLElement>('[data-dl-others]');
  const metaEl = root.querySelector<HTMLElement>('[data-dl-meta]');
  const noteEl = root.querySelector<HTMLElement>('[data-dl-note]');
  if (!primaryEl || !labelEl || !subEl || !othersEl || !metaEl || !noteEl) return;

  root.dataset.os = os;
  clear(othersEl);

  if (!release) {
    // API unavailable or rate limited: plain link to GitHub Releases.
    primaryEl.href = RELEASES_URL;
    primaryEl.dataset.asset = '';
    labelEl.textContent = 'Download MatchReady';
    subEl.textContent = 'From GitHub Releases';
    clear(metaEl);
    metaEl.append('Free. No account. ', h('a', { href: RELEASES_URL }, 'All versions on GitHub'));
    noteEl.hidden = true;
    return;
  }

  const p = plan(os, pickAssets(release));
  if (p.primary) {
    primaryEl.href = p.primary.href;
    primaryEl.dataset.asset = p.primary.asset?.name ?? '';
    labelEl.textContent = p.primary.label;
    subEl.textContent = p.primary.sub;
    primaryEl.hidden = false;
  } else if (os === 'mobile' || os === 'other') {
    primaryEl.hidden = true;
  } else {
    primaryEl.href = release.html_url || RELEASES_URL;
    primaryEl.dataset.asset = '';
    labelEl.textContent = 'See all downloads';
    subEl.textContent = 'On GitHub Releases';
  }

  for (const o of p.others) {
    othersEl.append(h('li', null, h('a', { href: o.href, 'data-dl-other': o.ext }, o.text)));
  }

  clear(metaEl);
  const version = versionLabel(release.tag_name);
  const date = formatDate(release.published_at);
  metaEl.append(
    root.dataset.download === 'intro' ? 'Free. No account. ' : '',
    h('span', { class: 'num' }, `Version ${version}`),
    date ? ` · ${date} · ` : ' · ',
    h('a', { href: release.html_url || RELEASES_URL }, 'Release notes'),
  );

  noteEl.hidden = !p.note;
  noteEl.textContent = p.note ?? '';
  if (os === 'mobile' && p.note) {
    noteEl.append(' ', h('a', { href: `${import.meta.env.BASE_URL}squad/` }, 'About Squad Check'));
  }
}

export async function initDownloads(): Promise<void> {
  const roots = [...document.querySelectorAll<HTMLElement>('[data-download]')];
  if (!roots.length) return;
  const os = detectOS();
  let release: Release | null = null;
  try {
    release = await getLatestRelease();
  } catch {
    release = null;
  }
  for (const r of roots) render(r, os, release);
}
