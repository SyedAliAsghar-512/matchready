// Realistic mock data for browser previews and Playwright. Example user: PTCL fibre, Lahore,
// plays on Middle East, PC on Ethernet. Server IPs use documentation ranges (RFC 5737).
import type {
  BufferbloatResult, BusyInfo, CheckKind, CheckReport, DnsTiming, Environment, GameServer, Hop, Incident,
  IspInfo, Ipv6Status, Issue, LanDevice, AppNetUse, LatencyStats, Level, LinkInfo, MtuResult, NatInfo,
  ProbeMethod, RegionId, RegionPing, RouteTrace, RouterInfo, ServerPing, Settings, VpnInfo, WifiScan,
  WifiNeighbor, Zone, PhoneTestResult,
} from '../types';
import { statsFromSamples } from '../stats';
import { REGIONS, physicsMinMs } from '../config';

export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** One noisy RTT sample around `median` with `jitter`. */
export function sampleRtt(r: () => number, median: number, jitter: number): number {
  const g = (r() + r() + r() - 1.5) * 1.15; // ~N(0, 0.6)
  const tail = r() < 0.04 ? r() * jitter * 4 : 0;
  return Math.max(0.3, median + g * jitter * 1.6 + tail);
}

export function genStats(
  label: string, target: string, method: ProbeMethod, median: number, jitter: number, lossPct: number,
  count: number, seed: number, opts: { spikeEvery?: number; spikeAdd?: number; minClamp?: number } = {},
): LatencyStats {
  const r = rng(seed);
  const samples: (number | null)[] = [];
  for (let i = 0; i < count; i++) {
    if (r() * 100 < lossPct) {
      samples.push(null);
      continue;
    }
    let v = sampleRtt(r, median, jitter);
    if (opts.spikeEvery && i % opts.spikeEvery === opts.spikeEvery - 1) v += (opts.spikeAdd ?? 60) * (0.8 + r() * 0.4);
    samples.push(Math.round(Math.max(opts.minClamp ?? 0.2, v) * 10) / 10);
  }
  const s = statsFromSamples(samples, { target, label, method, durationMs: count * 30 });
  if (opts.spikeEvery) s.periodicSpike = { periodSec: 10, confidence: 0.86, count: Math.floor(count / opts.spikeEvery) };
  return s;
}

// ---------------------------------------------------------------- base facts
export const USER = { city: 'Lahore', ispId: 'ptcl', brand: 'PTCL', asn: 17557 };
let mockCity: string | null = 'Lahore';
/** The mock follows the city chosen in settings (Karachi shows a sub-20 ms Middle East server). */
export function setMockCity(c: string | null) {
  mockCity = c;
}
export const isKarachi = () => mockCity === 'Karachi';
const NEAR_TEXT = 'Within about 1,400 km (UAE/Oman or Pakistan)';

export function mockLink(kind: LinkInfo['kind'] = 'ethernet'): LinkInfo {
  const wired = kind === 'ethernet';
  return {
    kind,
    interfaceName: wired ? 'en7' : 'en0',
    displayName: wired ? 'USB 10/100/1000 LAN' : 'Wi-Fi',
    connected: kind !== 'none',
    speedMbps: wired ? 1000 : 573,
    duplex: wired ? 'full' : null,
    localIp: wired ? '192.168.1.5' : '192.168.1.9',
    gateway: '192.168.1.1',
    errorsIn: wired ? 0 : null,
    errorsOut: wired ? 0 : null,
    otherInterfaces: [
      { name: wired ? 'en0' : 'en7', kind: wired ? 'wifi' : 'ethernet', up: wired },
      { name: 'bridge100', kind: 'bridge', up: false },
    ],
  };
}

export function mockEnvironment(kind: LinkInfo['kind'], os: Environment['os']): Environment {
  return {
    os,
    osVersion: os === 'macos' ? '15.2' : 'Windows 11 23H2',
    arch: os === 'macos' ? 'x86_64' : 'x86_64',
    appVersion: '1.0.0',
    isAdmin: false,
    hasWifiRadio: true,
    link: mockLink(kind),
  };
}

export function defaultSettings(): Settings {
  return {
    onboarded: false,
    city: null,
    country: 'PK',
    ispOverride: null,
    gameRegion: 'me',
    device: 'android',
    phoneConnection: 'wifi',
    phoneBrand: null,
    shareAnonymous: true,
    hideIpsInReports: true,
    theme: 'dark',
    reduceMotion: false,
    lightMode: false,
    startWithComputer: false,
    minimizeToTray: true,
    defaultCheck: 'full',
    dataSaver: false,
    autoUpdate: true,
    notifications: { spikes: true, incidents: true, eveningCongestion: false, weekly: true, evidence: true },
    advancedEnabled: false,
    installId: 'b7d1c2e4-58a6-4f0e-9a3b-1c2d3e4f5a6b',
    calibration: { me: 2, asia: 3 },
    packageMbps: 50,
    accountId: null,
  };
}

// Region medians for PTCL Lahore, evening.
export const REGION_BASE: Record<RegionId, { ms: number; jitter: number; loss: number; game: number | null; community: number | null }> = {
  me: { ms: 96, jitter: 3.4, loss: 0.2, game: 98, community: 92 },
  asia: { ms: 118, jitter: 4.1, loss: 0, game: 121, community: 115 },
  eu: { ms: 141, jitter: 3.8, loss: 0, game: null, community: 139 },
  krjp: { ms: 186, jitter: 5.2, loss: 0.3, game: null, community: 190 },
  na: { ms: 254, jitter: 6.1, loss: 0.4, game: null, community: null },
  sa: { ms: 338, jitter: 7.4, loss: 0.6, game: null, community: null },
  af: { ms: 262, jitter: 6.6, loss: 0.5, game: null, community: null },
};

// Karachi: the game shows 14 ms to Middle East — below the ~20 ms physics minimum to Riyadh,
// so the server must be much closer (UAE/Oman or inside Pakistan).
const KARACHI: Partial<Record<RegionId, { ms: number; jitter: number; loss: number; game: number | null; community: number | null }>> = {
  me: { ms: 24, jitter: 1.6, loss: 0, game: 14, community: 15 },
  asia: { ms: 104, jitter: 3.8, loss: 0, game: 107, community: 103 },
  eu: { ms: 128, jitter: 3.4, loss: 0, game: null, community: 126 },
};

export function regionPing(id: RegionId, seed: number, drift = 0, count = 20): RegionPing {
  const cfg = REGIONS.find((r) => r.id === id)!;
  const b = (isKarachi() && KARACHI[id]) || REGION_BASE[id];
  const per = cfg.targets.slice(0, 2).map((t, i) =>
    genStats(`${t.city} (${t.provider})`, t.host, 'tcp', b.ms + drift + (i ? 4 + (seed % 5) : 0), b.jitter, b.loss, count, seed + i * 7),
  );
  const best = [...per].sort((a, c) => (a.medianMs ?? 999) - (c.medianMs ?? 999))[0] ?? null;
  const calib = isKarachi() && id === 'me' ? -10 : id === 'me' ? 2 : id === 'asia' ? 3 : 0;
  const physics = physicsMinMs(mockCity ?? USER.city, id);
  const closer = b.game != null && physics != null && b.game < physics;
  const level: Level = best?.medianMs == null ? 'info' : best.medianMs < 60 ? 'good' : best.medianMs <= 100 ? 'okay' : 'bad';
  return {
    regionId: id,
    name: cfg.name,
    likelyCity: closer ? NEAR_TEXT : cfg.likelyCity,
    estimate: best,
    perTarget: per,
    calibratedMs: best?.medianMs != null ? Math.round(best.medianMs + calib) : null,
    gameMs: b.game,
    gameMsAt: b.game ? new Date(Date.now() - 2 * 3600_000).toISOString() : null,
    communityMedianMs: b.community,
    physicsMinMs: physics,
    level,
  };
}

// ---------------------------------------------------------------- servers
const S = (
  ip: string, regionId: RegionId, kind: GameServer['kind'], owner: string, asn: number, city: string, country: string,
  reports: number, mode: GameServer['mode'], hoursAgo: number, confidence: GameServer['confidence'] = 'high',
): GameServer => ({
  ip, regionId, kind, owner, asn, city, country,
  verified: reports >= 3, reports, mode, confidence,
  lastSeen: new Date(Date.now() - hoursAgo * 3600_000).toISOString(),
  status: hoursAgo > 14 * 24 ? 'stale' : reports < 3 ? 'new' : 'active',
});

export const SERVERS: GameServer[] = [
  S('203.0.113.24', 'me', 'match', 'Tencent Cloud', 132203, 'Riyadh', 'SA', 41, 'tdm', 0.4),
  S('203.0.113.57', 'me', 'match', 'Tencent Cloud', 132203, 'Riyadh', 'SA', 18, 'classic', 2),
  S('203.0.113.9', 'me', 'region-test', 'Tencent Cloud', 132203, 'Riyadh', 'SA', 63, 'unknown', 0.2),
  S('198.51.100.140', 'me', 'match', 'AWS', 16509, 'UAE', 'AE', 7, 'tdm', 9),
  S('198.51.100.18', 'me', 'match', 'Omantel', 28885, 'Muscat', 'OM', 2, 'arena', 30, 'medium'),
  S('203.0.113.88', 'asia', 'match', 'Tencent Cloud', 132203, 'Singapore', 'SG', 22, 'classic', 1),
  S('203.0.113.91', 'asia', 'region-test', 'Tencent Cloud', 132203, 'Singapore', 'SG', 35, 'unknown', 0.5),
  S('198.51.100.77', 'asia', 'match', 'AWS', 16509, 'Mumbai', 'IN', 3, 'tdm', 52, 'medium'),
  S('203.0.113.130', 'eu', 'match', 'Tencent Cloud', 132203, 'Frankfurt', 'DE', 12, 'classic', 5),
  S('203.0.113.133', 'eu', 'region-test', 'Tencent Cloud', 132203, 'Frankfurt', 'DE', 19, 'unknown', 3),
  S('198.51.100.201', 'eu', 'match', 'Google Cloud', 15169, 'London', 'GB', 1, 'tdm', 400, 'low'),
  S('203.0.113.170', 'krjp', 'region-test', 'Tencent Cloud', 132203, 'Seoul', 'KR', 6, 'unknown', 20),
];

/** Karachi players land on a Middle East match server in Dubai: 14 ms in the game (see nearRoute). */
export const NEAR_ME_SERVER: GameServer = S('203.0.113.31', 'me', 'match', 'Tencent Cloud', 132203, 'Dubai', 'AE', 9, 'tdm', 1.5);

const SERVER_MS: Record<string, number> = {
  '203.0.113.31': 14, '203.0.113.24': 94, '203.0.113.57': 101, '203.0.113.9': 96, '198.51.100.140': 88, '198.51.100.18': 79,
  '203.0.113.88': 117, '203.0.113.91': 119, '198.51.100.77': 72, '203.0.113.130': 142, '203.0.113.133': 140,
  '198.51.100.201': 151, '203.0.113.170': 188,
};

export function serverPings(seed: number, regionId?: RegionId): ServerPing[] {
  const all = isKarachi() ? [...SERVERS, NEAR_ME_SERVER] : SERVERS;
  return all.filter((s) => !regionId || s.regionId === regionId).map((server, i) => {
    const base = SERVER_MS[server.ip] ?? 120;
    const answers = server.kind === 'match' ? i % 3 !== 1 : true;
    return {
      server,
      stats: genStats(server.city ?? server.ip, server.ip, answers ? 'icmp' : 'tcp', base, base < 30 ? 1.4 : 3 + (i % 3), i === 3 ? 0.4 : 0, 15, seed + i * 13),
      answersPing: answers,
      viaHopIp: answers ? null : '203.0.113.1',
      communityMedianMs: server.status === 'stale' ? null : base - 3 + (i % 4),
    };
  });
}

// ---------------------------------------------------------------- route
function hop(ttl: number, ip: string | null, host: string | null, asn: number | null, asnName: string | null, city: string | null,
  country: string | null, zone: Zone, label: string, med: number, jitter: number, loss: number, seed: number,
  carries = true, starts = false): Hop {
  return {
    ttl, ip, host, asn, asnName, city, country, zone, label,
    stats: genStats(label, ip ?? '*', 'icmp', med, jitter, loss, 20, seed),
    lossCarriesForward: carries, delayStartsHere: starts,
  };
}

function nearRoute(seed: number): RouteTrace {
  const hops: Hop[] = [
    hop(1, '192.168.1.1', 'router.home', null, null, null, null, 'router', 'Your router', 0.9, 0.3, 0, seed + 1),
    hop(2, '10.21.255.1', null, 17557, 'PTCL', 'Karachi', 'PK', 'isp', "PTCL's local network", 4.1, 0.8, 0, seed + 2),
    hop(3, '198.51.100.41', 'khi-core-2.ptcl.example', 17557, 'PTCL', 'Karachi', 'PK', 'isp', 'PTCL backbone', 6.0, 1.0, 0, seed + 3),
    hop(4, '198.51.100.62', 'khi-intl-1.ptcl.example', 17557, 'PTCL', 'Karachi', 'PK', 'international', 'International link', 9.2, 1.1, 0, seed + 4),
    hop(5, '203.0.113.31', null, 132203, 'Tencent Cloud', 'Dubai', 'AE', 'server', 'Game data center', 14.2, 1.3, 0, seed + 5),
  ];
  return { target: '203.0.113.31', targetLabel: 'Middle East (near server)', hops, reached: true, problemHop: null, detour: null, startedAt: new Date().toISOString() };
}

export function routeTo(regionId: RegionId, seed: number): RouteTrace {
  if (isKarachi() && regionId === 'me') return nearRoute(seed);
  const target = regionId === 'me' ? '203.0.113.9' : regionId === 'asia' ? '203.0.113.91' : '203.0.113.133';
  const label = regionId === 'me' ? 'Riyadh (Tencent Cloud)' : regionId === 'asia' ? 'Singapore (Tencent Cloud)' : 'Frankfurt (Tencent Cloud)';
  const end = REGION_BASE[regionId].ms;
  const hops: Hop[] = [
    hop(1, '192.168.1.1', 'router.home', null, null, null, null, 'router', 'Your router', 0.9, 0.3, 0, seed + 1),
    hop(2, '10.13.255.1', null, 17557, 'PTCL', 'Lahore', 'PK', 'isp', "PTCL's local network", 6.2, 1.1, 0, seed + 2),
    hop(3, '198.51.100.33', 'lhr-agg-1.ptcl.example', 17557, 'PTCL', 'Lahore', 'PK', 'isp', 'PTCL backbone', 9.1, 1.4, 0, seed + 3),
    hop(4, '198.51.100.41', 'khi-core-2.ptcl.example', 17557, 'PTCL', 'Karachi', 'PK', 'isp', 'PTCL backbone', 21.4, 2.0, 35, seed + 4, false),
    hop(5, '198.51.100.62', 'khi-intl-1.ptcl.example', 17557, 'PTCL', 'Karachi', 'PK', 'international', 'International link', 24.0, 2.2, 0, seed + 5),
    hop(6, '203.0.113.201', 'mrs-ix.example', 3356, 'Lumen', 'Marseille', 'FR', 'international', 'International link', end - 9, 3.1, 0, seed + 6, true, regionId === 'me'),
    hop(7, null, null, null, null, null, null, 'international', 'No reply (normal)', 0, 0, 100, seed + 7, false),
    hop(8, target, null, 132203, 'Tencent Cloud', regionId === 'me' ? 'Riyadh' : regionId === 'asia' ? 'Singapore' : 'Frankfurt',
      regionId === 'me' ? 'SA' : regionId === 'asia' ? 'SG' : 'DE', 'server', 'Game data center', end, 3.4, 0.2, seed + 8),
  ];
  hops[6].stats = { ...hops[6].stats, medianMs: null, minMs: null, maxMs: null, meanMs: null, p95Ms: null, jitterMs: null, received: 0, lossPct: 100 };
  return {
    target, targetLabel: label, hops, reached: true,
    problemHop: regionId === 'me' ? 6 : null,
    detour: regionId === 'me' ? { via: 'Marseille', extraMs: 38 } : null,
    startedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------- network
export const NAT: NatInfo = {
  localIp: '192.168.1.5', gatewayIp: '192.168.1.1', wanIp: '100.72.18.44', publicIp: '198.51.100.23', publicIpv6: null,
  cgnat: 'yes', doubleNat: false, upnp: true, natType: 'moderate', mapping: 'address-dependent',
};
export const ISP: IspInfo = {
  asn: 17557, asName: 'PKTELECOM-AS-PK Pakistan Telecommunication Company Limited', id: 'ptcl', brand: 'PTCL', mobile: false,
  city: 'Lahore', contacts: [{ kind: 'phone', value: '1218', verified: true, note: 'PTCL helpline' }],
};
export const DNS: DnsTiming[] = [
  { resolver: '192.168.1.1', label: 'Your router (PTCL DNS)', medianMs: 34, ok: true },
  { resolver: '1.1.1.1', label: 'Cloudflare', medianMs: 29, ok: true },
  { resolver: '8.8.8.8', label: 'Google', medianMs: 31, ok: true },
];
export const IPV6: Ipv6Status = { status: 'not-provided', address: null };
export const MTU: MtuResult = { pathMtu: 1492, ok: true, note: 'Normal for PPPoE fibre. No action needed.' };
export const VPN: VpnInfo = { active: false, name: null, addedMsEstimate: null };
export const ROUTER: RouterInfo = {
  reachable: true, manufacturer: 'Huawei', model: 'HG8245H', friendlyName: 'EchoLife HG8245H', guideId: 'huawei-hg8245h',
  adminUrl: 'http://192.168.1.1', uptimeSec: 3 * 86400 + 4 * 3600 + 12 * 60, bytesIn: 48_211_000_000, bytesOut: 6_120_000_000,
};
export const BUSY: BusyInfo = {
  method: 'upnp-counters', downMbps: 3.2, upMbps: 0.4, busy: false,
  note: 'Other devices are using about 3 Mbps right now. That is light.',
};

export const LAN: LanDevice[] = [
  { ip: '192.168.1.1', mac: '48:7B:6B:2A:10:01', vendor: 'Huawei', hostname: 'router', kind: 'router', isThisPc: false, isRouter: true },
  { ip: '192.168.1.5', mac: 'A4:83:E7:11:22:33', vendor: 'Apple', hostname: 'this-mac', kind: 'computer', isThisPc: true, isRouter: false },
  { ip: '192.168.1.7', mac: '5C:E8:83:4F:A2:91', vendor: 'Xiaomi', hostname: 'Redmi-Note-13', kind: 'phone', isThisPc: false, isRouter: false },
  { ip: '192.168.1.11', mac: 'F0:5C:77:0B:3D:12', vendor: 'Samsung', hostname: 'Galaxy-A54', kind: 'phone', isThisPc: false, isRouter: false },
  { ip: '192.168.1.14', mac: '00:E0:4C:71:9C:5E', vendor: 'Realtek', hostname: null, kind: 'unknown', isThisPc: false, isRouter: false },
  { ip: '192.168.1.20', mac: '7C:1C:4E:88:20:AB', vendor: 'LG Electronics', hostname: 'LGwebOSTV', kind: 'tv', isThisPc: false, isRouter: false },
  { ip: '192.168.1.23', mac: '2C:F4:32:91:7E:06', vendor: 'Espressif', hostname: null, kind: 'iot', isThisPc: false, isRouter: false },
];

export const PC_APPS: AppNetUse[] = [
  { name: 'Steam', pid: 4120, connections: 14, note: 'Downloading an update', settingsHint: 'Steam → Settings → Downloads → "Only auto-update games between"' },
  { name: 'OneDrive', pid: 2288, connections: 3, note: 'Syncing files', settingsHint: 'Click the OneDrive cloud icon → Pause syncing → 2 hours' },
  { name: 'Google Chrome', pid: 911, connections: 22, note: null, settingsHint: null },
  { name: 'Discord', pid: 1402, connections: 5, note: null, settingsHint: null },
];

// ---------------------------------------------------------------- wifi
export function wifiScan(locationAllowed: boolean): WifiScan {
  const n = (ssid: string, bssid: string, rssi: number, ch: number, band: WifiNeighbor['band'], w: number, sec: string, cur = false): WifiNeighbor => ({
    ssid: locationAllowed ? ssid : null, bssid: locationAllowed ? bssid : null, rssiDbm: rssi, channel: ch, band, widthMhz: w, security: sec, isCurrent: cur,
  });
  const neighbors: WifiNeighbor[] = [
    n('PTCL-BB-4F21', 'aa:01', -48, 6, '2.4', 20, 'WPA2-AES', true),
    n('StormFiber-2.4G', 'aa:02', -61, 6, '2.4', 20, 'WPA2-AES'),
    n('Ali Home', 'aa:03', -66, 1, '2.4', 20, 'WPA2-AES'),
    n('TP-Link_8C2A', 'aa:04', -72, 4, '2.4', 40, 'WPA-TKIP'),
    n('Nayatel-Hamza', 'aa:05', -78, 11, '2.4', 20, 'WPA2-AES'),
    n('DIRECT-7B-HP', 'aa:06', -81, 6, '2.4', 20, 'WPA2-AES'),
    n('Zong 4G MBB', 'aa:07', -84, 9, '2.4', 20, 'WPA2-AES'),
    n('PTCL-BB-4F21-5G', 'aa:08', -55, 149, '5', 80, 'WPA2-AES'),
    n('Khan_5G', 'aa:09', -74, 36, '5', 80, 'WPA3'),
    n('Office-5', 'aa:10', -80, 44, '5', 40, 'WPA2-AES'),
  ];
  return {
    info: {
      locationAllowed, ssid: locationAllowed ? 'PTCL-BB-4F21' : null, bssid: locationAllowed ? '48:7b:6b:2a:10:02' : null,
      rssiDbm: -48, noiseDbm: -90, snrDb: 42, channel: 6, band: '2.4', widthMhz: 20, txRateMbps: 144,
      security: 'WPA2-AES', phyMode: '802.11n',
    },
    neighbors,
    channel: {
      band: '2.4', channel: 6, sameChannel: 2, overlapping: 2, congestionScore: 58, level: 'okay',
      bestChannels: [{ band: '2.4', channel: 1, score: 22 }, { band: '5', channel: 149, score: 8 }, { band: '5', channel: 157, score: 6 }],
      dfs: false, weakSecurity: false,
      note: 'Two strong networks share channel 6 with you. Your router also has a 5 GHz network that is much quieter.',
    },
    error: locationAllowed ? null : 'location-denied',
  };
}

// ---------------------------------------------------------------- incidents
export const INCIDENT: Incident = {
  id: 'inc-smw4-2026-12',
  kind: 'cable',
  status: 'active',
  title: 'SMW-4 cable repair: slower international internet on PTCL',
  detail: 'A repair ship is working on the SMW-4 submarine cable. PTCL users see about 25–40 ms extra to Europe and the Middle East in the evening.',
  isps: ['ptcl'],
  regions: ['me', 'eu'],
  startedAt: new Date(Date.now() - 26 * 3600_000).toISOString(),
  resolvedAt: null,
  sources: [
    { title: 'Internet slowdown expected as SMW-4 repair begins', url: 'https://propakistani.pk/', publisher: 'ProPakistani' },
    { title: 'PTA statement on international bandwidth', url: 'https://www.dawn.com/', publisher: 'Dawn' },
  ],
  addedMsEstimate: 30,
};

// ---------------------------------------------------------------- full report
export function makeReport(kind: CheckKind, opts: { seed?: number; id?: string; startedAt?: string; worse?: number; linkKind?: LinkInfo['kind'] } = {}): CheckReport {
  const seed = opts.seed ?? 42;
  const worse = opts.worse ?? 0;
  const started = opts.startedAt ? new Date(opts.startedAt) : new Date(Date.now() - (kind === 'quick' ? 20 : kind === 'full' ? 120 : 600) * 1000);
  const full = kind !== 'quick';
  const link = mockLink(opts.linkKind ?? 'ethernet');
  const router = genStats('Your router', '192.168.1.1', 'icmp', 0.8, 0.2, 0, 100, seed + 11);
  const firstHop = genStats("PTCL's local network", '10.13.255.1', 'icmp', 6.4, 1.1, 0, 100, seed + 12);
  const internet = genStats('Cloudflare', '1.1.1.1', 'icmp', 28 + worse * 0.4, 3.1 + worse * 0.12, worse > 30 ? 1.4 : 0.3, 300, seed + 13);
  const regionIds: RegionId[] = kind === 'deep' ? ['me', 'asia', 'eu', 'krjp', 'na', 'sa', 'af'] : ['me', 'asia', 'eu', 'krjp'];
  const regions = regionIds.map((id, i) => regionPing(id, seed + 100 + i * 17, worse));
  const bufferbloat: BufferbloatResult | null = full
    ? {
        idle: genStats('Idle', '1.1.1.1', 'icmp', 28, 2.6, 0, 40, seed + 20),
        download: { mbps: 46.2, loaded: genStats('While downloading', '1.1.1.1', 'icmp', 113, 18, 0.5, 60, seed + 21), addedMs: 85, routerAddedMs: 71 },
        upload: { mbps: 9.4, loaded: genStats('While uploading', '1.1.1.1', 'icmp', 168, 24, 0.8, 60, seed + 22), addedMs: 140, routerAddedMs: 122 },
        grade: 'C', where: 'home', bytesUsed: 58_400_000,
      }
    : null;
  const issues: Issue[] = [];
  const near = isKarachi();
  if (full && !near) {
    issues.push({
      id: 'route-detour', severity: 'warning', zone: 'international',
      title: 'Your route to the Middle East goes through Marseille',
      detail: 'PTCL sends your game traffic to France and back. That adds about 38 ms you should not have.',
      fixId: 'isp-report-routing', technical: { via: 'Marseille', extraMs: 38, problemHop: 6 },
    });
  }
  if (full) {
    issues.push({
      id: 'bufferbloat-home', severity: 'warning', zone: 'router',
      title: 'Ping jumps when someone downloads',
      detail: 'Under load your router queues packets and ping rises by 85–140 ms. A download on any device will lag your match.',
      fixId: 'bufferbloat-fix', technical: { grade: 'C', downloadAddedMs: 85, uploadAddedMs: 140, routerAddedMs: 71 },
    });
    issues.push({
      id: 'cgnat', severity: 'note', zone: 'isp',
      title: 'You are behind CGNAT',
      detail: 'PTCL shares one public IP between many homes. This does not raise PUBG MOBILE ping.',
      fixId: 'cgnat-info', technical: { wanIp: '100.72.18.44' },
    });
  }
  if (kind === 'deep') {
    issues.unshift({
      id: 'incident-active', severity: 'warning', zone: 'international',
      title: 'SMW-4 cable repair is slowing PTCL tonight',
      detail: 'Expect about 30 ms extra to the Middle East until the repair finishes. This is not your setup.',
      fixId: 'incident', technical: { incident: INCIDENT.id },
    });
  }
  if (worse > 30) {
    issues.unshift({
      id: 'loss-high', severity: 'critical', zone: 'isp',
      title: 'Your internet is dropping packets',
      detail: `${internet.lossPct}% of test packets never came back. Above 1% you will see rubber-banding.`,
      fixId: 'isp-report', technical: { lossPct: internet.lossPct, longestBurst: internet.longestLossBurst },
    });
  }
  if (!issues.length) {
    issues.push({ id: 'all-good', severity: 'good', zone: 'server', title: 'Nothing is holding you back', detail: 'Your PC, router and PTCL all look healthy right now.', fixId: null, technical: {} });
  }
  const zones: Record<Zone, Level> = {
    phone: 'info', wifi: full ? 'good' : 'info', pc: 'good', router: full ? 'okay' : 'good', isp: worse > 30 ? 'bad' : 'good',
    international: full && !near ? 'okay' : 'good', server: 'good',
  };
  const baseScore = kind === 'quick' ? 89 : kind === 'full' ? 71 : 66;
  const score = Math.max(12, Math.min(100, Math.round(baseScore - worse * 0.9)));
  const verdict = score >= 80 ? 'ready' : score >= 50 ? 'playable' : 'not-recommended';
  const finished = new Date(started.getTime() + (kind === 'quick' ? 20 : kind === 'full' ? 118 : 590) * 1000);
  const phone: PhoneTestResult | null = null;
  return {
    id: opts.id ?? `chk-${seed}`,
    kind, appVersion: '1.0.0', os: 'macOS 15.2',
    startedAt: started.toISOString(), finishedAt: finished.toISOString(),
    score, verdict, zones, link, router, firstHop, internet, regions,
    servers: full ? serverPings(seed, 'me').slice(0, 3) : [],
    bufferbloat,
    route: full ? routeTo('me', seed + 50) : null,
    wifi: full ? wifiScan(true) : null,
    nat: full ? NAT : null, isp: ISP, dns: full ? DNS : null, ipv6: full ? IPV6 : null, mtu: full ? MTU : null, vpn: VPN,
    routerInfo: ROUTER, busy: full ? BUSY : null, phone,
    incident: kind === 'deep' ? INCIDENT : null,
    issues,
  };
}

export function phoneResult(mode: 'test' | 'spike-hunter' | 'room', ethernet: boolean, room: string | null, seed: number): PhoneTestResult {
  const spikes = !ethernet && mode !== 'room';
  const base = ethernet ? 1.6 : room === 'Bedroom' ? 14 : room === 'Roof' ? 31 : 6.8;
  const toPc = genStats('Phone to PC', '192.168.1.7', 'ws', base, ethernet ? 0.4 : 3.6, ethernet ? 0 : 0.6, 120, seed,
    spikes ? { spikeEvery: 33, spikeAdd: 90 } : {});
  return {
    device: 'Android phone (Redmi Note 13)',
    connection: ethernet ? 'ethernet' : 'wifi',
    room,
    toPc,
    underLoad: mode === 'test' ? genStats('Phone to PC under load', '192.168.1.7', 'ws', base + 22, 9, 1.1, 60, seed + 1) : null,
    spikeHunter: mode === 'spike-hunter' ? toPc : null,
    addedByWifiMs: ethernet ? 0.4 : Math.round((base - 0.8) * 10) / 10,
    verdict: ethernet ? 'good' : spikes ? 'bad' : base > 20 ? 'bad' : base > 10 ? 'okay' : 'good',
  };
}
