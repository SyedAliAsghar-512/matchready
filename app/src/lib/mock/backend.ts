// Mock of the Cloudflare Worker for browser previews (never loaded inside Tauri).
import type { RegionId, Verdict } from '../types';
import type {
  CertCreated, CommunityStats, EventBoard, EventCreated, IncidentsResponse, Rankings, SquadCreated, SquadMember,
  SquadResult, SquadState, WhoAmI,
} from '../extra-types';
import { INCIDENT, SERVERS, rng } from './data';
import { WEBSITE_URL } from '../platform';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function whoami(): Promise<WhoAmI> {
  await sleep(500);
  return { asn: 17557, asName: 'PKTELECOM-AS-PK', ispId: 'ptcl', brand: 'PTCL', mobile: false, city: 'Lahore', country: 'PK' };
}

export async function incidents(): Promise<IncidentsResponse> {
  await sleep(150);
  return {
    active: [INCIDENT],
    recent: [{
      id: 'inc-ix-2026-12-14', kind: 'isp', status: 'resolved',
      title: 'StormFiber users: +45 ms to Middle East', detail: 'Crowd data showed a jump for StormFiber in Karachi. It cleared after 40 minutes.',
      isps: ['stormfiber'], regions: ['me'], startedAt: new Date(Date.now() - 7 * 86400_000).toISOString(),
      resolvedAt: new Date(Date.now() - 7 * 86400_000 + 40 * 60_000).toISOString(), sources: [], addedMsEstimate: 45,
    }],
  };
}

export async function servers(region?: RegionId) {
  await sleep(120);
  return { servers: SERVERS.filter((s) => !region || s.regionId === region) };
}

export async function stats(): Promise<CommunityStats> {
  await sleep(150);
  const byHour = (base: number, eveningAdd: number) =>
    Array.from({ length: 24 }, (_, h) => (h >= 2 && h <= 7 ? null : Math.round(base + (h >= 19 && h <= 23 ? eveningAdd * (1 - Math.abs(21.5 - h) / 4) : h >= 12 && h < 19 ? eveningAdd * 0.25 : 0))));
  return {
    asn: 17557, city: 'Lahore',
    regions: [
      { regionId: 'me', medianMs: 92, p25Ms: 84, p75Ms: 104, samples: 1841, last30MinMedianMs: 97, byHour: byHour(84, 34) },
      { regionId: 'asia', medianMs: 115, p25Ms: 108, p75Ms: 126, samples: 1102, last30MinMedianMs: 119, byHour: byHour(108, 26) },
      { regionId: 'eu', medianMs: 139, p25Ms: 131, p75Ms: 151, samples: 640, last30MinMedianMs: 144, byHour: byHour(131, 30) },
    ],
    percentileOf: [{ regionId: 'me', ms: 96, betterThanPct: 41 }],
    bestTimeTonight: { regionId: 'me', hour: 1, medianMs: 86 },
    updatedAt: new Date().toISOString(),
  };
}

export async function rankings(city: string, region: RegionId): Promise<Rankings> {
  await sleep(150);
  return {
    city, region,
    isps: [
      { ispId: 'nayatel', brand: 'Nayatel', medianMs: 81, jitterMs: 2.1, samples: 312 },
      { ispId: 'stormfiber', brand: 'StormFiber', medianMs: 84, jitterMs: 2.8, samples: 954 },
      { ispId: 'transworld', brand: 'Transworld', medianMs: 88, jitterMs: 3.0, samples: 141 },
      { ispId: 'ptcl', brand: 'PTCL', medianMs: 96, jitterMs: 3.6, samples: 1841 },
      { ispId: 'wateen', brand: 'Wateen', medianMs: 104, jitterMs: 5.2, samples: 88 },
      { ispId: 'zong', brand: 'Zong', medianMs: 131, jitterMs: 14.8, samples: 203 },
    ],
    updatedAt: new Date().toISOString(),
  };
}

export async function feedback() {
  await sleep(600);
  return { ok: true, id: `fb-${Math.random().toString(36).slice(2, 7)}` };
}

export async function cert(): Promise<CertCreated> {
  await sleep(700);
  const id = `C${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  return { id, url: `${WEBSITE_URL}verify/#${id}`, expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString() };
}

let board: EventBoard = { name: '', squads: [] };
export async function createEvent(name: string): Promise<EventCreated> {
  await sleep(500);
  board = {
    name,
    squads: [
      { teamName: 'Team Falcon', squadCode: 'F4L-C0N', members: 4, bestRegion: 'me', readiness: 92 },
      { teamName: 'Lahore Qalandars Esports', squadCode: 'LQ2-77A', members: 4, bestRegion: 'me', readiness: 74 },
      { teamName: 'Night Owls', squadCode: 'NW1-8KQ', members: 3, bestRegion: 'me', readiness: 41 },
    ],
  };
  return { eventId: 'ev-3k9q', adminCode: 'ADM-58Q2', joinCode: 'EVT-K7P2' };
}
export async function addSquad(squadCode: string, teamName: string) {
  await sleep(400);
  board.squads.push({ teamName, squadCode, members: 1, bestRegion: null, readiness: 0 });
  return { ok: true };
}
export async function board_() {
  return board;
}
export { board_ as board };

export async function squadCreate(): Promise<SquadCreated> {
  await sleep(500);
  return { code: 'K7P29X', joinUrl: `${WEBSITE_URL}squad/#K7P29X`, leaderToken: 'lt-mock', expiresAt: new Date(Date.now() + 3 * 3600_000).toISOString() };
}

// ---------------------------------------------------------------- squad room simulation
interface Mate { id: string; nickname: string; client: 'app' | 'web'; joinAt: number; me: number; asia: number; eu: number; jitter: number; loss: number; score: number; issues: { title: string; fix: string }[] }
const MATES: Mate[] = [
  { id: 'm2', nickname: 'Hamza', client: 'app', joinAt: 2500, me: 84, asia: 109, eu: 133, jitter: 2.2, loss: 0, score: 88, issues: [] },
  { id: 'm3', nickname: 'Zain', client: 'web', joinAt: 5200, me: 131, asia: 150, eu: 171, jitter: 19.5, loss: 1.6, score: 38, issues: [{ title: 'Phone Wi-Fi spikes every 10 s', fix: 'Turn off Wi-Fi scanning on the phone' }] },
  { id: 'm4', nickname: 'Ahsan', client: 'app', joinAt: 8200, me: 102, asia: 97, eu: 152, jitter: 4.8, loss: 0.2, score: 69, issues: [{ title: 'Ping jumps when someone downloads', fix: 'Turn on SQM / QoS on the router' }] },
];

export function squadSim(code: string, nickname: string, leader: boolean, emit: (type: string, payload?: unknown) => void) {
  const timers: number[] = [];
  const r = rng(11);
  let liveTimer = 0;
  const state: SquadState = {
    code, expiresAt: new Date(Date.now() + 3 * 3600_000).toISOString(), leaderId: leader ? 'm1' : 'm2', phase: 'lobby',
    members: [{ id: 'm1', nickname, client: 'app', light: false, connected: true }],
    bestRegion: null,
  };
  if (!leader) state.members.unshift({ id: 'm2', nickname: 'Hamza', client: 'app', light: false, connected: true });
  const push = () => emit('state', JSON.parse(JSON.stringify(state)));
  const verdict = (s: number): Verdict => (s >= 80 ? 'ready' : s >= 50 ? 'playable' : 'not-recommended');
  const best = () => {
    const ids: RegionId[] = ['me', 'asia', 'eu'];
    let bestR: { regionId: RegionId; worstMs: number } | null = null;
    for (const id of ids) {
      const vals = state.members.map((m) => m.result?.regions.find((x) => x.regionId === id)?.ms).filter((x): x is number => x != null);
      if (!vals.length) continue;
      const w = Math.max(...vals);
      if (!bestR || w < bestR.worstMs) bestR = { regionId: id, worstMs: w };
    }
    state.bestRegion = bestR;
  };
  push();
  for (const m of MATES) {
    if (!leader && m.id === 'm2') continue;
    timers.push(window.setTimeout(() => {
      state.members.push({ id: m.id, nickname: m.nickname, client: m.client, light: m.client === 'web', connected: true });
      push();
    }, m.joinAt));
  }
  const api = {
    stop() {
      timers.forEach(clearTimeout);
      clearInterval(liveTimer);
    },
    start() {
      state.phase = 'testing';
      emit('start', { at: new Date().toISOString() });
      push();
      MATES.forEach((m, i) => {
        timers.push(window.setTimeout(() => {
          const mem = state.members.find((x) => x.id === m.id) as SquadMember | undefined;
          if (!mem) return;
          mem.result = {
            score: m.score, verdict: verdict(m.score), light: m.client === 'web', issues: m.issues,
            regions: [
              { regionId: 'me', ms: m.me, jitterMs: m.jitter, lossPct: m.loss },
              { regionId: 'asia', ms: m.asia, jitterMs: m.jitter, lossPct: m.loss },
              { regionId: 'eu', ms: m.eu, jitterMs: m.jitter, lossPct: m.loss },
            ],
          };
          best();
          if (state.members.every((x) => x.result)) state.phase = 'results';
          push();
        }, 2500 + i * 1700));
      });
    },
    result(res: SquadResult) {
      const me = state.members.find((x) => x.id === 'm1');
      if (me) me.result = res;
      best();
      if (state.members.every((x) => x.result)) state.phase = 'results';
      push();
    },
    kick(id: string) {
      state.members = state.members.filter((m) => m.id !== id);
      best();
      push();
    },
    live(on: boolean) {
      clearInterval(liveTimer);
      if (!on) {
        state.phase = 'results';
        push();
        return;
      }
      state.phase = 'live';
      liveTimer = window.setInterval(() => {
        for (const m of state.members) {
          const mate = MATES.find((x) => x.id === m.id);
          const base = mate?.me ?? 96;
          const spike = r() < 0.06 ? 60 + r() * 50 : 0;
          m.live = { rttMs: Math.round(base + (r() - 0.5) * (mate?.jitter ?? 3) * 3 + spike) };
        }
        push();
      }, 1000);
      push();
    },
    sendLive(ms: number | null) {
      const me = state.members.find((x) => x.id === 'm1');
      if (me) me.live = { rttMs: ms };
    },
  };
  return api;
}
