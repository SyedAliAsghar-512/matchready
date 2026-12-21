export type RegionId = 'me' | 'asia' | 'eu' | 'krjp' | 'na' | 'sa' | 'af';
export type Level = 'good' | 'okay' | 'bad' | 'info';

export const REGION_ORDER: RegionId[] = ['me', 'asia', 'eu', 'krjp', 'na', 'sa', 'af'];

export const REGION_NAMES: Record<string, string> = {
  me: 'Middle East',
  asia: 'Asia',
  eu: 'Europe',
  krjp: 'KRJP',
  na: 'North America',
  sa: 'South America',
  af: 'Africa',
};

export const REGION_SHORT: Record<string, string> = {
  me: 'ME',
  asia: 'Asia',
  eu: 'EU',
  krjp: 'KRJP',
  na: 'NA',
  sa: 'SA',
  af: 'Africa',
};

export function regionName(id: string): string {
  return REGION_NAMES[id] ?? id.toUpperCase();
}

export function regionSort(a: string, b: string): number {
  const ia = REGION_ORDER.indexOf(a as RegionId);
  const ib = REGION_ORDER.indexOf(b as RegionId);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
}

const ISP_NAMES: Record<string, string> = {
  ptcl: 'PTCL',
  stormfiber: 'StormFiber',
  nayatel: 'Nayatel',
  transworld: 'Transworld',
  wateen: 'Wateen',
  worldcall: 'Worldcall',
  connect: 'Connect',
  fiberlink: 'Fiberlink',
  multinet: 'Multinet',
  zcom: 'Z COM',
  incable: 'IN Cable',
  fasttel: 'FASTTEL',
  loginme: 'Login.Me',
  tufa: 'TUFA',
  hgtelecom: 'HG Telecom',
  jazz: 'Jazz',
  zong: 'Zong',
  telenor: 'Telenor',
  ufone: 'Ufone',
};

export function ispName(id: string): string {
  return ISP_NAMES[id] ?? id;
}

const dateFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const dateTimeFmt = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});
const timeFmt = new Intl.DateTimeFormat('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true });

function toDate(v: string | number | null | undefined): Date | null {
  if (v === null || v === undefined || v === '') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatDate(v: string | number | null | undefined): string {
  const d = toDate(v);
  return d ? dateFmt.format(d) : '';
}

export function formatDateTime(v: string | number | null | undefined): string {
  const d = toDate(v);
  return d ? dateTimeFmt.format(d) : '';
}

export function formatTime(v: string | number | Date | null | undefined): string {
  const d = v instanceof Date ? v : toDate(v);
  return d ? timeFmt.format(d) : '';
}

export function relativeTime(v: string | number | null | undefined, now = Date.now()): string {
  const d = toDate(v);
  if (!d) return '';
  const s = Math.round((now - d.getTime()) / 1000);
  if (s < 0) return 'just now';
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const days = Math.round(h / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Ping thresholds from the product spec: good < 60, playable 60–100, bad > 100. */
export function pingLevel(ms: number | null | undefined): Level {
  if (!isNum(ms)) return 'info';
  if (ms < 60) return 'good';
  if (ms <= 100) return 'okay';
  return 'bad';
}

export function jitterLevel(ms: number | null | undefined): Level {
  if (!isNum(ms)) return 'info';
  if (ms < 5) return 'good';
  if (ms <= 15) return 'okay';
  return 'bad';
}

export function lossLevel(pct: number | null | undefined): Level {
  if (!isNum(pct)) return 'info';
  if (pct === 0) return 'good';
  if (pct < 1) return 'okay';
  return 'bad';
}

export const LEVEL_GLYPH: Record<Level, string> = { good: '●', okay: '▲', bad: '✕', info: '○' };
export const LEVEL_WORD: Record<Level, string> = { good: 'Good', okay: 'Playable', bad: 'Bad', info: 'No data' };
