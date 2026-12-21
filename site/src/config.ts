// Site-wide constants. The lead sets VITE_API_BASE at build time; never hard-code another guess.
// Empty or missing at build time falls back to the production Worker.
export const API_BASE = import.meta.env.VITE_API_BASE || 'https://matchready-api.aligee512.workers.dev';

/** API base without a trailing slash. */
export const API = API_BASE.replace(/\/+$/, '');
/** WebSocket base for the same API (http -> ws, https -> wss). */
export const WS_API = API.replace(/^http/, 'ws');

export const GITHUB_OWNER = 'SyedAliAsghar-512';
export const GITHUB_REPO = 'matchready';
export const GITHUB_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}`;
export const RELEASES_URL = `${GITHUB_URL}/releases`;
/** Permanent direct-download links: every release also carries these fixed file names. */
export const DIRECT = {
  mac: `${RELEASES_URL}/latest/download/MatchReady-macOS.dmg`,
  winExe: `${RELEASES_URL}/latest/download/MatchReady-Windows-Setup.exe`,
  winMsi: `${RELEASES_URL}/latest/download/MatchReady-Windows.msi`,
} as const;
export const ISSUES_URL = `${GITHUB_URL}/issues`;
export const RELEASES_API = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases`;
export const RELEASES_API_LATEST = `${RELEASES_API}/latest`;

export const SITE_URL = 'https://syedaliasghar-512.github.io/matchready/';
