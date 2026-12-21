// POST /v1/results — anonymous, opt-in result summaries feeding stats, rankings and anomalies.
import { canonicalCity, ispByIdOrNull, ispForAsn } from "../config";
import { installHash } from "../lib/crypto";
import { HttpError, json, readJson } from "../lib/http";
import { LIMITS, enforce, enforceKey } from "../lib/ratelimit";
import { HOUR, hourBucket } from "../lib/time";
import {
  VERSION_RE,
  arr,
  asObject,
  bool,
  installId as vInstallId,
  isoTime,
  num,
  numOrNull,
  oneOf,
  oneOfOrNull,
  onlyKeys,
  str,
  strOrNull,
} from "../lib/validate";
import type { Ctx } from "../router";

const KINDS = ["quick", "full", "deep"] as const;
const REGIONS = ["me", "asia", "eu", "krjp", "na", "sa", "af"] as const;
const SOURCES = ["estimate", "server", "game"] as const;
const GRADES = ["A+", "A", "B", "C", "D", "F"] as const;
const KEYS = [
  "installId",
  "appVersion",
  "kind",
  "ispAsn",
  "ispId",
  "city",
  "hour",
  "weekday",
  "regions",
  "bufferbloatGrade",
  "score",
  "wired",
  "at",
] as const;
const MAX_BYTES = 6 * 1024;
/** Results whose own timestamp is further than this from now are not counted (stale uploads). */
const MAX_SKEW_MS = 6 * HOUR;

export async function postResults(c: Ctx): Promise<Response> {
  const { env, now } = c;
  await enforce(env, c.request, LIMITS.results, now);
  const body = asObject(await readJson(c.request, MAX_BYTES));
  onlyKeys(body, KEYS);
  const id = vInstallId(body);
  const appVersion = str(body, "appVersion", { max: 40, pattern: VERSION_RE });
  const kind = oneOf(body, "kind", KINDS);
  const ispAsn = numOrNull(body, "ispAsn", { min: 1, max: 4294967295, int: true });
  const ispIdRaw = strOrNull(body, "ispId", { max: 32, pattern: /^[a-z0-9-]+$/ });
  const cityRaw = strOrNull(body, "city", { max: 60 });
  const hour = num(body, "hour", { min: 0, max: 23, int: true });
  const weekday = num(body, "weekday", { min: 0, max: 6, int: true });
  const regionsIn = arr(body, "regions", 1, 7);
  const grade = oneOfOrNull(body, "bufferbloatGrade", GRADES);
  const score = num(body, "score", { min: 0, max: 100 });
  const wired = bool(body, "wired");
  const at = isoTime(body, "at");

  const seen = new Set<string>();
  const regions = regionsIn.map((r, i) => {
    const o = asObject(r, `regions[${i}]`);
    onlyKeys(o, ["regionId", "medianMs", "jitterMs", "lossPct", "source"], `regions[${i}]`);
    const regionId = oneOf(o, "regionId", REGIONS);
    if (seen.has(regionId)) throw new HttpError(400, "invalid", "regions: duplicate regionId", { field: "regions" });
    seen.add(regionId);
    return {
      regionId,
      medianMs: numOrNull(o, "medianMs", { min: 0, max: 5000 }),
      jitterMs: numOrNull(o, "jitterMs", { min: 0, max: 5000 }),
      lossPct: numOrNull(o, "lossPct", { min: 0, max: 100 }),
      source: oneOf(o, "source", SOURCES),
    };
  });

  if (Math.abs(now - at) > MAX_SKEW_MS) return json({ accepted: false, reason: "stale" });
  const hash = await installHash(id);
  if (!(await enforceKey(env, hash, { bucket: "results-install", limit: 20, windowSec: 3600 }, now))) {
    return json({ accepted: false, reason: "rate-limited" }, { status: 429 });
  }

  // ISP: trust a known ispId, otherwise map the ASN through isps.json.
  const isp = ispByIdOrNull(ispIdRaw) ?? ispForAsn(ispAsn);
  const city = canonicalCity(cityRaw) ?? "";
  const rows = regions.filter((r) => r.medianMs !== null);
  if (rows.length === 0) return json({ accepted: false, reason: "no-measurements" });

  const bucket = hourBucket(now);
  await env.DB.batch(
    rows.map((r) =>
      env.DB.prepare(
        `INSERT INTO results (install_hash, created_at, bucket, local_hour, weekday, kind, isp_id, isp_asn, city, region_id,
           median_ms, jitter_ms, loss_pct, source, bufferbloat, score, wired, app_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        hash,
        now,
        bucket,
        hour,
        weekday,
        kind,
        isp?.id ?? "",
        ispAsn ?? 0,
        city,
        r.regionId,
        r.medianMs,
        r.jitterMs,
        r.lossPct,
        r.source,
        grade,
        Math.round(score),
        wired ? 1 : 0,
        appVersion,
      ),
    ),
  );
  return json({ accepted: true });
}
