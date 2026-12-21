// Tauri plugins (updater, process, notification, opener, dialog, autostart, clipboard, window).
// Like api.ts, this is the only place plugins are touched; in a browser it falls back to
// harmless web equivalents or the mock updater.
import { isTauri } from './api';

export const GITHUB_URL = 'https://github.com/SyedAliAsghar-512/matchready';
export const WEBSITE_URL = 'https://syedaliasghar-512.github.io/matchready/';
export const releaseNotesUrl = (v: string) => `${GITHUB_URL}/releases/tag/v${v}`;

export interface UpdateInfo { version: string; currentVersion: string; notes: string; date: string | null }

// ---------------------------------------------------------------- updater
type TauriUpdate = import('@tauri-apps/plugin-updater').Update;
let pending: TauriUpdate | null = null;

export const updater = {
  async check(): Promise<UpdateInfo | null> {
    if (!isTauri) return (await import('./mock/updater')).mockUpdater.check();
    const { check } = await import('@tauri-apps/plugin-updater');
    const u = await check();
    pending = u;
    if (!u) return null;
    return { version: u.version, currentVersion: u.currentVersion, notes: u.body ?? '', date: u.date ?? null };
  },
  async download(onProgress: (pct: number) => void): Promise<void> {
    if (!isTauri) return (await import('./mock/updater')).mockUpdater.download(onProgress);
    if (!pending) throw new Error('No update to download');
    let total = 0;
    let got = 0;
    await pending.download((ev) => {
      if (ev.event === 'Started') total = ev.data.contentLength ?? 0;
      else if (ev.event === 'Progress') {
        got += ev.data.chunkLength;
        onProgress(total > 0 ? Math.min(99, Math.round((got / total) * 100)) : 50);
      } else if (ev.event === 'Finished') onProgress(100);
    });
  },
  async installAndRestart(): Promise<void> {
    if (!isTauri) return (await import('./mock/updater')).mockUpdater.installAndRestart();
    if (!pending) throw new Error('No update ready');
    await pending.install();
    const { relaunch } = await import('@tauri-apps/plugin-process');
    await relaunch();
  },
};

// ---------------------------------------------------------------- links, clipboard, dialogs
export async function openUrl(url: string): Promise<void> {
  if (isTauri) {
    const { openUrl: o } = await import('@tauri-apps/plugin-opener');
    await o(url);
  } else {
    window.open(url, '_blank', 'noopener');
  }
}

export async function copyText(text: string): Promise<void> {
  if (isTauri) {
    const { writeText } = await import('@tauri-apps/plugin-clipboard-manager');
    await writeText(text);
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

export async function pickImage(): Promise<string | null> {
  if (!isTauri) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const r = await open({ multiple: false, filters: [{ name: 'Screenshot', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] });
  return typeof r === 'string' ? r : null;
}

/** Pick a .pcap / .pcapng recording (PCAPdroid). Tauri only; the browser preview uses <input type=file>. */
export async function pickCaptureFile(): Promise<string | null> {
  if (!isTauri) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const r = await open({ multiple: false, filters: [{ name: 'Traffic recording', extensions: ['pcap', 'pcapng'] }] });
  return typeof r === 'string' ? r : null;
}

export async function confirmDialog(message: string, title = 'MatchReady'): Promise<boolean> {
  if (isTauri) {
    const { confirm } = await import('@tauri-apps/plugin-dialog');
    return confirm(message, { title, kind: 'warning' });
  }
  return window.confirm(message);
}

// ---------------------------------------------------------------- notifications
export async function notify(title: string, body: string): Promise<void> {
  if (!isTauri) return;
  const n = await import('@tauri-apps/plugin-notification');
  let ok = await n.isPermissionGranted();
  if (!ok) ok = (await n.requestPermission()) === 'granted';
  if (ok) n.sendNotification({ title, body });
}

// ---------------------------------------------------------------- autostart
export async function setAutostart(on: boolean): Promise<void> {
  if (!isTauri) return;
  const a = await import('@tauri-apps/plugin-autostart');
  if (on) await a.enable();
  else await a.disable();
}

// ---------------------------------------------------------------- window
export const win = {
  /** True when the OS draws its own title bar (then we hide our caption buttons). */
  async isDecorated(): Promise<boolean> {
    if (!isTauri) return false;
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    return getCurrentWindow().isDecorated();
  },
  async minimize() {
    if (!isTauri) return;
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().minimize();
  },
  async toggleMaximize() {
    if (!isTauri) return;
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().toggleMaximize();
  },
  async close() {
    if (!isTauri) return;
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().close();
  },
};

export async function appVersion(fallback: string): Promise<string> {
  if (!isTauri) return fallback;
  const { getVersion } = await import('@tauri-apps/api/app');
  return getVersion();
}
