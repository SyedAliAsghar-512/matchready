// Crowd data access: raw results (30 days) and hourly aggregates (long term).
import type { Env } from "../env";
import { histAdd, median, type Hist } from "../lib/stats";
import { HOUR } from "../lib/time";

/** Medians are only published with at least this many samples (k-anonymity for small groups). */
export const MIN_SAMPLES = 3;

export interface Filter {
  ispId?: string | null;
  asn?: number | null;
  city?: string | null;
  region?: string | null;
  knownIspOnly?: boolean;
}

function where(f: Filter, prefix = ""): { sql: string; binds: unknown[] } {
  const parts: string[] = [];
  const binds: unknown[] = [];
  if (f.ispId) {
    parts.push(`${prefix}isp_id = ?`);
    binds.push(f.ispId);
  } else if (f.asn) {
    parts.push(`${prefix}isp_asn = ?`);
    binds.push(f.asn);
  }
  if (f.city) {
    parts.push(`${prefix}city = ?`);
    binds.push(f.city);
  }
  if (f.region) {
    parts.push(`${prefix}region_id = ?`);
    binds.push(f.region);
  }
  if (f.knownIspOnly) parts.push(`${prefix}isp_id != ''`);
  return { sql: parts.length ? ` AND ${parts.join(" AND ")}` : "", binds };
}

export interface HourlyRow {
  bucket: number;
  local_hour: number;
  region_id: string;
  isp_id: string;
  isp_asn: number;
  city: string;
  n: number;
  installs: number;
  hist: string;
  jitter_hist: string;
}

export async function hourlyRows(env: Env, fromBucket: number, toBucket: number, f: Filter): Promise<HourlyRow[]> {
  const w = where(f);
  const { results } = await env.DB.prepare(
    `SELECT bucket, local_hour, region_id, isp_id, isp_asn, city, n, installs, hist, jitter_hist
     FROM results_hourly WHERE bucket >= ? AND bucket <= ?${w.sql}`,
  )
    .bind(fromBucket, toBucket, ...w.binds)
    .all<HourlyRow>();
  return results;
}

/** Hourly rows at the same hour of day on each of the previous `days` days. */
export async function sameHourRows(env: Env, bucket: number, days: number, f: Filter): Promise<HourlyRow[]> {
  const buckets = Array.from({ length: days }, (_, i) => bucket - 24 * (i + 1));
  const w = where(f);
  const { results } = await env.DB.prepare(
    `SELECT bucket, local_hour, region_id, isp_id, isp_asn, city, n, installs, hist, jitter_hist
     FROM results_hourly WHERE bucket IN (${buckets.map(() => "?").join(",")})${w.sql}`,
  )
    .bind(...buckets, ...w.binds)
    .all<HourlyRow>();
  return results;
}

export interface RawRow {
  region_id: string;
  isp_id: string;
  install_hash: string;
  median_ms: number;
  created_at: number;
}

export async function recentRaw(env: Env, sinceMs: number, f: Filter): Promise<RawRow[]> {
  const w = where(f);
  const { results } = await env.DB.prepare(
    `SELECT region_id, isp_id, install_hash, median_ms, created_at FROM results WHERE created_at >= ?${w.sql}`,
  )
    .bind(sinceMs, ...w.binds)
    .all<RawRow>();
  return results;
}

/**
 * Recompute results_hourly for the given hour buckets from raw rows (idempotent:
 * DELETE + INSERT in one atomic batch per bucket). Run every 10 minutes for the current and
 * previous hour, so late rows of the previous hour are always folded in.
 */
export async function aggregateBuckets(env: Env, buckets: number[]): Promise<number> {
  let groups = 0;
  for (const bucket of buckets) {
    const { results } = await env.DB.prepare(
      `SELECT local_hour, region_id, isp_id, isp_asn, city, install_hash, median_ms, jitter_ms
       FROM results WHERE bucket = ?`,
    )
      .bind(bucket)
      .all<{
        local_hour: number;
        region_id: string;
        isp_id: string;
        isp_asn: number;
        city: string;
        install_hash: string;
        median_ms: number;
        jitter_ms: number | null;
      }>();
    const map = new Map<
      string,
      {
        local_hour: number;
        region_id: string;
        isp_id: string;
        isp_asn: number;
        city: string;
        values: number[];
        installs: Set<string>;
        hist: Hist;
        jitter: Hist;
        jitterN: number;
      }
    >();
    for (const r of results) {
      const key = `${r.local_hour}|${r.region_id}|${r.isp_id}|${r.isp_asn}|${r.city}`;
      let g = map.get(key);
      if (!g) {
        g = {
          local_hour: r.local_hour,
          region_id: r.region_id,
          isp_id: r.isp_id,
          isp_asn: r.isp_asn,
          city: r.city,
          values: [],
          installs: new Set(),
          hist: {},
          jitter: {},
          jitterN: 0,
        };
        map.set(key, g);
      }
      g.values.push(r.median_ms);
      g.installs.add(r.install_hash);
      histAdd(g.hist, r.median_ms);
      if (r.jitter_ms !== null) {
        histAdd(g.jitter, r.jitter_ms);
        g.jitterN++;
      }
    }
    const stmts: D1PreparedStatement[] = [env.DB.prepare("DELETE FROM results_hourly WHERE bucket = ?").bind(bucket)];
    for (const g of map.values()) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO results_hourly (bucket, local_hour, region_id, isp_id, isp_asn, city, n, installs, sum_ms, median_ms,
             hist, jitter_n, jitter_hist) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          bucket,
          g.local_hour,
          g.region_id,
          g.isp_id,
          g.isp_asn,
          g.city,
          g.values.length,
          g.installs.size,
          g.values.reduce((a, b) => a + b, 0),
          median(g.values),
          JSON.stringify(g.hist),
          g.jitterN,
          JSON.stringify(g.jitter),
        ),
      );
    }
    // One atomic batch per bucket (D1 batches are transactions).
    await env.DB.batch(stmts);
    groups += map.size;
  }
  return groups;
}

export function currentBuckets(now: number): number[] {
  const b = Math.floor(now / HOUR);
  return [b - 1, b];
}
