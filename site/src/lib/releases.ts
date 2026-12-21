import { RELEASES_API, RELEASES_API_LATEST } from '../config';
import { fetchJson } from './dom';

export interface ReleaseAsset {
  name: string;
  size: number;
  browser_download_url: string;
  content_type?: string;
}

export interface Release {
  tag_name: string;
  name: string | null;
  body: string | null;
  html_url: string;
  published_at: string | null;
  prerelease: boolean;
  draft: boolean;
  assets: ReleaseAsset[];
}

export type OS = 'mac' | 'windows' | 'mobile' | 'other';

export function detectOS(ua: string = navigator.userAgent, touchPoints: number = navigator.maxTouchPoints ?? 0): OS {
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return 'mobile';
  if (/Windows NT|Win64|Win32/i.test(ua)) return 'windows';
  if (/Macintosh|Mac OS X/i.test(ua)) {
    // iPadOS reports itself as a Mac; it has touch points, Macs don't.
    return touchPoints > 1 ? 'mobile' : 'mac';
  }
  return 'other';
}

export interface PickedAssets {
  mac: ReleaseAsset | null;
  winExe: ReleaseAsset | null;
  winMsi: ReleaseAsset | null;
}

function prefer(list: ReleaseAsset[], words: RegExp): ReleaseAsset | null {
  if (!list.length) return null;
  return list.find((a) => words.test(a.name)) ?? list[0];
}

/** Picks the installer files from a release by extension (ignores updater bundles and signatures). */
export function pickAssets(release: Pick<Release, 'assets'>): PickedAssets {
  const assets = (release.assets ?? []).filter((a) => a && typeof a.name === 'string' && a.browser_download_url);
  const byExt = (ext: string) => assets.filter((a) => a.name.toLowerCase().endsWith(ext));
  return {
    mac: prefer(byExt('.dmg'), /universal/i),
    winExe: prefer(
      byExt('.exe').filter((a) => !/uninstall/i.test(a.name)),
      /setup|x64|installer/i,
    ),
    winMsi: prefer(byExt('.msi'), /x64/i),
  };
}

export function versionLabel(tag: string): string {
  return tag.replace(/^v(?=\d)/i, '');
}

function cached<T>(key: string, maxAgeMs: number): T | null {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const { at, data } = JSON.parse(raw) as { at: number; data: T };
    return Date.now() - at < maxAgeMs ? data : null;
  } catch {
    return null;
  }
}

function store(key: string, data: unknown) {
  try {
    sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), data }));
  } catch {
    /* storage full or disabled: fine */
  }
}

const TEN_MIN = 10 * 60 * 1000;

export async function getLatestRelease(): Promise<Release> {
  const hit = cached<Release>('mr.release.latest', TEN_MIN);
  if (hit) return hit;
  const rel = await fetchJson<Release>(RELEASES_API_LATEST, { timeoutMs: 10000 });
  store('mr.release.latest', rel);
  return rel;
}

export async function getReleases(): Promise<Release[]> {
  const hit = cached<Release[]>('mr.release.list', TEN_MIN);
  if (hit) return hit;
  const list = await fetchJson<Release[]>(`${RELEASES_API}?per_page=30`, { timeoutMs: 10000 });
  const clean = Array.isArray(list) ? list.filter((r) => r && !r.draft) : [];
  store('mr.release.list', clean);
  return clean;
}
