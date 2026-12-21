// Servers this player found with Find my server (kept on this computer), so Live Monitor and
// other screens can use the real game server IPs instead of cloud stand-ins.
import type { CaptureResult, RegionId } from './types';

export interface FoundServer {
  ip: string;
  regionId: RegionId;
  owner: string | null;
  city: string | null;
  country: string | null;
  rttMs: number | null;
  kind: 'match' | 'region-test';
  guessed: boolean;
  at: string;
}

const KEY = 'mr.found';

export function loadFound(): FoundServer[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(v) ? (v as FoundServer[]) : [];
  } catch {
    return [];
  }
}

export function saveFound(r: CaptureResult): void {
  const at = new Date().toISOString();
  const fresh: FoundServer[] = [];
  if (r.matchServer) {
    const f = r.flows.find((x) => x.remoteIp === r.matchServer!.ip);
    fresh.push({ ip: r.matchServer.ip, regionId: r.matchServer.regionId, owner: r.matchServer.owner, city: r.matchServer.city, country: r.matchServer.country, rttMs: f?.rttMs ?? null, kind: 'match', guessed: false, at });
  }
  for (const s of r.regionServers) {
    fresh.push({ ip: s.server.ip, regionId: s.regionId, owner: s.server.owner, city: s.server.city, country: s.server.country, rttMs: s.rttMs, kind: 'region-test', guessed: s.confidence === 'low', at });
  }
  if (!fresh.length) return;
  const keep = loadFound().filter((o) => !fresh.some((n) => n.ip === o.ip));
  localStorage.setItem(KEY, JSON.stringify([...fresh, ...keep].slice(0, 40)));
}
