// Small numeric helpers shared by charts and the mock engine.
import type { LatencyStats, ProbeMethod } from './types';

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function quantile(xs: number[], q: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))));
  return s[i];
}

/** Build LatencyStats from raw per-probe samples (null = lost). */
export function statsFromSamples(
  samples: (number | null)[],
  meta: { target: string; label: string; method: ProbeMethod; startedAt?: string; durationMs?: number },
): LatencyStats {
  const ok = samples.filter((x): x is number => x != null);
  const sent = samples.length;
  const received = ok.length;
  let jitterSum = 0;
  let jitterN = 0;
  let j3550 = 0;
  for (let i = 1; i < ok.length; i++) {
    const d = Math.abs(ok[i] - ok[i - 1]);
    jitterSum += d;
    jitterN++;
    j3550 += (d - j3550) / 16;
  }
  let burst = 0;
  let longest = 0;
  for (const x of samples) {
    if (x == null) {
      burst++;
      longest = Math.max(longest, burst);
    } else burst = 0;
  }
  const med = median(ok);
  const jitter = jitterN ? jitterSum / jitterN : null;
  const spikeLimit = med == null ? Infinity : med + Math.max(30, 3 * (jitter ?? 0));
  return {
    target: meta.target,
    label: meta.label,
    method: meta.method,
    sent,
    received,
    lossPct: sent ? Math.round(((sent - received) / sent) * 1000) / 10 : 0,
    minMs: ok.length ? Math.min(...ok) : null,
    medianMs: med,
    meanMs: ok.length ? ok.reduce((a, b) => a + b, 0) / ok.length : null,
    p95Ms: quantile(ok, 0.95),
    maxMs: ok.length ? Math.max(...ok) : null,
    jitterMs: jitter,
    jitterRfc3550Ms: jitterN ? j3550 : null,
    longestLossBurst: longest,
    spikeCount: ok.filter((x) => x > spikeLimit).length,
    periodicSpike: null,
    samples: samples.length > 600 ? samples.filter((_, i) => i % Math.ceil(samples.length / 600) === 0) : samples,
    startedAt: meta.startedAt ?? new Date().toISOString(),
    durationMs: meta.durationMs ?? 0,
  };
}
