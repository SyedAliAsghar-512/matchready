// Statistics helpers: exact median / quantiles for raw samples and mergeable fixed-bin
// histograms for hourly aggregates (percentiles across many hours without raw rows).

export function quantile(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export function median(values: number[]): number | null {
  return quantile(values, 0.5);
}

// Bins: 0–300 ms in 2 ms steps (150 bins), 300–1000 ms in 10 ms steps (70 bins),
// 1000–3000 ms in 100 ms steps (20 bins), then one overflow bin. Error <= 1 ms where it matters.
const B1 = 150;
const B2 = B1 + 70;
const B3 = B2 + 20;
export const OVERFLOW_BIN = B3;

export function binOf(ms: number): number {
  const v = Math.max(0, ms);
  if (v < 300) return Math.floor(v / 2);
  if (v < 1000) return B1 + Math.floor((v - 300) / 10);
  if (v < 3000) return B2 + Math.floor((v - 1000) / 100);
  return OVERFLOW_BIN;
}

export function binRange(b: number): [number, number] {
  if (b < B1) return [b * 2, b * 2 + 2];
  if (b < B2) return [300 + (b - B1) * 10, 300 + (b - B1 + 1) * 10];
  if (b < B3) return [1000 + (b - B2) * 100, 1000 + (b - B2 + 1) * 100];
  return [3000, 5000];
}

export type Hist = Record<number, number>;

export function histAdd(h: Hist, ms: number, count = 1): void {
  const b = binOf(ms);
  h[b] = (h[b] ?? 0) + count;
}

export function histMerge(into: Hist, from: Hist): Hist {
  for (const [k, v] of Object.entries(from)) {
    const b = Number(k);
    into[b] = (into[b] ?? 0) + v;
  }
  return into;
}

export function histParse(s: string | null | undefined): Hist {
  if (!s) return {};
  try {
    const o = JSON.parse(s) as Record<string, number>;
    const out: Hist = {};
    for (const [k, v] of Object.entries(o)) if (typeof v === "number" && v > 0) out[Number(k)] = v;
    return out;
  } catch {
    return {};
  }
}

export function histTotal(h: Hist): number {
  let n = 0;
  for (const v of Object.values(h)) n += v;
  return n;
}

/** Quantile from a histogram (linear interpolation inside the bin). */
export function histQuantile(h: Hist, q: number): number | null {
  const n = histTotal(h);
  if (n === 0) return null;
  const target = q * n;
  let cum = 0;
  const bins = Object.keys(h)
    .map(Number)
    .sort((a, b) => a - b);
  for (const b of bins) {
    const c = h[b];
    if (cum + c >= target) {
      const [lo, hi] = binRange(b);
      const frac = c === 0 ? 0 : (target - cum) / c;
      return lo + (hi - lo) * Math.min(1, Math.max(0, frac));
    }
    cum += c;
  }
  const [lo] = binRange(bins[bins.length - 1]);
  return lo;
}

/** Share (0..100) of samples strictly slower than `ms` (ties in the same bin count half). */
export function histBetterThanPct(h: Hist, ms: number): number | null {
  const n = histTotal(h);
  if (n === 0) return null;
  const mine = binOf(ms);
  let worse = 0;
  let same = 0;
  for (const [k, v] of Object.entries(h)) {
    const b = Number(k);
    if (b > mine) worse += v;
    else if (b === mine) same += v;
  }
  return Math.round(((worse + same / 2) / n) * 100);
}

export function round1(v: number | null): number | null {
  return v === null ? null : Math.round(v * 10) / 10;
}

export function roundInt(v: number | null): number | null {
  return v === null ? null : Math.round(v);
}
