import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { aggregateBuckets, currentBuckets } from "../src/crowd/data";
import { tonightHours } from "../src/routes/community";
import {
  binOf,
  binRange,
  histAdd,
  histBetterThanPct,
  histQuantile,
  median,
  quantile,
  type Hist,
} from "../src/lib/stats";
import { HOUR, MINUTE, hourBucket, pkHour } from "../src/lib/time";
import { call, freshDb, jsonOf, rows, uuid } from "./helpers";

beforeEach(freshDb);

function summary(over: Record<string, unknown> = {}) {
  return {
    installId: uuid(),
    appVersion: "1.0.0",
    kind: "full",
    ispAsn: 17557,
    ispId: null,
    city: "Lahore",
    hour: 21,
    weekday: 5,
    regions: [
      { regionId: "me", medianMs: 80, jitterMs: 3, lossPct: 0, source: "estimate" },
      { regionId: "eu", medianMs: 150, jitterMs: 5, lossPct: 0, source: "estimate" },
    ],
    bufferbloatGrade: "B",
    score: 77,
    wired: true,
    at: new Date().toISOString(),
    ...over,
  };
}

let seq = 0;
async function insertRaw(o: {
  install?: string;
  at: number;
  localHour?: number;
  ispId?: string;
  asn?: number;
  city?: string;
  region?: string;
  ms: number;
  jitter?: number | null;
}) {
  await env.DB.prepare(
    `INSERT INTO results (install_hash, created_at, bucket, local_hour, weekday, kind, isp_id, isp_asn, city, region_id,
       median_ms, jitter_ms, loss_pct, source, bufferbloat, score, wired, app_version)
     VALUES (?, ?, ?, ?, 1, 'full', ?, ?, ?, ?, ?, ?, 0, 'estimate', NULL, 80, 1, '1.0.0')`,
  )
    .bind(
      o.install ?? `h${seq++}`,
      o.at,
      hourBucket(o.at),
      o.localHour ?? pkHour(o.at),
      o.ispId ?? "ptcl",
      o.asn ?? 17557,
      o.city ?? "Lahore",
      o.region ?? "me",
      o.ms,
      o.jitter === undefined ? 4 : o.jitter,
    )
    .run();
}

describe("statistics maths", () => {
  it("exact quantiles", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(quantile([10, 20, 30, 40, 50], 0.25)).toBe(20);
    expect(quantile([], 0.5)).toBeNull();
  });

  it("histogram bins cover the range without gaps", () => {
    for (const ms of [0, 1.9, 2, 299.9, 300, 999, 1000, 2999, 3000, 9000]) {
      const [lo, hi] = binRange(binOf(ms));
      expect(ms >= lo || ms >= 3000).toBe(true);
      expect(ms < hi || ms >= 3000).toBe(true);
    }
  });

  it("histogram quantiles stay within 2 ms of the exact value", () => {
    const values = Array.from({ length: 400 }, (_, i) => 40 + ((i * 37) % 120) + (i % 7) * 0.3);
    const h: Hist = {};
    values.forEach((v) => histAdd(h, v));
    for (const q of [0.25, 0.5, 0.75]) {
      expect(Math.abs(histQuantile(h, q)! - quantile(values, q)!)).toBeLessThanOrEqual(2);
    }
  });

  it("betterThanPct counts slower samples", () => {
    const h: Hist = {};
    [50, 60, 70, 80, 90, 100, 110, 120, 130, 140].forEach((v) => histAdd(h, v));
    expect(histBetterThanPct(h, 75)).toBe(70);
    expect(histBetterThanPct(h, 20)).toBe(100);
    expect(histBetterThanPct(h, 500)).toBe(0);
  });
});

describe("POST /v1/results", () => {
  it("stores one anonymous row per measured region", async () => {
    const res = await call("/v1/results", { body: summary() });
    expect(res.status).toBe(200);
    expect(await jsonOf(res)).toEqual({ accepted: true });
    const r = await rows<{ isp_id: string; isp_asn: number; city: string; region_id: string; median_ms: number; install_hash: string }>(
      "SELECT * FROM results ORDER BY region_id",
    );
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ isp_id: "ptcl", isp_asn: 17557, city: "Lahore", region_id: "eu", median_ms: 150 });
    expect(r[0].install_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("maps ISP by id or ASN and canonicalises the city", async () => {
    await call("/v1/results", { body: summary({ ispAsn: 24440, ispId: null, city: "  karachi " }) });
    await call("/v1/results", { body: summary({ ispAsn: null, ispId: "nayatel", city: "Atlantis" }) });
    const r = await rows<{ isp_id: string; city: string }>("SELECT DISTINCT isp_id, city FROM results ORDER BY isp_id");
    expect(r).toEqual([
      { isp_id: "nayatel", city: "" },
      { isp_id: "stormfiber", city: "Karachi" },
    ]);
  });

  it("rejects invalid summaries", async () => {
    const bad = [
      { hour: 24 },
      { weekday: 7 },
      { kind: "huge" },
      { score: 101 },
      { regions: [] },
      { regions: [{ regionId: "me", medianMs: 50, jitterMs: 1, lossPct: 0, source: "estimate" }, { regionId: "me", medianMs: 60, jitterMs: 1, lossPct: 0, source: "estimate" }] },
      { regions: [{ regionId: "me", medianMs: 50, jitterMs: 1, lossPct: 0, source: "guess" }] },
      { regions: [{ regionId: "me", medianMs: 99999, jitterMs: 1, lossPct: 0, source: "estimate" }] },
      { wired: "yes" },
      { publicIp: "1.2.3.4" },
    ];
    for (const over of bad) expect((await call("/v1/results", { body: summary(over) })).status, JSON.stringify(over)).toBe(400);
  });

  it("ignores stale uploads and caps each install at 20 per hour", async () => {
    const stale = await jsonOf(await call("/v1/results", { body: summary({ at: new Date(Date.now() - 8 * HOUR).toISOString() }) }));
    expect(stale).toEqual({ accepted: false, reason: "stale" });
    const id = uuid();
    for (let i = 0; i < 20; i++) expect((await call("/v1/results", { body: summary({ installId: id }), ip: `81.2.${i}.1` })).status).toBe(200);
    expect((await call("/v1/results", { body: summary({ installId: id }), ip: "81.2.99.1" })).status).toBe(429);
  });
});

describe("hourly aggregation", () => {
  it("aggregates raw rows into hourly histograms idempotently", async () => {
    const now = Date.now();
    const at = now - 2 * HOUR;
    const vals = [70, 72, 75, 80, 95];
    for (const [i, ms] of vals.entries()) await insertRaw({ at: at + i * 1000, ms, install: `i${i % 4}`, localHour: 19 });
    await insertRaw({ at, ms: 200, ispId: "stormfiber", asn: 9541, localHour: 19 });
    const b = hourBucket(at);
    await aggregateBuckets(env, [b]);
    await aggregateBuckets(env, [b]); // idempotent
    const r = await rows<{ isp_id: string; n: number; installs: number; median_ms: number; sum_ms: number; hist: string; local_hour: number }>(
      "SELECT * FROM results_hourly WHERE bucket = ? ORDER BY isp_id",
      b,
    );
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ isp_id: "ptcl", n: 5, installs: 4, median_ms: 75, sum_ms: 392, local_hour: 19 });
    const hist = JSON.parse(r[0].hist) as Record<string, number>;
    expect(Object.values(hist).reduce((a, b) => a + b, 0)).toBe(5);
    expect(currentBuckets(now)).toEqual([hourBucket(now) - 1, hourBucket(now)]);
  });
});

describe("GET /v1/stats", () => {
  async function seed() {
    const now = Date.now();
    const base = now - 2 * 24 * HOUR;
    const buckets = new Set<number>();
    // 20 samples 60..98 at local hour 21, 10 samples 100..118 at local hour 22 (PTCL, Lahore, ME)
    for (let i = 0; i < 20; i++) {
      const at = base + i * 60_000;
      await insertRaw({ at, ms: 60 + i * 2, localHour: 21 });
      buckets.add(hourBucket(at));
    }
    for (let i = 0; i < 10; i++) {
      const at = base + HOUR + i * 60_000;
      await insertRaw({ at, ms: 100 + i * 2, localHour: 22 });
      buckets.add(hourBucket(at));
    }
    // another ISP / city that must be filtered out
    await insertRaw({ at: base, ms: 300, ispId: "nayatel", asn: 23674, city: "Islamabad", localHour: 21 });
    buckets.add(hourBucket(base));
    await aggregateBuckets(env, [...buckets]);
    // recent raw rows (last 30 min) for last30MinMedianMs
    for (const ms of [90, 95, 100]) await insertRaw({ at: now - 5 * MINUTE, ms });
    return now;
  }

  it("returns medians, quartiles, byHour, last-30-min median, percentileOf and bestTimeTonight", async () => {
    const now = await seed();
    const res = await call("/v1/stats?asn=17557&city=Lahore&region=me&ms=80");
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body.asn).toBe(17557);
    expect(body.city).toBe("Lahore");
    expect(body.regions).toHaveLength(1);
    const me = body.regions[0];
    // exact: values 60..98 step 2 (20) + 100..118 step 2 (10): sorted 30 values, median ~ (88+90)/2
    expect(me.samples).toBe(30);
    expect(Math.abs(me.medianMs - 89)).toBeLessThanOrEqual(2);
    expect(Math.abs(me.p25Ms - 74)).toBeLessThanOrEqual(2);
    expect(Math.abs(me.p75Ms - 104)).toBeLessThanOrEqual(2);
    expect(me.byHour).toHaveLength(24);
    expect(Math.abs(me.byHour[21] - 79)).toBeLessThanOrEqual(2);
    expect(Math.abs(me.byHour[22] - 109)).toBeLessThanOrEqual(2);
    expect(me.byHour[3]).toBeNull();
    expect(me.last30MinMedianMs).toBe(95);
    expect(body.percentileOf).toEqual([{ regionId: "me", ms: 80, betterThanPct: expect.any(Number) }]);
    expect(body.percentileOf[0].betterThanPct).toBeGreaterThanOrEqual(60);
    expect(body.percentileOf[0].betterThanPct).toBeLessThanOrEqual(70);
    const tonight = tonightHours(pkHour(now));
    const expectedHour = tonight.includes(21) ? 21 : tonight.includes(22) ? 22 : null;
    if (expectedHour === null) expect(body.bestTimeTonight).toBeNull();
    else expect(body.bestTimeTonight).toMatchObject({ regionId: "me", hour: expectedHour });
  });

  it("returns every region with nulls when there is not enough data (k-anonymity)", async () => {
    await insertRaw({ at: Date.now() - 3 * HOUR, ms: 50, ispId: "zong", asn: 59257 });
    await aggregateBuckets(env, [hourBucket(Date.now() - 3 * HOUR)]);
    const body = await jsonOf(await call("/v1/stats?asn=59257"));
    expect(body.regions).toHaveLength(7);
    const me = body.regions.find((r: { regionId: string }) => r.regionId === "me");
    expect(me).toMatchObject({ samples: 1, medianMs: null, p25Ms: null, last30MinMedianMs: null });
    expect(body.bestTimeTonight).toBeNull();
    expect(body.percentileOf).toBeUndefined();
  });

  it("validates query parameters", async () => {
    expect((await call("/v1/stats?asn=abc")).status).toBe(400);
    expect((await call("/v1/stats?region=mars")).status).toBe(400);
  });
});

describe("GET /v1/rankings", () => {
  it("ranks ISPs in a city by median ping, hiding ISPs with too few samples", async () => {
    const at = Date.now() - 5 * HOUR;
    for (let i = 0; i < 6; i++) await insertRaw({ at: at + i, ms: 70 + i, ispId: "nayatel", asn: 23674, jitter: 2 });
    for (let i = 0; i < 6; i++) await insertRaw({ at: at + i, ms: 50 + i, ispId: "stormfiber", asn: 9541, jitter: 1 });
    for (let i = 0; i < 6; i++) await insertRaw({ at: at + i, ms: 90 + i, ispId: "ptcl", jitter: 6 });
    for (let i = 0; i < 2; i++) await insertRaw({ at: at + i, ms: 40, ispId: "zong", asn: 59257 });
    for (let i = 0; i < 6; i++) await insertRaw({ at: at + i, ms: 30, ispId: "ptcl", city: "Karachi" });
    await aggregateBuckets(env, [hourBucket(at)]);
    const body = await jsonOf(await call("/v1/rankings?city=Lahore&region=me"));
    expect(body.city).toBe("Lahore");
    expect(body.region).toBe("me");
    expect(body.isps.map((x: { ispId: string }) => x.ispId)).toEqual(["stormfiber", "nayatel", "ptcl"]);
    expect(body.isps[0]).toMatchObject({ brand: "StormFiber", samples: 6 });
    expect(Math.abs(body.isps[0].medianMs - 52.5)).toBeLessThanOrEqual(2);
    expect(body.isps[2].jitterMs).toBeGreaterThan(body.isps[0].jitterMs);
    const unknownCity = await jsonOf(await call("/v1/rankings?city=Atlantis"));
    expect(unknownCity.isps).toEqual([]);
  });
});

describe("GET /v1/regions/status", () => {
  it("reports ok / unknown per region without any IPs", async () => {
    for (let i = 0; i < 5; i++) await insertRaw({ at: Date.now() - 10 * MINUTE, ms: 80 + i });
    const body = await jsonOf(await call("/v1/regions/status"));
    expect(body.regions).toHaveLength(7);
    expect(body.regions.find((r: { regionId: string }) => r.regionId === "me")).toEqual({ regionId: "me", status: "ok", medianMs: 82, sample: 5 });
    expect(body.regions.find((r: { regionId: string }) => r.regionId === "eu")).toEqual({ regionId: "eu", status: "unknown", medianMs: null, sample: 0 });
  });
});
