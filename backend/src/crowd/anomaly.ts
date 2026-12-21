// Crowd anomaly detection (cron */10). Per (ispId, regionId): last-30-minute median of results
// vs the same-hour baseline of the previous 7 days. With >= 8 distinct installs in the window
// and a rise of +35 ms or +40% -> create/extend an 'isp' incident. If every ISP with enough data
// rises together for one region -> a 'game' incident instead. Incidents auto-resolve after
// 30 minutes back within the baseline.
import type { Env } from "../env";
import { ispByIdOrNull, regionName } from "../config";
import {
  createIncident,
  findOpenByTopic,
  resolveIncident,
  type IncidentRow,
} from "../incidents/store";
import { histMerge, histParse, histQuantile, histTotal, median, type Hist } from "../lib/stats";
import { HOUR, MINUTE, formatPkTime, hourBucket } from "../lib/time";
import { recentRaw, sameHourRows, type RawRow } from "./data";

export const ANOMALY = {
  WINDOW_MS: 30 * MINUTE,
  MIN_INSTALLS: 8,
  ABS_RISE_MS: 35,
  REL_RISE: 0.4,
  /** The +40% rule also needs at least this many ms, so tiny rises on low pings don't fire. */
  MIN_REL_RISE_MS: 20,
  BASELINE_DAYS: 7,
  MIN_BASELINE_SAMPLES: 8,
  RESOLVE_AFTER_MS: 30 * MINUTE,
  /** No data at all for this long -> resolve (cannot confirm the problem any more). */
  STALE_AFTER_MS: 2 * HOUR,
  MIN_ISPS_FOR_GAME: 2,
} as const;

/** "+35 ms, or +40% (and at least +20 ms)" over the baseline. */
export function isAnomalous(currentMs: number, baselineMs: number): boolean {
  const rise = currentMs - baselineMs;
  return rise >= ANOMALY.ABS_RISE_MS || (baselineMs > 0 && rise >= ANOMALY.MIN_REL_RISE_MS && rise >= ANOMALY.REL_RISE * baselineMs);
}

export interface Evaluation {
  ispId: string | null; // null = whole region (all ISPs)
  regionId: string;
  installs: number;
  samples: number;
  currentMs: number | null;
  baselineMs: number | null;
  baselineSamples: number;
  evaluated: boolean;
  anomalous: boolean;
  riseMs: number;
  firstRiseAt: number | null;
}

function evaluate(ispId: string | null, regionId: string, rows: RawRow[], base: Hist): Evaluation {
  const installs = new Set(rows.map((r) => r.install_hash)).size;
  const currentMs = median(rows.map((r) => r.median_ms));
  const baselineSamples = histTotal(base);
  const baselineMs = histQuantile(base, 0.5);
  const evaluated =
    installs >= ANOMALY.MIN_INSTALLS &&
    baselineSamples >= ANOMALY.MIN_BASELINE_SAMPLES &&
    currentMs !== null &&
    baselineMs !== null;
  const anomalous = evaluated && isAnomalous(currentMs!, baselineMs!);
  const riseMs = evaluated ? Math.round(currentMs! - baselineMs!) : 0;
  let firstRiseAt: number | null = null;
  if (anomalous) {
    const cutoff = baselineMs! + riseMs / 2;
    const first = rows
      .filter((r) => r.median_ms >= cutoff)
      .map((r) => r.created_at)
      .sort((a, b) => a - b)[0];
    if (first !== undefined) firstRiseAt = Math.floor(first / (5 * MINUTE)) * 5 * MINUTE;
  }
  return {
    ispId,
    regionId,
    installs,
    samples: rows.length,
    currentMs,
    baselineMs,
    baselineSamples,
    evaluated,
    anomalous,
    riseMs,
    firstRiseAt,
  };
}

export interface AnomalyReport {
  evaluations: Evaluation[];
  gameRegions: string[];
  created: string[];
  extended: string[];
  resolved: string[];
}

function ispTitle(brand: string, rise: number, region: string, since: number): string {
  return `${brand} users: +${rise} ms to ${regionName(region)} since ${formatPkTime(since)}`;
}

export async function runAnomalyDetection(env: Env, now = Date.now()): Promise<AnomalyReport> {
  const bucket = hourBucket(now);
  const [raw, base] = await Promise.all([
    recentRaw(env, now - ANOMALY.WINDOW_MS, { knownIspOnly: true }),
    sameHourRows(env, bucket, ANOMALY.BASELINE_DAYS, { knownIspOnly: true }),
  ]);

  const curByKey = new Map<string, RawRow[]>();
  const curByRegion = new Map<string, RawRow[]>();
  for (const r of raw) {
    const k = `${r.isp_id}|${r.region_id}`;
    (curByKey.get(k) ?? curByKey.set(k, []).get(k)!).push(r);
    (curByRegion.get(r.region_id) ?? curByRegion.set(r.region_id, []).get(r.region_id)!).push(r);
  }
  const baseByKey = new Map<string, Hist>();
  const baseByRegion = new Map<string, Hist>();
  for (const b of base) {
    const h = histParse(b.hist);
    const k = `${b.isp_id}|${b.region_id}`;
    histMerge(baseByKey.get(k) ?? baseByKey.set(k, {}).get(k)!, h);
    histMerge(baseByRegion.get(b.region_id) ?? baseByRegion.set(b.region_id, {}).get(b.region_id)!, h);
  }

  // Open crowd incidents must be re-evaluated even when their key has no data this run.
  const { results: openCrowd } = await env.DB.prepare(
    "SELECT * FROM incidents WHERE origin = 'crowd' AND status != 'resolved'",
  ).all<IncidentRow>();
  const keys = new Set(curByKey.keys());
  const regionsSeen = new Set(curByRegion.keys());
  for (const inc of openCrowd) {
    const t = inc.topic ?? "";
    const m = /^isp:([^:]+):([^:]+)$/.exec(t);
    if (m) keys.add(`${m[1]}|${m[2]}`);
    const g = /^game:([^:]+)$/.exec(t);
    if (g) regionsSeen.add(g[1]);
  }

  const evals = new Map<string, Evaluation>();
  for (const k of keys) {
    const [ispId, regionId] = k.split("|");
    evals.set(k, evaluate(ispId, regionId, curByKey.get(k) ?? [], baseByKey.get(k) ?? {}));
  }
  const regionEvals = new Map<string, Evaluation>();
  for (const regionId of regionsSeen) {
    regionEvals.set(regionId, evaluate(null, regionId, curByRegion.get(regionId) ?? [], baseByRegion.get(regionId) ?? {}));
  }

  // Game-side: every ISP with enough data for the region is up at the same time.
  const gameRegions: string[] = [];
  for (const regionId of regionsSeen) {
    const ev = [...evals.values()].filter((e) => e.regionId === regionId && e.evaluated);
    if (ev.length >= ANOMALY.MIN_ISPS_FOR_GAME && ev.every((e) => e.anomalous)) gameRegions.push(regionId);
  }

  const report: AnomalyReport = { evaluations: [...evals.values()], gameRegions, created: [], extended: [], resolved: [] };
  const touched = new Set<string>();

  const upsert = async (topic: string, make: (existing: IncidentRow | null) => {
    kind: "isp" | "game";
    title: (since: number) => string;
    detail: string;
    isps: string[];
    regions: string[];
    rise: number;
    since: number;
  }) => {
    const existing = await findOpenByTopic(env, topic);
    const d = make(existing);
    if (existing) {
      const since = Date.parse(existing.started_at);
      await env.DB.prepare(
        `UPDATE incidents SET status = 'active', title = ?, detail = ?, added_ms = ?, last_signal_at = ?,
           normal_since = NULL, updated_at = ? WHERE id = ?`,
      )
        .bind(d.title(since), d.detail, d.rise, now, now, existing.id)
        .run();
      report.extended.push(existing.id);
      touched.add(existing.id);
    } else {
      const id = await createIncident(
        env,
        {
          kind: d.kind,
          status: "active",
          title: d.title(d.since),
          detail: d.detail,
          isps: d.isps,
          regions: d.regions,
          startedAt: d.since,
          addedMs: d.rise,
          origin: "crowd",
          topic,
        },
        now,
      );
      report.created.push(id);
      touched.add(id);
    }
  };

  for (const regionId of gameRegions) {
    const ev = [...evals.values()].filter((e) => e.regionId === regionId && e.evaluated);
    const rise = Math.round(median(ev.map((e) => e.riseMs)) ?? 0);
    const since = Math.min(...ev.map((e) => e.firstRiseAt ?? now));
    const brands = ev.map((e) => ispByIdOrNull(e.ispId)?.brand ?? e.ispId).join(", ");
    await upsert(`game:${regionId}`, () => ({
      kind: "game",
      title: (s) => `${regionName(regionId)} game servers: +${rise} ms for all ISPs since ${formatPkTime(s)}`,
      detail:
        `Every ISP we have data for (${brands}) is seeing higher ping to ${regionName(regionId)} at the same time, ` +
        "so the problem is most likely on the game / data-centre side, not your internet.",
      isps: [],
      regions: [regionId],
      rise,
      since,
    }));
  }

  for (const e of evals.values()) {
    if (!e.anomalous || gameRegions.includes(e.regionId) || !e.ispId) continue;
    const brand = ispByIdOrNull(e.ispId)?.brand ?? e.ispId;
    await upsert(`isp:${e.ispId}:${e.regionId}`, () => ({
      kind: "isp",
      title: (s) => ispTitle(brand, e.riseMs, e.regionId, s),
      detail:
        `Players on ${brand} are getting about ${e.riseMs} ms more ping to ${regionName(e.regionId)} than usual ` +
        `for this time (now ~${Math.round(e.currentMs!)} ms, usually ~${Math.round(e.baselineMs!)} ms; ` +
        `${e.installs} players in the last 30 minutes). This looks like a ${brand} network problem, not your home setup.`,
      isps: [e.ispId!],
      regions: [e.regionId],
      rise: e.riseMs,
      since: e.firstRiseAt ?? now,
    }));
  }

  // Resolution of open crowd incidents that were not refreshed this run.
  for (const inc of openCrowd) {
    if (touched.has(inc.id)) continue;
    const t = inc.topic ?? "";
    const m = /^isp:([^:]+):([^:]+)$/.exec(t);
    const g = /^game:([^:]+)$/.exec(t);
    const ev = m ? evals.get(`${m[1]}|${m[2]}`) : g ? regionEvals.get(g[1]) : undefined;
    if (ev?.anomalous) {
      // Still high (e.g. an ISP incident while a game incident covers the region): keep it alive.
      await env.DB.prepare("UPDATE incidents SET last_signal_at = ?, normal_since = NULL, updated_at = ? WHERE id = ?")
        .bind(now, now, inc.id)
        .run();
      continue;
    }
    if (ev?.evaluated) {
      const since = inc.normal_since ?? now;
      if (now - since >= ANOMALY.RESOLVE_AFTER_MS) {
        await resolveIncident(env, inc.id, now);
        report.resolved.push(inc.id);
      } else if (inc.normal_since === null) {
        await env.DB.prepare("UPDATE incidents SET normal_since = ?, updated_at = ? WHERE id = ?")
          .bind(now, now, inc.id)
          .run();
      }
      continue;
    }
    if (now - (inc.last_signal_at ?? inc.updated_at) >= ANOMALY.STALE_AFTER_MS) {
      await resolveIncident(env, inc.id, now);
      report.resolved.push(inc.id);
    }
  }
  return report;
}
