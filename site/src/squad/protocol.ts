// Squad Check WebSocket protocol (shared/contracts/api.md).
// client -> server: hello {nickname, client}, result {...}, live {rttMs}, bye   (start/kick are leader-only, app side)
// server -> client: state SquadState, start {at}, kicked, closed
import { isNum } from '../lib/format';

export type Phase = 'lobby' | 'testing' | 'results' | 'live';
export type Verdict = 'ready' | 'playable' | 'not-recommended';

export interface RegionResult {
  regionId: string;
  ms: number | null;
  jitterMs: number | null;
  lossPct: number | null;
}

export interface MemberResult {
  score: number;
  verdict: Verdict;
  regions: RegionResult[];
  issues: { title: string; fix: string }[];
  light: boolean;
}

export interface Member {
  id: string;
  nickname: string;
  client: 'app' | 'web';
  light: boolean;
  connected: boolean;
  result: MemberResult | null;
  liveMs: number | null;
}

export interface SquadState {
  code: string;
  expiresAt: string | null;
  leaderId: string | null;
  phase: Phase;
  members: Member[];
  bestRegion: { regionId: string; worstMs: number } | null;
  /** Not in the contract yet; used if the server sends the room's regions. */
  regionIds: string[] | null;
}

export type ServerMessage =
  | { type: 'state'; state: SquadState; you: string | null }
  | { type: 'start'; at: number | null }
  | { type: 'kicked' }
  | { type: 'closed' };

/** Normalise a room code: "k7p-29x" -> "K7P29X". */
export function normalizeCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const c = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^[A-Z0-9]{4,12}$/.test(c) ? c : null;
}

/** "K7P29X" -> "K7P-29X" for display. */
export function formatCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)}-${code.slice(3)}` : code;
}

/** Nicknames: 1–20 characters, no control characters. */
export function cleanNickname(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 20);
}

const str = (v: unknown, max = 200): string => (typeof v === 'string' ? v.slice(0, max) : '');
const numOrNull = (v: unknown): number | null => (isNum(v) ? v : null);

const VERDICTS: Verdict[] = ['ready', 'playable', 'not-recommended'];
const PHASES: Phase[] = ['lobby', 'testing', 'results', 'live'];

function parseResult(v: unknown): MemberResult | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (!isNum(r.score)) return null;
  const regions = Array.isArray(r.regions)
    ? r.regions
        .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && typeof (x as Record<string, unknown>).regionId === 'string')
        .map((x) => ({
          regionId: str(x.regionId, 16),
          ms: numOrNull(x.ms),
          jitterMs: numOrNull(x.jitterMs),
          lossPct: numOrNull(x.lossPct),
        }))
    : [];
  const issues = Array.isArray(r.issues)
    ? r.issues
        .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
        .map((x) => ({ title: str(x.title), fix: str(x.fix, 400) }))
        .filter((x) => x.title)
    : [];
  return {
    score: Math.max(0, Math.min(100, r.score)),
    verdict: VERDICTS.includes(r.verdict as Verdict) ? (r.verdict as Verdict) : r.score >= 80 ? 'ready' : r.score >= 50 ? 'playable' : 'not-recommended',
    regions,
    issues,
    light: r.light === true,
  };
}

function parseLive(v: unknown): number | null {
  if (isNum(v)) return v;
  if (v && typeof v === 'object') return numOrNull((v as Record<string, unknown>).rttMs);
  return null;
}

export function parseState(v: unknown): SquadState | null {
  if (!v || typeof v !== 'object') return null;
  const s = v as Record<string, unknown>;
  if (!Array.isArray(s.members)) return null;
  const members: Member[] = s.members
    .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object' && (typeof (m as Record<string, unknown>).id === 'string' || isNum((m as Record<string, unknown>).id)))
    .map((m) => ({
      id: String(m.id),
      nickname: cleanNickname(str(m.nickname, 40)) || 'Player',
      client: m.client === 'app' ? 'app' : 'web',
      light: m.light === true || m.client !== 'app',
      connected: m.connected !== false,
      result: parseResult(m.result),
      liveMs: parseLive(m.live),
    }));
  const best = s.bestRegion as Record<string, unknown> | null | undefined;
  return {
    code: str(s.code, 16),
    expiresAt: typeof s.expiresAt === 'string' || isNum(s.expiresAt) ? String(s.expiresAt) : null,
    leaderId: s.leaderId === null || s.leaderId === undefined ? null : String(s.leaderId),
    phase: PHASES.includes(s.phase as Phase) ? (s.phase as Phase) : 'lobby',
    members,
    bestRegion:
      best && typeof best.regionId === 'string' && isNum(best.worstMs) ? { regionId: best.regionId, worstMs: best.worstMs } : null,
    regionIds: Array.isArray(s.regionIds) ? s.regionIds.filter((r): r is string => typeof r === 'string') : null,
  };
}

function parseAt(v: unknown): number | null {
  if (isNum(v)) return v < 1e12 ? v * 1000 : v; // seconds or milliseconds since epoch
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

export function parseServerMessage(raw: unknown): ServerMessage | null {
  if (typeof raw !== 'string' || raw.length > 256_000) return null;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!msg || typeof msg !== 'object') return null;
  switch (msg.type) {
    case 'state': {
      // Accept both { type:'state', state:{...} } and a flattened { type:'state', ...SquadState }.
      const body = msg.state && typeof msg.state === 'object' ? msg.state : msg;
      const state = parseState(body);
      if (!state) return null;
      const youRaw = msg.you ?? msg.memberId ?? msg.selfId ?? (body as Record<string, unknown>).you;
      return { type: 'state', state, you: youRaw === undefined || youRaw === null ? null : String(youRaw) };
    }
    case 'start':
      return { type: 'start', at: parseAt(msg.at) };
    case 'kicked':
      return { type: 'kicked' };
    case 'closed':
      return { type: 'closed' };
    default:
      return null;
  }
}

export type ClientMessage =
  | { type: 'hello'; nickname: string; client: 'web' }
  | ({ type: 'result' } & MemberResult)
  | { type: 'live'; rttMs: number | null }
  | { type: 'bye' };
