import type { Level, Severity, Verdict, Zone, CheckKind, LatencyStats } from './types';

// Thresholds from docs/PRODUCT.md
export const pingLevel = (ms: number | null | undefined): Level =>
  ms == null ? 'info' : ms < 60 ? 'good' : ms <= 100 ? 'okay' : 'bad';
/** Region ping with words: good <60, playable 60–100, high 100–200, too high >200 (PRODUCT.md). */
export function pingStatus(ms: number | null | undefined): { level: Level; word: string; color: string } {
  if (ms == null) return { level: 'info', word: 'Not measured', color: 'var(--text-3)' };
  if (ms < 60) return { level: 'good', word: 'Good', color: 'var(--good)' };
  if (ms <= 100) return { level: 'okay', word: 'Playable', color: 'var(--text-1)' };
  if (ms <= 200) return { level: 'okay', word: 'High', color: 'var(--okay)' };
  return { level: 'bad', word: 'Too high', color: 'var(--bad)' };
}
export const jitterLevel = (ms: number | null | undefined): Level =>
  ms == null ? 'info' : ms < 5 ? 'good' : ms <= 15 ? 'okay' : 'bad';
export const lossLevel = (pct: number | null | undefined): Level =>
  pct == null ? 'info' : pct === 0 ? 'good' : pct < 1 ? 'okay' : 'bad';
export const scoreLevel = (s: number): Level => (s < 50 ? 'bad' : s < 80 ? 'okay' : 'good');
export const worst = (...ls: Level[]): Level => {
  const order: Level[] = ['bad', 'okay', 'good', 'info'];
  for (const o of order) if (ls.includes(o)) return o;
  return 'info';
};

export const severityLevel = (s: Severity): Level =>
  s === 'critical' ? 'bad' : s === 'warning' ? 'okay' : s === 'good' ? 'good' : 'info';

export const LEVEL_WORD: Record<Level, string> = { good: 'Good', okay: 'Playable', bad: 'Bad', info: 'Not tested' };

export const VERDICT_TEXT: Record<Verdict, string> = {
  ready: 'Ready to play',
  playable: 'Playable',
  'not-recommended': 'Not recommended right now',
};
export const verdictLevel = (v: Verdict): Level => (v === 'ready' ? 'good' : v === 'playable' ? 'okay' : 'bad');

export const ZONE_LABEL: Record<Zone, string> = {
  phone: 'Phone', wifi: 'Wi-Fi', pc: 'PC', router: 'Router', isp: 'ISP', international: 'International', server: 'Game server',
};

export const KIND_META: Record<CheckKind, { label: string; time: string; data: string; secs: number }> = {
  quick: { label: 'Quick', time: 'about 20 s', data: 'under 1 MB', secs: 20 },
  full: { label: 'Full', time: 'about 2 min', data: 'about 60 MB', secs: 120 },
  deep: { label: 'Deep', time: 'about 10 min', data: 'about 150 MB', secs: 600 },
};

export function ms(v: number | null | undefined, digits?: number): string {
  if (v == null || Number.isNaN(v)) return '–';
  const d = digits ?? (Math.abs(v) < 10 ? 1 : 0);
  const s = v.toFixed(d);
  return /^-0(\.0+)?$/.test(s) ? s.slice(1) : s;
}
export function pct(v: number | null | undefined): string {
  if (v == null) return '–';
  return v === 0 ? '0' : v < 1 ? v.toFixed(1) : v.toFixed(v < 10 ? 1 : 0);
}
export function mbps(v: number | null | undefined): string {
  if (v == null) return '–';
  return v < 10 ? v.toFixed(1) : Math.round(v).toString();
}
export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
export function duration(sec: number): string {
  if (sec < 60) return `${Math.round(sec)} s`;
  if (sec < 3600) return `${Math.floor(sec / 60)} min`;
  if (sec >= 86400) {
    const d = Math.floor(sec / 86400);
    const hh = Math.floor((sec % 86400) / 3600);
    return `${d} day${d > 1 ? 's' : ''}${hh ? ` ${hh} h` : ''}`;
  }
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}

export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return 'never';
  const s = Math.max(0, (now - new Date(iso).getTime()) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}
export function clock(iso: string | Date): string {
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}
export function dateShort(iso: string | Date): string {
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
export function dateTime(iso: string | Date): string {
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  return `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}, ${clock(d)}`;
}
export function hourLabel(h: number): string {
  const hh = ((h + 11) % 12) + 1;
  return `${hh} ${h < 12 ? 'AM' : 'PM'}`;
}

export function maskIp(ip: string | null | undefined, hide: boolean): string {
  if (!ip) return '–';
  if (!hide) return ip;
  if (ip.includes(':')) return ip.split(':').slice(0, 2).join(':') + ':••••';
  const p = ip.split('.');
  return `${p[0]}.${p[1]}.•••.•••`;
}

export function statsSummary(s: LatencyStats | null | undefined): string {
  if (!s) return 'not measured';
  return `${ms(s.medianMs)} ms median, ${ms(s.jitterMs)} ms jitter, ${pct(s.lossPct)}% loss`;
}

export function cls(...xs: (string | false | null | undefined)[]): string {
  return xs.filter(Boolean).join(' ');
}

export function uid(prefix = ''): string {
  return prefix + Math.random().toString(36).slice(2, 10);
}
