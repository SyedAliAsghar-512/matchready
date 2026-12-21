// Browser-only mock of every Tauri command and event in shared/contracts/commands.md.
// Loaded lazily by api.ts when not running inside Tauri. Timings are compressed so a Full
// check takes ~12 s, but the shapes, stage order and event cadence match the real engine.
import QRCode from 'qrcode';
import type {
  CaptureResult, CheckKind, CheckOptions, CheckReport, ConnectionSetup, Environment, GamePingReading, GameServer, LiveSample,
  RegionId, Settings, StageId, CapturedFlow,
} from '../types';
import type { CaptureMode, HistoryItem, PhoneMode, ReportOptions } from '../extra-types';
import {
  BUSY, DNS, IPV6, ISP, LAN, MTU, NAT, NEAR_ME_SERVER, PC_APPS, REGION_BASE, ROUTER, SERVERS, VPN, defaultSettings, genStats,
  hashSeed, isKarachi, makeReport, mockEnvironment, phoneResult, regionPing, rng, routeTo, sampleRtt, serverPings, setMockCity, wifiScan,
} from './data';
import { statsFromSamples } from '../stats';
import { buildWhatsappText } from '../report';

// ---------------------------------------------------------------- event bus
type Handler = (payload: unknown) => void;
const handlers = new Map<string, Set<Handler>>();
export const bus = {
  on(name: string, h: Handler): () => void {
    if (!handlers.has(name)) handlers.set(name, new Set());
    handlers.get(name)!.add(h);
    return () => handlers.get(name)?.delete(h);
  },
  emit(name: string, payload: unknown) {
    handlers.get(name)?.forEach((h) => {
      try {
        h(payload);
      } catch (e) {
        console.error(e);
      }
    });
  },
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const params = new URLSearchParams(typeof location !== 'undefined' ? location.search : '');

// ---------------------------------------------------------------- persisted mock state
const SETTINGS_KEY = 'mr.mock.settings';
const HISTORY_KEY = 'mr.mock.history';

function loadSettings(): Settings {
  try {
    const s = localStorage.getItem(SETTINGS_KEY);
    if (s) return { ...defaultSettings(), ...JSON.parse(s) };
  } catch {
    /* ignore */
  }
  return defaultSettings();
}
let settings = loadSettings();
setMockCity(settings.city);
function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  setMockCity(settings.city);
}

function seedHistory(): HistoryItem[] {
  const r = rng(7);
  const out: HistoryItem[] = [];
  const now = Date.now();
  for (let d = 27; d >= 0; d--) {
    const perDay = d % 3 === 0 ? 4 : 3;
    for (let k = 0; k < perDay; k++) {
      const hour = [8, 10, 11, 13, 14, 16, 17, 19, 20, 21, 21, 22, 22, 23, 0][Math.floor(r() * 15)];
      const t = new Date(now - d * 86400_000);
      t.setHours(hour, Math.floor(r() * 60), 0, 0);
      if (t.getTime() > now - 3600_000) continue;
      const evening = hour >= 20 || hour === 0 ? 1 : hour >= 17 ? 0.5 : 0;
      const weekend = [0, 6].includes(t.getDay()) ? 1 : 0;
      const improved = d < 8 ? 8 : 0; // user fixed bufferbloat 8 days ago
      const score = Math.round(Math.min(97, Math.max(28, 74 - evening * 18 - weekend * 6 + improved + (r() - 0.5) * 16)));
      const kind: CheckKind = r() < 0.55 ? 'quick' : r() < 0.9 ? 'full' : 'deep';
      out.push({
        id: `h-${d}-${k}`, kind, startedAt: t.toISOString(), score,
        verdict: score >= 80 ? 'ready' : score >= 50 ? 'playable' : 'not-recommended', ispBrand: 'PTCL',
      });
    }
  }
  return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
function loadHistory(): HistoryItem[] {
  try {
    const s = localStorage.getItem(HISTORY_KEY);
    if (s) return JSON.parse(s);
  } catch {
    /* ignore */
  }
  return seedHistory();
}
let history = loadHistory();
const reports = new Map<string, CheckReport>();
function saveHistory() {
  localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, 200)));
}

function reportFor(id: string): CheckReport {
  const cached = reports.get(id);
  if (cached) return cached;
  const item = history.find((h) => h.id === id);
  if (!item) throw { code: 'not-found', message: 'That check is no longer in your history.' };
  const base = item.kind === 'quick' ? 89 : item.kind === 'full' ? 71 : 66;
  const r = makeReport(item.kind, { id, seed: hashSeed(id), startedAt: item.startedAt, worse: Math.max(0, (base - item.score) / 0.9) });
  r.score = item.score;
  r.verdict = item.verdict;
  reports.set(id, r);
  return r;
}

// ---------------------------------------------------------------- environment
let envPolls = 0;
function environment(): Environment {
  envPolls++;
  const os: Environment['os'] = params.get('os') === 'windows' ? 'windows' : params.get('os') === 'macos' ? 'macos'
    : /Win/i.test(navigator.platform) ? 'windows' : 'macos';
  let kind: 'ethernet' | 'wifi' = 'ethernet';
  if (params.get('link') === 'wifi') kind = 'wifi';
  else if (!settings.onboarded && envPolls < 5) kind = 'wifi'; // cable gets "plugged in" during onboarding
  return mockEnvironment(kind, os);
}

// ---------------------------------------------------------------- check runner
interface StagePlan { id: StageId; ms: number; message: string; series?: { name: string; median: number; jitter: number }[] }
function plan(kind: CheckKind, o: CheckOptions): StagePlan[] {
  const k = kind === 'quick' ? 0.45 : kind === 'deep' ? 1.7 : 1;
  const st: StagePlan[] = [
    { id: 'link', ms: 600, message: 'Checking the cable: 1 Gbps, full duplex' },
    { id: 'router', ms: 1000 * k, message: 'Pinging your router 100 times', series: [{ name: 'router', median: 0.8, jitter: 0.25 }] },
    { id: 'stability', ms: 3000 * k, message: kind === 'quick' ? 'Sending 100 test packets to Cloudflare' : 'Sending 300 test packets to Cloudflare', series: [{ name: 'internet', median: 28, jitter: 3 }] },
    { id: 'servers', ms: 2000 * k, message: 'Measuring Middle East, Asia, Europe and KRJP', series: (o.regionIds.length ? o.regionIds : ['me', 'asia', 'eu', 'krjp']).slice(0, 4).map((r) => ({ name: r, median: REGION_BASE[r as RegionId].ms, jitter: REGION_BASE[r as RegionId].jitter })) },
  ];
  if (kind !== 'quick' && o.includeLoad) {
    st.push({ id: 'load', ms: 2600 * k, message: 'Loading your line to see if ping rises', series: [
      { name: 'load-idle', median: 28, jitter: 2.5 }, { name: 'load-down', median: 113, jitter: 18 }, { name: 'load-up', median: 168, jitter: 24 }] });
  }
  if (kind !== 'quick' && o.includeRoute) st.push({ id: 'route', ms: 1400 * k, message: 'Tracing the route to Riyadh', series: [{ name: 'me', median: 96, jitter: 3.4 }] });
  if (kind !== 'quick') st.push({ id: 'network', ms: 800, message: 'Checking NAT, DNS, IPv6 and MTU' });
  if (kind !== 'quick' && o.includeWifi) st.push({ id: 'wifi', ms: 600, message: 'Scanning nearby Wi-Fi networks' });
  return st;
}

const running = new Map<string, { cancelled: boolean }>();
async function runCheck(checkId: string, o: CheckOptions) {
  const ctl = running.get(checkId)!;
  const stages = plan(o.kind, o);
  const total = stages.reduce((a, s) => a + s.ms, 0);
  const r = rng(hashSeed(checkId));
  const t0 = performance.now();
  let elapsed = 0;
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i];
    const stageStart = performance.now();
    let lastProgress = 0;
    bus.emit('check://progress', { checkId, stage: s.id, stageIndex: i, stageCount: stages.length, message: s.message, pct: Math.round((elapsed / total) * 100) });
    while (performance.now() - stageStart < s.ms) {
      if (ctl.cancelled) return;
      const into = performance.now() - stageStart;
      if (s.series) {
        const which = s.series[Math.min(s.series.length - 1, Math.floor((into / s.ms) * s.series.length))];
        const lost = which.name === 'internet' && r() < 0.003;
        let v: number | null = lost ? null : sampleRtt(r, which.median, which.jitter);
        if (v != null && which.name === 'internet' && r() < 0.012) v += 40 + r() * 30;
        const sample: LiveSample = { series: which.name, t: Math.round(performance.now() - t0), rttMs: v == null ? null : Math.round(v * 10) / 10 };
        bus.emit('check://sample', sample);
        if (s.id === 'load') {
          const phase = which.name === 'load-idle' ? 'Measuring idle ping' : which.name === 'load-down' ? 'Downloading at full speed — watching ping' : 'Uploading at full speed — watching ping';
          if (into - lastProgress > 250) {
            lastProgress = into;
            bus.emit('check://progress', { checkId, stage: s.id, stageIndex: i, stageCount: stages.length, message: phase, pct: Math.round(((elapsed + into) / total) * 100) });
          }
          await sleep(40);
          continue;
        }
      }
      if (into - lastProgress > 250) {
        lastProgress = into;
        bus.emit('check://progress', { checkId, stage: s.id, stageIndex: i, stageCount: stages.length, message: s.message, pct: Math.round(((elapsed + into) / total) * 100) });
      }
      await sleep(40);
    }
    elapsed += s.ms;
  }
  if (ctl.cancelled) return;
  const report = makeReport(o.kind, { id: checkId, seed: hashSeed(checkId) % 1000 });
  report.startedAt = new Date(Date.now() - total).toISOString();
  report.finishedAt = new Date().toISOString();
  reports.set(checkId, report);
  history.unshift({ id: checkId, kind: o.kind, startedAt: report.startedAt, score: report.score, verdict: report.verdict, ispBrand: 'PTCL' });
  saveHistory();
  bus.emit('check://progress', { checkId, stage: 'done', stageIndex: stages.length, stageCount: stages.length, message: 'Done', pct: 100 });
  bus.emit('check://done', report);
  running.delete(checkId);
}

// ---------------------------------------------------------------- monitor
const monitors = new Map<string, { timer: number; samples: (number | null)[]; target: string; label: string }>();
function startMonitor(targetIp: string, label: string) {
  const id = `mon-${Math.random().toString(36).slice(2, 8)}`;
  const r = rng(hashSeed(id));
  const base = targetIp.startsWith('203.0.113.24') ? 94 : 96;
  const samples: (number | null)[] = [];
  const t0 = performance.now();
  const timer = window.setInterval(() => {
    const n = samples.length;
    let v: number | null = sampleRtt(r, base, 3);
    if (n % 37 > 33) v += 55 + r() * 60; // a short spike burst every ~37 s
    if (r() < 0.006) v = null;
    const rounded = v == null ? null : Math.round(v);
    samples.push(rounded);
    bus.emit('monitor://sample', { series: id, t: Math.round(performance.now() - t0), rttMs: rounded });
  }, 1000);
  monitors.set(id, { timer, samples, target: targetIp, label });
  return { monitorId: id };
}

// ---------------------------------------------------------------- phone
let phoneTimers: number[] = [];
function clearPhone() {
  phoneTimers.forEach((t) => clearTimeout(t));
  phoneTimers = [];
}
async function phoneStart(mode: PhoneMode) {
  clearPhone();
  const token = Math.random().toString(36).slice(2, 10);
  const url = `http://192.168.1.5:47321/p/${token}`;
  const qrSvg = await QRCode.toString(url, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#0d0f14', light: '#ffffff' } });
  const later = (ms: number, f: () => void) => phoneTimers.push(window.setTimeout(f, ms));
  const ethernet = settings.phoneConnection === 'ethernet';
  later(2600, () => bus.emit('phone://joined', { device: 'Android phone (Redmi Note 13)' }));
  if (mode === 'upload-screenshot') {
    later(5200, () => bus.emit('phone://screenshot', mockReading('ocr-phone')));
  } else if (mode === 'upload-capture') {
    // Phone opens the page → picks the PCAPdroid file → it arrives → analysed. ?capturefail=1 sends a bad file.
    const fail = params.has('capturefail');
    later(5400, () => bus.emit('phone://capture-received', { bytes: 2_418_176, mode: 'match' }));
    later(7600, () => fail
      ? bus.emit('phone://error', { code: 'capture-format', message: CAPTURE_FORMAT_MSG })
      : bus.emit('phone://capture', captureResult({ mode: 'match', setup: 'phone-capture', iface: 'phone', secs: 186 })));
  } else {
    const rooms = mode === 'room' ? ['Desk', 'Bedroom', 'Roof'] : [null];
    const perRun = mode === 'spike-hunter' ? 12000 : 7000;
    rooms.forEach((room, ri) => {
      const start = 3200 + ri * (perRun + 2500);
      const r = rng(hashSeed(token) + ri);
      const res = phoneResult(mode === 'room' ? 'room' : mode, ethernet, room, hashSeed(token) + ri);
      const base = res.toPc.medianMs ?? 6;
      const jitter = res.toPc.jitterMs ?? 2;
      const hz = mode === 'spike-hunter' ? 10 : 5;
      const count = Math.floor((perRun / 1000) * hz);
      for (let i = 0; i < count; i++) {
        later(start + (i * 1000) / hz, () => {
          let v = sampleRtt(r, base, jitter);
          if (!ethernet && mode !== 'room' && i % 20 === 19) v += 70 + r() * 40; // Wi-Fi scan spike every "10 s"
          bus.emit('phone://sample', { series: room ?? 'phone', t: Math.round((i * 1000) / hz), rttMs: Math.round(v * 10) / 10 });
        });
      }
      later(start + perRun + 200, () => bus.emit('phone://done', res));
    });
  }
  return { url, qrSvg, token, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), localIp: '192.168.1.5' };
}

function mockReading(source: GamePingReading['source']): GamePingReading {
  const k = isKarachi();
  const me = k ? 14 : 98;
  const asia = k ? 107 : 121;
  const eu = k ? 131 : 143;
  return {
    source, at: new Date().toISOString(),
    regions: [
      { regionId: 'me', ms: me, rawLabel: 'Middle East' }, { regionId: 'asia', ms: asia, rawLabel: 'Asia' },
      { regionId: 'eu', ms: eu, rawLabel: 'Europe' }, { regionId: 'krjp', ms: k ? 181 : 192, rawLabel: 'KRJP' },
      { regionId: 'na', ms: null, rawLabel: 'North America' },
    ],
    rawText: `Middle East ${me}ms\nAsia ${asia}ms\nEurope ${eu}ms\nKRJP ${k ? 181 : 192}ms\nNorth America --`,
  };
}

// ---------------------------------------------------------------- capture
interface CaptureSpec { mode: CaptureMode; setup: ConnectionSetup; iface: string; secs: number }
let lastCapture: CaptureResult | null = null;
const captures = new Map<string, CaptureSpec & { timer: number }>();
const CAPTURE_FORMAT_MSG = "That file isn't a traffic recording. In PCAPdroid choose Settings › Traffic dump › PCAP file, record again and send the .pcap file.";

/** Same magic numbers the engine accepts: pcap (both byte orders, µs and ns) and pcapng. */
function looksLikeCapture(b64: string): boolean {
  try {
    const head = atob(b64.slice(0, 8));
    const magic = [0, 1, 2, 3].map((i) => head.charCodeAt(i).toString(16).padStart(2, '0')).join('');
    return ['d4c3b2a1', 'a1b2c3d4', '4d3cb2a1', 'a1b23c4d', '0a0d0d0a'].includes(magic);
  } catch {
    return false;
  }
}

function captureResult(c: CaptureSpec): CaptureResult {
  // Karachi players get the near Middle East server (14 ms, Dubai); everyone else Riyadh.
  const near = isKarachi();
  const onPhone = c.setup === 'phone-capture' ? ['Recorded on the phone, so this ping includes your Wi-Fi, just like the number in the game.'] : [];
  const f = (ip: string, port: number, protocol: 'udp' | 'tcp', pps: number, rtt: number | null, jitter: number | null, score: number, first: number): CapturedFlow => ({
    remoteIp: ip, remotePort: port, protocol, packetsOut: Math.round(pps * c.secs * 0.9), packetsIn: Math.round(pps * c.secs),
    ppsIn: pps, durationSec: Math.max(1, c.secs - first), rttMs: rtt, jitterMs: jitter, lossBursts: score > 0.9 ? 2 : 0, firstSeenSec: first, score,
  });
  if (c.mode === 'match') {
    const m = near ? NEAR_ME_SERVER : SERVERS[0];
    return {
      mode: 'match', setup: c.setup, interfaceName: c.iface, durationSec: c.secs,
      flows: [
        f(m.ip, 17500, 'udp', 31, near ? 14 : 94, near ? 1.3 : 2.4, 0.97, 4),
        f('198.51.100.90', 443, 'tcp', 2, null, null, 0.12, 0),
        f('203.0.113.250', 10012, 'udp', 8, near ? 38 : 61, 6.2, 0.31, 12),
      ],
      matchServer: m,
      regionServers: [],
      notes: [
        'One steady two-way UDP stream lasted the whole match. That is the game server.',
        ...(near ? ['14 ms is too fast for Riyadh (light needs about 20 ms from Karachi and back), so this server is closer, in Dubai.'] : []),
        ...onPhone,
        'Voice chat used a separate server; it is not counted.',
      ],
    };
  }
  const srv = (ip: string) => SERVERS.find((s) => s.ip === ip)!;
  const meTest: GameServer = near ? { ...NEAR_ME_SERVER, ip: '203.0.113.30', kind: 'region-test', mode: 'unknown', reports: 5 } : srv('203.0.113.9');
  const ms = near ? { me: 14, asia: 104, eu: 129, krjp: 178 } : { me: 96, asia: 119, eu: 140, krjp: 188 };
  const game = near ? { me: 14, asia: 107, eu: 131 } : { me: 98, asia: 121, eu: 143 };
  return {
    mode: 'server-list', setup: c.setup, interfaceName: c.iface, durationSec: c.secs,
    flows: [f(meTest.ip, 20000, 'udp', 1, ms.me, null, 0.9, 2), f('203.0.113.91', 20000, 'udp', 1, ms.asia, null, 0.9, 2), f('203.0.113.133', 20000, 'udp', 1, ms.eu, null, 0.8, 3)],
    matchServer: null,
    regionServers: [
      { regionId: 'me', server: meTest, rttMs: ms.me, confidence: 'high', clues: near
        ? [`Game showed ${game.me} ms`, 'Tencent Cloud, Dubai', 'Faster than the 20 ms minimum to Riyadh, so it is closer', 'Seen in both rounds']
        : [`Game showed ${game.me} ms`, 'Tencent Cloud, Riyadh', 'Above the 27 ms physics minimum', 'Confirmed by 63 players', 'Seen in both rounds'] },
      { regionId: 'asia', server: srv('203.0.113.91'), rttMs: ms.asia, confidence: 'high', clues: [`Game showed ${game.asia} ms`, 'Tencent Cloud, Singapore', 'Confirmed by 35 players', 'Seen in both rounds'] },
      { regionId: 'eu', server: srv('203.0.113.133'), rttMs: ms.eu, confidence: 'medium', clues: [`Game showed ${game.eu} ms`, 'Tencent Cloud, Frankfurt', 'Seen in both rounds'] },
      { regionId: 'krjp', server: srv('203.0.113.170'), rttMs: ms.krjp, confidence: 'low', clues: ['Seen in one round only'] },
    ],
    notes: ['Open the server list twice so every region is tested in both rounds.', ...onPhone],
  };
}

// ---------------------------------------------------------------- invoke
let wifiLocation = false;

export async function invoke(cmd: string, a: Record<string, unknown>): Promise<unknown> {
  await sleep(cmd.startsWith('get_') || cmd === 'history_list' ? 60 : 120);
  switch (cmd) {
    case 'get_environment': return environment();
    case 'get_settings': return settings;
    case 'set_settings': {
      settings = { ...settings, ...(a.patch as Partial<Settings>) };
      saveSettings();
      return settings;
    }
    case 'delete_my_data': {
      history = [];
      reports.clear();
      saveHistory();
      settings = { ...settings, installId: crypto.randomUUID() };
      saveSettings();
      return null;
    }
    case 'start_check': {
      const checkId = `chk-${Date.now().toString(36)}`;
      running.set(checkId, { cancelled: false });
      void runCheck(checkId, a.options as CheckOptions);
      return { checkId };
    }
    case 'cancel_check': {
      const c = running.get(a.checkId as string);
      if (c) c.cancelled = true;
      return null;
    }
    case 'get_check':
    case 'history_get': return reportFor((a.checkId ?? a.id) as string);
    case 'history_list': return history.slice(0, (a.limit as number | undefined) ?? 200);
    case 'history_delete': {
      history = history.filter((h) => h.id !== a.id);
      saveHistory();
      return null;
    }
    case 'ping': return genStats(String(a.target), String(a.target), 'icmp', 28, 3, 0, Number(a.count ?? 20), Date.now() % 1000);
    case 'trace_route': {
      const route = routeTo('me', Date.now() % 997);
      for (const h of route.hops) {
        await sleep(260);
        bus.emit('trace://hop', h);
      }
      return route;
    }
    case 'region_pings': {
      const ids = (a.regionIds as RegionId[] | undefined) ?? ['me', 'asia', 'eu', 'krjp'];
      const s = Math.floor(Date.now() / 1000);
      return ids.map((id, i) => regionPing(id, s + i * 31, Math.sin(s / 9 + i) * 2, 10));
    }
    case 'run_bufferbloat': return makeReport('full').bufferbloat;
    case 'get_wifi': return wifiScan(wifiLocation);
    case 'request_location': {
      await sleep(600);
      wifiLocation = true;
      return { granted: true };
    }
    case 'get_network_info': return { nat: NAT, isp: ISP, dns: DNS, ipv6: IPV6, mtu: MTU, vpn: VPN };
    case 'get_router_info': return ROUTER;
    case 'get_busy': return { ...BUSY, downMbps: Math.round((2 + Math.random() * 3) * 10) / 10 };
    case 'get_lan_devices': await sleep(900); return LAN;
    case 'get_pc_apps': return PC_APPS;
    case 'speed_test': {
      const secs = Math.min(Number(a.seconds ?? 10), 8);
      await sleep(secs * 1000);
      return a.direction === 'up' ? { mbps: 9.6, minMbps: 8.1, medianMbps: 9.4 } : { mbps: 47.8, minMbps: 41.2, medianMbps: 46.9 };
    }
    case 'monitor_start': return startMonitor(String(a.targetIp), String(a.label));
    case 'monitor_stop': {
      const m = monitors.get(a.monitorId as string);
      if (!m) throw { code: 'not-found', message: 'Monitor already stopped' };
      clearInterval(m.timer);
      monitors.delete(a.monitorId as string);
      return { stats: statsFromSamples(m.samples, { target: m.target, label: m.label, method: 'icmp', durationMs: m.samples.length * 1000 }), route: routeTo('me', 77) };
    }
    case 'show_widget':
    case 'hide_widget': return null;
    case 'phone_session_start': return phoneStart(a.mode as 'test');
    case 'phone_session_stop': clearPhone(); return null;
    case 'get_servers': return serverPings(Math.floor(Date.now() / 3000), a.regionId as RegionId | undefined);
    case 'capture_interfaces': return [
      { name: 'en7', displayName: 'USB 10/100/1000 LAN — phone side', kind: 'ethernet', suggested: true },
      { name: 'bridge100', displayName: 'Internet Sharing bridge', kind: 'bridge', suggested: false },
      { name: 'en0', displayName: 'Wi-Fi', kind: 'wifi', suggested: false },
      { name: 'rvi0', displayName: 'iPhone (USB)', kind: 'usb', suggested: false },
    ];
    case 'capture_start': {
      const id = `cap-${Math.random().toString(36).slice(2, 7)}`;
      const c = { timer: 0, mode: a.mode as CaptureMode, setup: a.setup as ConnectionSetup, iface: String(a.interfaceName), secs: 0 };
      let packets = 0;
      c.timer = window.setInterval(() => {
        c.secs++;
        packets += c.mode === 'match' ? 60 + Math.floor(Math.random() * 8) : 6;
        bus.emit('capture://status', { captureId: id, seconds: c.secs, packets, flows: Math.min(c.mode === 'match' ? 3 : 9, 1 + Math.floor(c.secs / 2)) });
      }, 1000);
      captures.set(id, c);
      return { captureId: id };
    }
    case 'capture_stop': {
      const c = captures.get(a.captureId as string);
      if (!c) throw { code: 'not-found', message: 'Capture already stopped' };
      clearInterval(c.timer);
      captures.delete(a.captureId as string);
      c.secs = Math.max(c.secs, c.mode === 'match' ? 180 : 20);
      lastCapture = captureResult(c);
      return lastCapture;
    }
    case 'my_servers': {
      await sleep(300);
      const ok = (lastCapture?.regionServers ?? []).filter((r) => r.confidence === 'high');
      return ok.map((r) => ({ server: r.server, confirmed: true, foundMs: r.rttMs, liveMs: r.rttMs, gameMs: null }));
    }
    case 'share_my_servers': {
      await sleep(500);
      const ok = (lastCapture?.regionServers ?? []).filter((r) => r.confidence === 'high');
      if (!ok.length) throw { code: 'nothing-confirmed', message: "Confirm your servers first: Find my server, then type what the game's server list shows." };
      return ok.map((r) => ({ ip: r.server.ip, accepted: true, reason: null }));
    }
    case 'confirm_regions': {
      // same pairing as the app: each typed region gets the unclaimed server with the closest ping
      if (!lastCapture) throw { code: 'no-capture', message: 'Find the servers first, then type what the game shows.' };
      await sleep(400);
      const reading = a.reading as GamePingReading;
      const out: CaptureResult = JSON.parse(JSON.stringify(lastCapture));
      const taken = new Set<number>();
      const wanted = reading.regions.filter((g) => g.ms != null).sort((x, y) => (x.ms ?? 0) - (y.ms ?? 0));
      for (const g of wanted) {
        const tol = Math.max(8, (g.ms ?? 0) * 0.25);
        let best = -1;
        out.regionServers.forEach((r, i) => {
          if (taken.has(i) || r.rttMs == null || Math.abs(r.rttMs - (g.ms ?? 0)) > tol) return;
          if (best < 0 || Math.abs(r.rttMs - (g.ms ?? 0)) < Math.abs((out.regionServers[best].rttMs ?? 0) - (g.ms ?? 0))) best = i;
        });
        if (best >= 0) {
          taken.add(best);
          const r = out.regionServers[best];
          r.regionId = g.regionId; r.server.regionId = g.regionId; r.confidence = 'high'; r.server.confidence = 'high';
          r.clues = [`Confirmed by you: the game showed ${g.ms} ms and this server answers in ${Math.round(r.rttMs ?? 0)} ms.`];
        }
      }
      lastCapture = out;
      return out;
    }
    case 'capture_import': {
      const mode: CaptureMode = a.mode === 'server-list' ? 'server-list' : 'match';
      const b64 = typeof a.base64 === 'string' ? a.base64 : '';
      const path = typeof a.path === 'string' ? a.path : '';
      if (!b64 && !path) throw { code: 'capture-input', message: 'Choose the recording first.' };
      await sleep(1500);
      if (b64 && !looksLikeCapture(b64)) throw { code: 'capture-format', message: CAPTURE_FORMAT_MSG };
      return captureResult({ mode, setup: 'phone-capture', iface: 'phone', secs: mode === 'match' ? 186 : 24 });
    }
    case 'ocr_image': await sleep(1100); return mockReading('ocr-file');
    case 'read_screen': await sleep(900); return mockReading('ocr-screen');
    case 'save_game_reading': return null;
    case 'sharing_start': {
      const os = environment().os;
      envPolls = Math.max(envPolls, 10);
      return os === 'windows'
        ? { ok: true, undoToken: 'undo-ics-1' }
        : { ok: false, undoToken: 'undo-mac-1', steps: [
            'Open System Settings → General → Sharing.',
            'Click the (i) next to Internet Sharing.',
            'Share your connection from: Wi-Fi or your main Ethernet.',
            'To devices using: USB 10/100/1000 LAN (the adapter your phone is plugged into).',
            'Turn Internet Sharing on and confirm.',
          ] };
    }
    case 'sharing_stop': return null;
    case 'report_build': {
      const ids = a.checkIds as string[];
      const rs = ids.map((id) => reportFor(id));
      const text = buildWhatsappText(rs, a.options as ReportOptions, settings);
      await sleep(700);
      return { pdfPath: `~/Documents/MatchReady/ISP report ${new Date().toISOString().slice(0, 10)}.pdf`, text };
    }
    case 'share_card': await sleep(500); return { pngPath: '~/Pictures/MatchReady/result.png' };
    case 'open_path': return null;
    default:
      throw { code: 'unknown-command', message: `Mock has no command ${cmd}` };
  }
}
