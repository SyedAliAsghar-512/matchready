// Backend (Cloudflare Worker) client — shared/contracts/api.md.
// Inside Tauri: real network, last good response cached in localStorage (hard rule 5:
// backend down => last cached data). In a browser preview the real backend is used when
// VITE_API_BASE is set (or ?backend=live), with the mock as fallback when unreachable.
// Tests and screenshot runs force the mock (?backend=mock or localStorage mr.backend=mock) so
// they never write to the production Worker.
import { isTauri } from './api';
import type { Incident, RegionId, GameServer } from './types';
import type {
  CertCreated, CommunityStats, EventBoard, EventCreated, IncidentsResponse, Rankings, SquadCreated, SquadResult,
  SquadState, WhoAmI,
} from './extra-types';

const ENV_BASE = import.meta.env.VITE_API_BASE as string | undefined;
// Production builds fall back to the live Worker; dev builds to a local `wrangler dev`.
export const API_BASE = (ENV_BASE || (import.meta.env.PROD ? 'https://matchready-api.aligee512.workers.dev' : 'http://127.0.0.1:8787')).replace(/\/$/, '');
const APP_VERSION = '1.0.0';
const forced = isTauri || typeof location === 'undefined'
  ? null
  : new URLSearchParams(location.search).get('backend') ?? localStorage.getItem('mr.backend');
const useLive = isTauri || (forced !== 'mock' && (!!ENV_BASE || forced === 'live'));

type MockBackend = typeof import('./mock/backend');
let mockP: Promise<MockBackend> | null = null;
const mock = () => (mockP ??= import('./mock/backend'));

async function req<T>(path: string, init: RequestInit = {}, timeoutMs = 6000): Promise<T> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(API_BASE + path, {
      ...init,
      signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'X-MR-Client': `app/${APP_VERSION}`, ...(init.headers ?? {}) },
    });
    if (!res.ok) throw new Error(`Backend ${res.status}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(t);
  }
}

async function get<T>(path: string, fallback: (m: MockBackend) => T | Promise<T>, cacheKey?: string): Promise<T> {
  if (!useLive) return fallback(await mock());
  try {
    const v = await req<T>(path);
    if (cacheKey) localStorage.setItem(`mr.cache.${cacheKey}`, JSON.stringify(v));
    return v;
  } catch (e) {
    if (cacheKey) {
      const c = localStorage.getItem(`mr.cache.${cacheKey}`);
      if (c) return JSON.parse(c) as T;
    }
    if (!isTauri) return fallback(await mock());
    throw e;
  }
}

async function post<T>(path: string, body: unknown, fallback: (m: MockBackend) => T | Promise<T>): Promise<T> {
  if (!useLive) return fallback(await mock());
  try {
    return await req<T>(path, { method: 'POST', body: JSON.stringify(body) });
  } catch (e) {
    if (!isTauri) return fallback(await mock());
    throw e;
  }
}

export const backend = {
  whoami: () => get<WhoAmI>('/v1/whoami', (m) => m.whoami()),
  incidents: () => get<IncidentsResponse>('/v1/incidents', (m) => m.incidents(), 'incidents'),
  servers: (region?: RegionId) => get<{ servers: GameServer[] }>(`/v1/servers${region ? `?region=${region}` : ''}`, (m) => m.servers(region), `servers-${region ?? 'all'}`),
  stats: (q: { asn?: number | null; city?: string | null; region?: RegionId }) => {
    const p = new URLSearchParams();
    if (q.asn) p.set('asn', String(q.asn));
    if (q.city) p.set('city', q.city);
    if (q.region) p.set('region', q.region);
    return get<CommunityStats>(`/v1/stats?${p}`, (m) => m.stats(), `stats-${q.region ?? ''}`);
  },
  rankings: (city: string, region: RegionId) =>
    get<Rankings>(`/v1/rankings?city=${encodeURIComponent(city)}&region=${region}`, (m) => m.rankings(city, region), `rank-${city}-${region}`),
  feedback: (body: { installId?: string; appVersion: string; os: string; message: string; email?: string; diagnostics?: unknown }) =>
    post<{ ok: boolean; id: string }>('/v1/feedback', body, (m) => m.feedback()),
  cert: (installId: string, checkSummary: unknown) => post<CertCreated>('/v1/cert', { installId, checkSummary }, (m) => m.cert()),
  createEvent: (name: string) => post<EventCreated>('/v1/events', { name }, (m) => m.createEvent(name)),
  addSquadToEvent: (joinCode: string, squadCode: string, teamName: string) =>
    post<{ ok: boolean }>(`/v1/events/${joinCode}/squads`, { squadCode, teamName }, (m) => m.addSquad(squadCode, teamName)),
  eventBoard: (eventId: string, admin: string) => get<EventBoard>(`/v1/events/${eventId}?admin=${admin}`, (m) => m.board()),
  squad: {
    create: (nickname: string, regionIds: RegionId[]) =>
      post<SquadCreated>('/v1/squad', { nickname, regionIds }, (m) => m.squadCreate()),
    connect: (code: string, nickname: string, token?: string): SquadConnection =>
      useLive ? liveSquad(code, nickname, token) : mockSquad(code, nickname, !!token),
  },
};

export function activeIncident(r: IncidentsResponse, ispId: string | null, region: RegionId): Incident | null {
  return (
    r.active.find((i) => (i.isps.length === 0 || (ispId != null && i.isps.includes(ispId))) && (i.regions.length === 0 || i.regions.includes(region))) ??
    r.active[0] ?? null
  );
}

// ---------------------------------------------------------------- squad connection
export interface SquadConnection {
  on(type: 'state', cb: (s: SquadState) => void): void;
  on(type: 'start', cb: (s: { at: string }) => void): void;
  on(type: 'kicked' | 'closed', cb: () => void): void;
  sendResult(r: SquadResult): void;
  sendLive(rttMs: number | null): void;
  start(): void;
  kick(memberId: string): void;
  goLive(on: boolean): void;
  close(): void;
}

type Listener = (x: never) => void;
function emitter() {
  const ls = new Map<string, Set<Listener>>();
  return {
    on(type: string, cb: Listener) {
      if (!ls.has(type)) ls.set(type, new Set());
      ls.get(type)!.add(cb);
    },
    emit(type: string, payload?: unknown) {
      ls.get(type)?.forEach((cb) => (cb as (x: unknown) => void)(payload));
    },
  };
}

function liveSquad(code: string, nickname: string, token?: string): SquadConnection {
  const em = emitter();
  const url = `${API_BASE.replace(/^http/, 'ws')}/v1/squad/${code}/ws?nick=${encodeURIComponent(nickname)}&client=app${token ? `&token=${token}` : ''}`;
  const ws = new WebSocket(url);
  const send = (o: unknown) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(o));
  ws.onopen = () => send({ type: 'hello', nickname, client: 'app' });
  ws.onmessage = (ev) => {
    try {
      const m = JSON.parse(String(ev.data));
      if (m.type === 'state') em.emit('state', m.state ?? m);
      else em.emit(m.type, m);
    } catch {
      /* ignore malformed */
    }
  };
  ws.onclose = () => em.emit('closed');
  return {
    on: em.on as SquadConnection['on'],
    sendResult: (r) => send({ type: 'result', ...r }),
    sendLive: (rttMs) => send({ type: 'live', rttMs }),
    start: () => send({ type: 'start' }),
    kick: (memberId) => send({ type: 'kick', memberId }),
    goLive: () => undefined,
    close: () => {
      send({ type: 'bye' });
      ws.close();
    },
  };
}

function mockSquad(code: string, nickname: string, leader: boolean): SquadConnection {
  const em = emitter();
  let sim: { stop(): void; result(r: SquadResult): void; start(): void; kick(id: string): void; live(on: boolean): void; sendLive(ms: number | null): void } | null = null;
  void mock().then((m) => {
    sim = m.squadSim(code, nickname, leader, (type, payload) => em.emit(type, payload));
  });
  return {
    on: em.on as SquadConnection['on'],
    sendResult: (r) => sim?.result(r),
    sendLive: (ms) => sim?.sendLive(ms),
    start: () => sim?.start(),
    kick: (id) => sim?.kick(id),
    goLive: (on) => sim?.live(on),
    close: () => sim?.stop(),
  };
}
