// Light test for phone-only squad members, run inside the phone's browser.
// - HTTP round trip to the MatchReady API: 20 samples, the first is discarded (connection setup).
// - Region timing: fetch(no-cors) to each region's cloud target, timed with performance.now();
//   1 warm-up sample (includes TLS) is discarded, then 8 samples per region.
// - Jitter: mean absolute difference of consecutive samples. Loss: share of samples that timed out.
// - Optional 5-second download from /v1/speed/down.
// Browser HTTP timing includes request overhead, so numbers are labelled as estimates.
import { regionName } from '../lib/format';
import type { MemberResult, RegionResult, Verdict } from './protocol';

export interface RegionTargetCfg {
  provider?: string;
  host: string;
  port?: number;
  city?: string;
}

export interface RegionCfg {
  id: string;
  name: string;
  targets: RegionTargetCfg[];
}

export type StageState = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface StageUpdate {
  key: string; // 'server' | 'region:<id>' | 'download'
  label: string;
  state: StageState;
  done: number;
  total: number;
  value?: string;
}

export interface LightTestOptions {
  apiBase: string;
  regions: RegionCfg[];
  includeDownload: boolean;
  chosenRegion?: string | null;
  signal: AbortSignal;
  onStage: (u: StageUpdate) => void;
  /** For tests: shorter pauses between samples. */
  gapMs?: number;
}

export interface Stats {
  medianMs: number | null;
  jitterMs: number | null;
  lossPct: number;
  samples: (number | null)[];
}

export interface LightTestOutput {
  result: MemberResult;
  server: Stats;
  regions: (RegionResult & { host: string | null })[];
  downMbps: number | null;
  chosenRegion: string | null;
}

export const PING_SAMPLES = 20;
export const REGION_SAMPLES = 8;
export const DOWNLOAD_SECONDS = 5;
export const DOWNLOAD_BYTES = 25 * 1024 * 1024;

class Cancelled extends Error {
  constructor() {
    super('cancelled');
    this.name = 'AbortError';
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Cancelled());
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new Cancelled());
      },
      { once: true },
    );
  });
}

/** One timed request. Resolves to ms, 'timeout' or 'error'. Throws only when the whole test is cancelled. */
async function timeOne(url: string, init: RequestInit, timeoutMs: number, signal: AbortSignal): Promise<number | 'timeout' | 'error'> {
  if (signal.aborted) throw new Cancelled();
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  const onAbort = () => ctrl.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const t0 = performance.now();
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const ms = performance.now() - t0; // time to response headers ~ one round trip
    if (res.type !== 'opaque') {
      try {
        await res.arrayBuffer();
      } catch {
        /* body not needed */
      }
    }
    return ms;
  } catch {
    if (signal.aborted) throw new Cancelled();
    return timedOut ? 'timeout' : 'error';
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

export function stats(samples: (number | null)[]): Stats {
  const ok = samples.filter((s): s is number => s !== null);
  const sorted = [...ok].sort((a, b) => a - b);
  const median = sorted.length
    ? sorted.length % 2
      ? sorted[(sorted.length - 1) / 2]
      : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
    : null;
  let jitter: number | null = null;
  if (ok.length >= 2) {
    let sum = 0;
    for (let i = 1; i < ok.length; i++) sum += Math.abs(ok[i] - ok[i - 1]);
    jitter = sum / (ok.length - 1);
  }
  const lossPct = samples.length ? ((samples.length - ok.length) / samples.length) * 100 : 0;
  return { medianMs: median, jitterMs: jitter, lossPct, samples };
}

const round = (v: number | null, digits = 0): number | null => (v === null ? null : Math.round(v * 10 ** digits) / 10 ** digits);

const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

async function serverRtt(o: LightTestOptions): Promise<Stats> {
  const url = `${o.apiBase}/v1/ping`;
  const gap = o.gapMs ?? 100;
  const samples: (number | null)[] = [];
  const total = PING_SAMPLES - 1;
  o.onStage({ key: 'server', label: 'MatchReady server', state: 'running', done: 0, total });
  for (let i = 0; i < PING_SAMPLES; i++) {
    const t = await timeOne(url, { cache: 'no-store', mode: 'cors', credentials: 'omit' }, 2000, o.signal);
    if (i > 0) {
      // Loss = timeouts. An immediate network error isn't a timing sample at all, so it is left out.
      if (t !== 'error') samples.push(t === 'timeout' ? null : t);
      o.onStage({ key: 'server', label: 'MatchReady server', state: 'running', done: i, total });
    }
    await sleep(gap, o.signal);
  }
  const s = stats(samples);
  o.onStage({
    key: 'server',
    label: 'MatchReady server',
    state: s.medianMs === null ? 'failed' : 'done',
    done: total,
    total,
    value: s.medianMs === null ? 'No reply' : `${Math.round(s.medianMs)} ms`,
  });
  return s;
}

async function regionTiming(o: LightTestOptions, r: RegionCfg): Promise<RegionResult & { host: string | null }> {
  const key = `region:${r.id}`;
  const label = r.name || regionName(r.id);
  const gap = o.gapMs ?? 60;
  o.onStage({ key, label, state: 'running', done: 0, total: REGION_SAMPLES });

  // Pick the first target that answers the warm-up request (that one also pays for DNS + TLS).
  let host: string | null = null;
  for (const t of r.targets) {
    if (!t || typeof t.host !== 'string' || !HOST_RE.test(t.host)) continue;
    const warm = await timeOne(`https://${t.host}/`, { mode: 'no-cors', cache: 'no-store', credentials: 'omit' }, 4000, o.signal);
    if (warm !== 'error') {
      host = t.host;
      break;
    }
  }
  if (!host) {
    o.onStage({ key, label, state: 'failed', done: 0, total: REGION_SAMPLES, value: 'Unreachable' });
    return { regionId: r.id, ms: null, jitterMs: null, lossPct: null, host: null };
  }

  const samples: (number | null)[] = [];
  let errors = 0;
  for (let i = 0; i < REGION_SAMPLES; i++) {
    await sleep(gap, o.signal);
    const t = await timeOne(`https://${host}/`, { mode: 'no-cors', cache: 'no-store', credentials: 'omit' }, 3000, o.signal);
    if (t === 'error') errors++;
    else samples.push(t === 'timeout' ? null : t);
    o.onStage({ key, label, state: 'running', done: i + 1, total: REGION_SAMPLES });
  }
  const s = stats(samples);
  const failed = s.medianMs === null || errors === REGION_SAMPLES;
  o.onStage({
    key,
    label,
    state: failed ? 'failed' : 'done',
    done: REGION_SAMPLES,
    total: REGION_SAMPLES,
    value: failed ? 'No reply' : `${Math.round(s.medianMs!)} ms`,
  });
  return {
    regionId: r.id,
    ms: round(s.medianMs),
    jitterMs: round(s.jitterMs, 1),
    lossPct: samples.length ? round(s.lossPct, 1) : null,
    host,
  };
}

async function download(o: LightTestOptions): Promise<number | null> {
  const key = 'download';
  const label = 'Download (5 s)';
  if (!o.includeDownload) {
    o.onStage({ key, label, state: 'skipped', done: 0, total: DOWNLOAD_SECONDS, value: 'Skipped' });
    return null;
  }
  o.onStage({ key, label, state: 'running', done: 0, total: DOWNLOAD_SECONDS });
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  o.signal.addEventListener('abort', onAbort, { once: true });
  const stopAt = setTimeout(() => ctrl.abort(), (DOWNLOAD_SECONDS + 2) * 1000);
  let bytes = 0;
  let first = 0;
  let last = 0;
  try {
    // Timed from the request, so the figure is slightly conservative (it includes one round trip).
    first = performance.now();
    const res = await fetch(`${o.apiBase}/v1/speed/down?bytes=${DOWNLOAD_BYTES}`, { cache: 'no-store', credentials: 'omit', signal: ctrl.signal });
    if (!res.ok || !res.body) throw new Error('bad response');
    const reader = res.body.getReader();
    let lastTick = 0;
    for (;;) {
      const { done, value } = await reader.read();
      last = performance.now();
      if (done) break;
      bytes += value.byteLength;
      const sec = (last - first) / 1000;
      if (Math.floor(sec) !== lastTick) {
        lastTick = Math.floor(sec);
        o.onStage({ key, label, state: 'running', done: Math.min(lastTick, DOWNLOAD_SECONDS), total: DOWNLOAD_SECONDS });
      }
      if (sec >= DOWNLOAD_SECONDS) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } catch {
    if (o.signal.aborted) throw new Cancelled();
  } finally {
    clearTimeout(stopAt);
    o.signal.removeEventListener('abort', onAbort);
  }
  const sec = (last - first) / 1000;
  if (!bytes || sec <= 0) {
    o.onStage({ key, label, state: 'failed', done: DOWNLOAD_SECONDS, total: DOWNLOAD_SECONDS, value: 'Failed' });
    return null;
  }
  const mbps = (bytes * 8) / sec / 1e6;
  o.onStage({ key, label, state: 'done', done: DOWNLOAD_SECONDS, total: DOWNLOAD_SECONDS, value: `${mbps >= 10 ? Math.round(mbps) : mbps.toFixed(1)} Mbps` });
  return mbps;
}

/** Score rules from shared/contracts/issues.md, using what a browser can measure. */
export function scoreLight(server: Stats, regions: RegionResult[], chosen: string | null) {
  const target = regions.find((r) => r.regionId === chosen && r.ms !== null) ?? null;
  const loss = Math.max(server.lossPct, target?.lossPct ?? 0);
  const jitter = server.jitterMs ?? 0;
  const ping = target?.ms ?? null;

  let score = 100 - 12 * loss - 1.2 * Math.max(0, jitter - 5) - (ping !== null ? 0.25 * Math.max(0, ping - 60) : 0);
  const critical = loss >= 1 || (ping !== null && ping > 200) || server.medianMs === null;
  const warning = jitter > 15 || (ping !== null && ping > 100);
  if (critical) score = Math.min(score, 49);
  else if (warning) score = Math.min(score, 79);
  score = Math.round(Math.max(0, Math.min(100, score)));
  const verdict: Verdict = score >= 80 ? 'ready' : score >= 50 ? 'playable' : 'not-recommended';

  const issues: { title: string; fix: string }[] = [];
  if (server.medianMs === null) {
    issues.push({ title: 'No reply from the test server', fix: 'Check that the phone is online, then ask the leader to start again.' });
  }
  if (loss >= 1) {
    issues.push({
      title: `Requests timing out (${round(loss, 1)}% lost)`,
      fix: 'Move next to the router or connect the phone with a USB-C Ethernet adapter. If it stays, a teammate with a PC on the same internet can run the full check.',
    });
  }
  if (jitter > 15) {
    issues.push({
      title: `Unstable ping (jitter ${Math.round(jitter)} ms)`,
      fix: 'Turn off Wi-Fi scanning and auto-switch to mobile data, pause downloads on other devices, or use a cable.',
    });
  }
  if (ping !== null && ping > 100 && target) {
    issues.push({
      title: `High ping to ${regionName(target.regionId)} (about ${Math.round(ping)} ms, estimated)`,
      fix: 'Compare regions in the squad table. Browser timing reads higher than the game, so check the in-game number too.',
    });
  }
  return { score, verdict, issues };
}

export function chooseRegion(regions: RegionResult[], preferred: string | null | undefined): string | null {
  const measured = regions.filter((r) => r.ms !== null);
  if (preferred && measured.some((r) => r.regionId === preferred)) return preferred;
  if (measured.some((r) => r.regionId === 'me')) return 'me'; // most players in Pakistan play Middle East
  const best = [...measured].sort((a, b) => (a.ms ?? 1e9) - (b.ms ?? 1e9))[0];
  return best ? best.regionId : null;
}

export async function runLightTest(o: LightTestOptions): Promise<LightTestOutput> {
  const server = await serverRtt(o);
  const regions: (RegionResult & { host: string | null })[] = [];
  for (const r of o.regions) regions.push(await regionTiming(o, r));
  const downMbps = await download(o);
  const chosen = chooseRegion(regions, o.chosenRegion);
  const { score, verdict, issues } = scoreLight(server, regions, chosen);
  return {
    result: {
      score,
      verdict,
      regions: regions.map(({ regionId, ms, jitterMs, lossPct }) => ({ regionId, ms, jitterMs, lossPct })),
      issues,
      light: true,
    },
    server,
    regions,
    downMbps,
    chosenRegion: chosen,
  };
}
