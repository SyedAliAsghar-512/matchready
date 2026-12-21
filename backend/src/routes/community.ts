// GET /v1/stats, GET /v1/rankings, GET /v1/regions/status
import type { Env } from "../env";
import { REGION_IDS, canonicalCity, ispByIdOrNull, ispForAsn, isRegionId, type RegionId } from "../config";
import { MIN_SAMPLES, hourlyRows, recentRaw, sameHourRows, type Filter, type HourlyRow } from "../crowd/data";
import { isAnomalous } from "../crowd/anomaly";
import { hydrate, openIncidentRows } from "../incidents/store";
import { HttpError, json } from "../lib/http";
import { LIMITS, enforce } from "../lib/ratelimit";
import {
  histBetterThanPct,
  histMerge,
  histParse,
  histQuantile,
  histTotal,
  median,
  roundInt,
  type Hist,
} from "../lib/stats";
import { MINUTE, hourBucket, iso, pkHour } from "../lib/time";
import type { Ctx } from "../router";

export const STATS_WINDOW_DAYS = 14;
export const RANKINGS_WINDOW_DAYS = 7;
const PERCENTILE_MIN_SAMPLES = 5;
const RANKING_MIN_SAMPLES = 5;

function parseAsn(v: string | null): number | null {
  if (v === null || v === "") return null;
  const n = Number(v.replace(/^AS/i, ""));
  if (!Number.isInteger(n) || n <= 0 || n > 4294967295) throw new HttpError(400, "invalid", "asn: bad ASN");
  return n;
}

function parseRegion(v: string | null): RegionId | null {
  if (v === null || v === "") return null;
  if (!isRegionId(v)) throw new HttpError(400, "invalid", "region: unknown region");
  return v;
}

/** "Tonight" in Pakistan time: 18:00 .. 01:59, starting from the current hour if already evening. */
export function tonightHours(nowPkHour: number): number[] {
  const evening = [18, 19, 20, 21, 22, 23, 0, 1];
  const idx = evening.indexOf(nowPkHour);
  return idx >= 0 ? evening.slice(idx) : evening;
}

export async function stats(c: Ctx): Promise<Response> {
  const { env, now, url } = c;
  await enforce(env, c.request, LIMITS.stats, now);
  const asn = parseAsn(url.searchParams.get("asn"));
  const cityParam = url.searchParams.get("city");
  const city = canonicalCity(cityParam);
  const region = parseRegion(url.searchParams.get("region"));
  if (cityParam && !city && cityParam.length > 60) throw new HttpError(400, "invalid", "city: too long");

  const isp = ispForAsn(asn);
  const filter: Filter = { ispId: isp?.id ?? null, asn: isp ? null : asn, city: city ?? (cityParam ? "\u0000none" : null), region };
  const bucket = hourBucket(now);
  const [rows, raw] = await Promise.all([
    hourlyRows(env, bucket - STATS_WINDOW_DAYS * 24, bucket, filter),
    recentRaw(env, now - 30 * MINUTE, filter),
  ]);

  const regionList = region ? [region] : [...REGION_IDS];
  const histByRegion = new Map<string, Hist>();
  const out = regionList.map((r) => {
    const hist: Hist = {};
    const byHourHist: Hist[] = Array.from({ length: 24 }, () => ({}));
    for (const row of rows) {
      if (row.region_id !== r) continue;
      const h = histParse(row.hist);
      histMerge(hist, h);
      histMerge(byHourHist[row.local_hour] ?? {}, h);
    }
    histByRegion.set(r, hist);
    const n = histTotal(hist);
    const enough = n >= MIN_SAMPLES;
    const last = raw.filter((x) => x.region_id === r).map((x) => x.median_ms);
    return {
      regionId: r,
      medianMs: enough ? roundInt(histQuantile(hist, 0.5)) : null,
      p25Ms: enough ? roundInt(histQuantile(hist, 0.25)) : null,
      p75Ms: enough ? roundInt(histQuantile(hist, 0.75)) : null,
      samples: n,
      last30MinMedianMs: last.length >= MIN_SAMPLES ? roundInt(median(last)) : null,
      byHour: byHourHist.map((h) => (histTotal(h) >= MIN_SAMPLES ? roundInt(histQuantile(h, 0.5)) : null)),
    };
  });

  // percentileOf: ?mine=me:45,eu:120 and/or ?ms=45 (with ?region=)
  const mine: { regionId: RegionId; ms: number }[] = [];
  const msParam = url.searchParams.get("ms");
  if (msParam !== null && region) {
    const ms = Number(msParam);
    if (!Number.isFinite(ms) || ms < 0 || ms > 5000) throw new HttpError(400, "invalid", "ms: bad value");
    mine.push({ regionId: region, ms });
  }
  for (const part of (url.searchParams.get("mine") ?? "").split(",").slice(0, 7)) {
    const m = /^([a-z]{2,4}):(\d{1,4}(?:\.\d+)?)$/.exec(part.trim());
    if (m && isRegionId(m[1]) && regionList.includes(m[1]) && !mine.some((x) => x.regionId === m[1])) {
      mine.push({ regionId: m[1], ms: Number(m[2]) });
    }
  }
  const percentileOf = mine
    .map(({ regionId, ms }) => {
      const h = histByRegion.get(regionId) ?? {};
      if (histTotal(h) < PERCENTILE_MIN_SAMPLES) return null;
      return { regionId, ms, betterThanPct: histBetterThanPct(h, ms) ?? 0 };
    })
    .filter((x): x is { regionId: RegionId; ms: number; betterThanPct: number } => x !== null);

  // bestTimeTonight for the requested region (or the region with the most samples).
  const target = region ?? [...out].sort((a, b) => b.samples - a.samples)[0]?.regionId ?? null;
  let bestTimeTonight: { regionId: RegionId; hour: number; medianMs: number } | null = null;
  const tr = out.find((o) => o.regionId === target);
  if (tr) {
    for (const h of tonightHours(pkHour(now))) {
      const m = tr.byHour[h];
      if (m !== null && (bestTimeTonight === null || m < bestTimeTonight.medianMs)) {
        bestTimeTonight = { regionId: tr.regionId, hour: h, medianMs: m };
      }
    }
  }

  const body: Record<string, unknown> = {
    asn,
    city: city ?? null,
    regions: out,
    bestTimeTonight,
    updatedAt: iso(now),
  };
  if (mine.length) body.percentileOf = percentileOf;
  return json(body, { cache: "public, max-age=120" });
}

export async function rankings(c: Ctx): Promise<Response> {
  const { env, now, url } = c;
  await enforce(env, c.request, LIMITS.stats, now);
  const region = parseRegion(url.searchParams.get("region")) ?? "me";
  const cityParam = url.searchParams.get("city");
  const city = canonicalCity(cityParam);
  const bucket = hourBucket(now);
  const rows =
    cityParam && !city
      ? []
      : await hourlyRows(env, bucket - RANKINGS_WINDOW_DAYS * 24, bucket, { city, region, knownIspOnly: true });
  const byIsp = new Map<string, { hist: Hist; jitter: Hist }>();
  for (const r of rows) {
    const g = byIsp.get(r.isp_id) ?? { hist: {}, jitter: {} };
    histMerge(g.hist, histParse(r.hist));
    histMerge(g.jitter, histParse(r.jitter_hist));
    byIsp.set(r.isp_id, g);
  }
  const isps = [...byIsp.entries()]
    .map(([ispId, g]) => ({
      ispId,
      brand: ispByIdOrNull(ispId)?.brand ?? ispId,
      medianMs: roundInt(histQuantile(g.hist, 0.5)),
      jitterMs: histTotal(g.jitter) ? Math.round((histQuantile(g.jitter, 0.5) ?? 0) * 10) / 10 : null,
      samples: histTotal(g.hist),
    }))
    .filter((x) => x.samples >= RANKING_MIN_SAMPLES && x.medianMs !== null)
    .sort((a, b) => (a.medianMs ?? 0) - (b.medianMs ?? 0));
  return json({ city: city ?? null, region, isps, updatedAt: iso(now) }, { cache: "public, max-age=300" });
}

function mergeRows(rows: HourlyRow[], region: string): Hist {
  const h: Hist = {};
  for (const r of rows) if (r.region_id === region) histMerge(h, histParse(r.hist));
  return h;
}

export interface RegionStatus {
  regionId: RegionId;
  status: "ok" | "degraded" | "unknown";
  medianMs: number | null;
  sample: number;
}

export async function computeRegionStatus(env: Env, now: number): Promise<RegionStatus[]> {
  const bucket = hourBucket(now);
  const [raw, base, open] = await Promise.all([
    recentRaw(env, now - 60 * MINUTE, {}),
    sameHourRows(env, bucket, 7, {}),
    openIncidentRows(env).then((r) => hydrate(env, r)),
  ]);
  return REGION_IDS.map((regionId) => {
    const vals = raw.filter((r) => r.region_id === regionId).map((r) => r.median_ms);
    const cur = median(vals);
    const baseHist = mergeRows(base, regionId);
    const baseMed = histQuantile(baseHist, 0.5);
    const incident = open.some(
      (i) =>
        i.status === "active" &&
        (i.kind === "game" || i.kind === "cable" || i.kind === "national") &&
        i.regions.includes(regionId),
    );
    let status: RegionStatus["status"] = "unknown";
    if (incident) status = "degraded";
    else if (vals.length >= MIN_SAMPLES) {
      status =
        cur !== null && baseMed !== null && histTotal(baseHist) >= MIN_SAMPLES && isAnomalous(cur, baseMed)
          ? "degraded"
          : "ok";
    }
    return { regionId, status, medianMs: vals.length >= MIN_SAMPLES ? roundInt(cur) : null, sample: vals.length };
  });
}

export async function regionsStatus(c: Ctx): Promise<Response> {
  return json({ regions: await computeRegionStatus(c.env, c.now) }, { cache: "public, max-age=60" });
}
