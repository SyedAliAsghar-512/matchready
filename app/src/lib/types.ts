// COPY of shared/contracts/types.ts — do not edit here.
// Edit the shared file, then run `npm run sync-types` in app/.

// MatchReady shared data contract.
// Canonical source of truth for every JSON object passed between the Rust core
// (crates/netcore + app/src-tauri) and the React UI (app/src), and reused by the backend
// where noted. Rust structs MUST serialize to exactly these shapes
// (#[serde(rename_all = "camelCase")], Option<T> -> null, enums as the lowercase strings below).
// Times are ISO-8601 strings in UTC unless named *Ms / *Sec.

export type Level = 'good' | 'okay' | 'bad' | 'info';
export type Severity = 'critical' | 'warning' | 'note' | 'good';
export type Zone =
  | 'phone' | 'wifi' | 'pc' | 'router' | 'isp' | 'international' | 'server';
export type RegionId = 'me' | 'asia' | 'eu' | 'krjp' | 'na' | 'sa' | 'af';
export type ProbeMethod = 'icmp' | 'tcp' | 'udp' | 'http' | 'ws' | 'capture';
export type CheckKind = 'quick' | 'full' | 'deep';
export type Verdict = 'ready' | 'playable' | 'not-recommended';
export type Band = '2.4' | '5' | '6';
export type Confidence = 'high' | 'medium' | 'low';
// 'phone-capture': recorded on the phone itself (PCAPdroid on Android, no root) and sent to the
// app as a .pcap / .pcapng file. No cable, no sharing, no admin password.
export type ConnectionSetup = 'wired-through-pc' | 'hotspot' | 'usb-mirror' | 'emulator' | 'phone-capture' | 'none';

// ---------------------------------------------------------------- latency
export interface LatencyStats {
  target: string;            // host name or IP actually probed
  label: string;             // plain words: "Your router", "Cloudflare", "Riyadh (Tencent)"
  method: ProbeMethod;
  sent: number;
  received: number;
  lossPct: number;           // 0..100
  minMs: number | null;
  medianMs: number | null;
  meanMs: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  jitterMs: number | null;        // mean absolute difference of consecutive RTTs
  jitterRfc3550Ms: number | null; // RFC 3550 smoothed interarrival jitter
  longestLossBurst: number;       // longest run of consecutive lost probes
  spikeCount: number;             // RTT > median + max(30 ms, 3 * jitter)
  periodicSpike: PeriodicSpike | null;
  samples: (number | null)[];     // per-probe RTT ms, null = lost (may be down-sampled to <= 600)
  startedAt: string;
  durationMs: number;
}

export interface PeriodicSpike {
  periodSec: number;   // e.g. 10, 60
  confidence: number;  // 0..1
  count: number;
}

// ---------------------------------------------------------------- link / wifi
export interface LinkInfo {
  kind: 'ethernet' | 'wifi' | 'other' | 'none';
  interfaceName: string;
  displayName: string;           // "Ethernet", "USB 10/100/1000 LAN", "Wi-Fi"
  connected: boolean;
  speedMbps: number | null;      // negotiated link speed
  duplex: 'full' | 'half' | null;
  localIp: string | null;
  gateway: string | null;
  errorsIn: number | null;
  errorsOut: number | null;
  otherInterfaces: { name: string; kind: string; up: boolean }[];
}

export interface WifiInfo {
  locationAllowed: boolean;
  ssid: string | null;           // null when location permission is missing
  bssid: string | null;
  rssiDbm: number | null;
  noiseDbm: number | null;
  snrDb: number | null;
  channel: number | null;
  band: Band | null;
  widthMhz: number | null;
  txRateMbps: number | null;
  security: string | null;       // "WPA3", "WPA2-AES", "WPA-TKIP", "WEP", "Open"
  phyMode: string | null;        // "802.11ax"
}

export interface WifiNeighbor {
  ssid: string | null;
  bssid: string | null;
  rssiDbm: number;
  channel: number;
  band: Band;
  widthMhz: number;
  security: string | null;
  isCurrent: boolean;
}

export interface ChannelReport {
  band: Band | null;
  channel: number | null;
  sameChannel: number;           // neighbours >= -85 dBm on the same primary channel
  overlapping: number;           // neighbours partially overlapping
  congestionScore: number;       // 0 (clear) .. 100 (very crowded)
  level: Level;
  bestChannels: { band: Band; channel: number; score: number }[]; // lower score = better
  dfs: boolean;                  // current channel is 52..144
  weakSecurity: boolean;         // WEP / TKIP / Open
  note: string;
}

export interface WifiScan {
  info: WifiInfo | null;         // null when the PC has no Wi-Fi radio
  neighbors: WifiNeighbor[];
  channel: ChannelReport | null;
  error: string | null;          // e.g. "location-denied", "no-wifi"
}

// ---------------------------------------------------------------- route
export interface Hop {
  ttl: number;
  ip: string | null;
  host: string | null;
  asn: number | null;
  asnName: string | null;
  city: string | null;
  country: string | null;
  zone: Zone;
  label: string;                 // "Your router", "PTCL network", "International link", ...
  stats: LatencyStats;
  lossCarriesForward: boolean;   // false => harmless ICMP rate limiting
  delayStartsHere: boolean;
}

export interface RouteTrace {
  target: string;
  targetLabel: string;
  hops: Hop[];
  reached: boolean;
  problemHop: number | null;     // ttl where real delay/loss starts
  detour: { via: string; extraMs: number } | null;
  startedAt: string;
}

// ---------------------------------------------------------------- load / bufferbloat
export interface LoadPhase {
  mbps: number | null;
  loaded: LatencyStats;
  addedMs: number | null;        // loaded median - idle median
  routerAddedMs: number | null;  // rise of the router's own ping during this phase
}

export interface BufferbloatResult {
  idle: LatencyStats;
  download: LoadPhase;
  upload: LoadPhase;
  grade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'F';
  where: 'home' | 'isp' | 'none' | 'unknown';
  bytesUsed: number;
}

// ---------------------------------------------------------------- network info
export interface NatInfo {
  localIp: string | null;
  gatewayIp: string | null;
  wanIp: string | null;          // router WAN IP via UPnP / NAT-PMP / PCP (null if unknown)
  publicIp: string | null;       // as seen by STUN / backend
  publicIpv6: string | null;
  cgnat: 'yes' | 'no' | 'likely' | 'unknown';
  doubleNat: boolean | null;
  upnp: boolean;
  natType: 'open' | 'moderate' | 'strict' | 'unknown';
  mapping: 'endpoint-independent' | 'address-dependent' | 'address-port-dependent' | 'unknown';
}

export interface IspContact { kind: 'phone' | 'whatsapp' | 'sms' | 'email' | 'web'; value: string; verified: boolean; note?: string }

export interface IspInfo {
  asn: number | null;
  asName: string | null;         // raw AS organisation
  id: string | null;             // 'ptcl', 'stormfiber', 'nayatel', ... (shared/config/isps.json)
  brand: string;                 // display name, falls back to asName or "Your ISP"
  mobile: boolean;               // 4G/5G home internet
  city: string | null;           // user-chosen city
  contacts: IspContact[];
}

export interface DnsTiming { resolver: string; label: string; medianMs: number | null; ok: boolean }
export interface Ipv6Status { status: 'working' | 'not-provided' | 'broken'; address: string | null }
export interface MtuResult { pathMtu: number | null; ok: boolean; note: string }
export interface VpnInfo { active: boolean; name: string | null; addedMsEstimate: number | null }

export interface RouterInfo {
  reachable: boolean;
  manufacturer: string | null;
  model: string | null;          // "HG8245H"
  friendlyName: string | null;
  guideId: string | null;        // content/routers.json id
  adminUrl: string | null;       // "http://192.168.1.1"
  uptimeSec: number | null;      // from UPnP; small value => recent restart / power cut
  bytesIn: number | null;
  bytesOut: number | null;
}

export interface BusyInfo {
  method: 'upnp-counters' | 'router-ping' | 'unavailable';
  downMbps: number | null;       // traffic through the router not from this PC
  upMbps: number | null;
  busy: boolean;
  note: string;
}

export interface LanDevice {
  ip: string;
  mac: string | null;
  vendor: string | null;
  hostname: string | null;
  kind: 'phone' | 'computer' | 'tv' | 'router' | 'console' | 'iot' | 'unknown';
  isThisPc: boolean;
  isRouter: boolean;
}

export interface AppNetUse { name: string; pid: number | null; connections: number; note: string | null; settingsHint: string | null }

// ---------------------------------------------------------------- servers
export interface GameServer {
  ip: string;
  regionId: RegionId;
  kind: 'match' | 'region-test';
  owner: string | null;          // "Tencent Cloud"
  asn: number | null;
  city: string | null;           // "Riyadh"
  country: string | null;        // "SA"
  verified: boolean;             // 3+ distinct reporters
  reports: number;
  lastSeen: string | null;
  confidence: Confidence;
  mode: 'tdm' | 'classic' | 'arena' | 'unknown';
  status: 'active' | 'new' | 'stale';
}

export interface ServerPing {
  server: GameServer;
  stats: LatencyStats | null;
  answersPing: boolean;
  viaHopIp: string | null;       // when the server ignores ping, last answering hop
  communityMedianMs: number | null; // players on your ISP + city, last 30 min
}

export interface RegionTarget { provider: string; host: string; port: number; city: string; note?: string }

export interface RegionPing {
  regionId: RegionId;
  name: string;                  // "Middle East"
  likelyCity: string | null;
  estimate: LatencyStats | null; // best of the provider targets (TCP connect)
  perTarget: LatencyStats[];
  calibratedMs: number | null;   // estimate + saved offset
  gameMs: number | null;         // last game reading for this region
  gameMsAt: string | null;
  communityMedianMs: number | null;
  physicsMinMs: number | null;
  level: Level;
}

export interface GamePingReading {
  source: 'ocr-file' | 'ocr-phone' | 'ocr-screen' | 'manual' | 'capture';
  at: string;
  regions: { regionId: RegionId; ms: number | null; rawLabel: string }[];
  rawText: string | null;
}

export interface CapturedFlow {
  remoteIp: string;
  remotePort: number;
  protocol: 'udp' | 'tcp';
  packetsOut: number;
  packetsIn: number;
  ppsIn: number;
  durationSec: number;
  rttMs: number | null;          // request -> reply pairing when available
  jitterMs: number | null;       // inter-arrival jitter of server->client packets
  lossBursts: number;            // inter-arrival gaps > 3x the median interval
  firstSeenSec: number;
  score: number;                 // how likely this is the game flow (0..1)
}

export interface CaptureResult {
  mode: 'match' | 'server-list';
  setup: ConnectionSetup;
  interfaceName: string;
  durationSec: number;
  flows: CapturedFlow[];
  matchServer: GameServer | null;               // mode 'match'
  regionServers: { regionId: RegionId; server: GameServer; rttMs: number | null; confidence: Confidence; clues: string[] }[]; // mode 'server-list'
  notes: string[];
}

// ---------------------------------------------------------------- phone test
export interface PhoneSession { url: string; qrSvg: string; token: string; expiresAt: string; localIp: string }

export interface PhoneTestResult {
  device: string | null;         // from user agent: "Android phone", "iPhone"
  connection: 'wifi' | 'ethernet' | 'unknown';
  room: string | null;           // room tester label
  toPc: LatencyStats;            // phone <-> PC over the home network
  underLoad: LatencyStats | null;
  spikeHunter: LatencyStats | null;
  addedByWifiMs: number | null;  // phone->PC median minus wired baseline
  verdict: Level;
}

// ---------------------------------------------------------------- issues / report
export interface Issue {
  id: string;                    // stable id, e.g. 'loss-high', 'bufferbloat', 'phone-periodic-spikes'
  severity: Severity;
  zone: Zone;
  title: string;                 // short, human: "Your internet is dropping packets"
  detail: string;                // one sentence why it matters
  fixId: string | null;          // content/fixes.json id
  technical: Record<string, string | number | null>;
}

export interface Incident {
  id: string;
  kind: 'cable' | 'isp' | 'game' | 'national' | 'other';
  status: 'active' | 'possible' | 'resolved';
  title: string;                 // "SMW-5 cable fault: slow international internet"
  detail: string;
  isps: string[];                // isp ids affected ([] = all)
  regions: RegionId[];
  startedAt: string;
  resolvedAt: string | null;
  sources: { title: string; url: string; publisher: string }[];
  addedMsEstimate: number | null;
}

export interface CheckReport {
  id: string;
  kind: CheckKind;
  appVersion: string;
  os: string;
  startedAt: string;
  finishedAt: string;
  score: number;                 // 0..100
  verdict: Verdict;
  zones: Record<Zone, Level>;
  link: LinkInfo;
  router: LatencyStats | null;
  firstHop: LatencyStats | null;
  internet: LatencyStats | null;
  regions: RegionPing[];
  servers: ServerPing[];
  bufferbloat: BufferbloatResult | null;
  route: RouteTrace | null;
  wifi: WifiScan | null;
  nat: NatInfo | null;
  isp: IspInfo | null;
  dns: DnsTiming[] | null;
  ipv6: Ipv6Status | null;
  mtu: MtuResult | null;
  vpn: VpnInfo | null;
  routerInfo: RouterInfo | null;
  busy: BusyInfo | null;
  phone: PhoneTestResult | null;
  incident: Incident | null;
  issues: Issue[];
}

export type StageId =
  | 'link' | 'router' | 'stability' | 'servers' | 'load' | 'route' | 'network' | 'phone' | 'wifi' | 'done';

export interface CheckProgress {
  checkId: string;
  stage: StageId;
  stageIndex: number;
  stageCount: number;
  message: string;               // "Sending 300 test packets…"
  pct: number;                   // 0..100 overall
}

export interface LiveSample { series: string; t: number; rttMs: number | null } // t = ms since start

export interface CheckOptions {
  kind: CheckKind;
  regionIds: RegionId[];         // regions to measure (default: chosen + me + asia + eu)
  includeLoad: boolean;
  includeRoute: boolean;
  includeWifi: boolean;
  dataSaver: boolean;            // smaller load test
}

// ---------------------------------------------------------------- settings / environment
export interface Settings {
  onboarded: boolean;
  city: string | null;
  country: string;               // "PK"
  ispOverride: string | null;    // isp id
  gameRegion: RegionId;
  device: 'android' | 'iphone' | 'ipad' | 'emulator';
  phoneConnection: 'wifi' | 'ethernet';
  phoneBrand: string | null;
  shareAnonymous: boolean;
  hideIpsInReports: boolean;
  theme: 'dark' | 'black';
  reduceMotion: boolean;
  lightMode: boolean;            // low-power UI for old PCs
  startWithComputer: boolean;
  minimizeToTray: boolean;
  defaultCheck: CheckKind;
  dataSaver: boolean;
  autoUpdate: boolean;
  notifications: { spikes: boolean; incidents: boolean; eveningCongestion: boolean; weekly: boolean; evidence: boolean };
  advancedEnabled: boolean;
  installId: string;             // random UUID, anonymous
  calibration: Partial<Record<RegionId, number>>; // ms offset game - estimate
  packageMbps: number | null;    // what the user pays for
  accountId: string | null;      // ISP account id (reports only, never uploaded)
}

export interface Environment {
  os: 'macos' | 'windows';
  osVersion: string;
  arch: string;
  appVersion: string;
  isAdmin: boolean;
  hasWifiRadio: boolean;
  link: LinkInfo;
}
