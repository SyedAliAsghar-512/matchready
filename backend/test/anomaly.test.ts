import { beforeEach, describe, expect, it } from "vitest";
import { createExecutionContext, createScheduledController, env } from "cloudflare:test";
import worker from "../src/index";
import { ANOMALY, isAnomalous, runAnomalyDetection } from "../src/crowd/anomaly";
import { aggregateBuckets } from "../src/crowd/data";
import { HOUR, MINUTE, hourBucket } from "../src/lib/time";
import { freshDb, rows } from "./helpers";

beforeEach(freshDb);

let seq = 0;
async function raw(at: number, ispId: string, ms: number, install = `inst-${seq++}`, region = "me") {
  await env.DB.prepare(
    `INSERT INTO results (install_hash, created_at, bucket, local_hour, weekday, kind, isp_id, isp_asn, city, region_id,
       median_ms, jitter_ms, loss_pct, source, score, wired)
     VALUES (?, ?, ?, 21, 1, 'quick', ?, 0, 'Lahore', ?, ?, 2, 0, 'estimate', 80, 1)`,
  )
    .bind(install, at, hourBucket(at), ispId, region, ms)
    .run();
}

const BASE_MS: Record<string, number> = { ptcl: 70, stormfiber: 60, nayatel: 66 };

/** Same-hour baseline for the previous 7 days (and the next 2 hours, so later runs still have one). */
async function seedBaseline(now: number) {
  const b = hourBucket(now);
  const buckets: number[] = [];
  for (let k = 1; k <= 7; k++) {
    for (const shift of [0, 1, 2]) {
      const bucket = b + shift - 24 * k;
      buckets.push(bucket);
      for (const [isp, ms] of Object.entries(BASE_MS)) {
        for (let i = 0; i < 2; i++) await raw(bucket * HOUR + 10 * MINUTE + i, isp, ms + i);
      }
    }
  }
  await aggregateBuckets(env, buckets);
}

/** `installs` distinct players on `isp` in the last 30 minutes. */
async function seedCurrent(now: number, isp: string, ms: number, installs: number) {
  for (let i = 0; i < installs; i++) await raw(now - 20 * MINUTE + i * 60_000, isp, ms);
}

describe("threshold rule (+35 ms or +40%)", () => {
  it("matches the contract exactly", () => {
    expect(isAnomalous(135, 100)).toBe(true); // +35 ms
    expect(isAnomalous(134, 100)).toBe(false); // +34 ms and +34%
    expect(isAnomalous(94, 60)).toBe(true); // +34 ms but +57%
  });
  it("percentage branch", () => {
    expect(isAnomalous(57, 40)).toBe(false); // +17 ms = +42.5%, but below the 20 ms floor
    expect(isAnomalous(60, 40)).toBe(true); // +20 ms = +50%
    expect(isAnomalous(55, 40)).toBe(false); // +15 ms = +37.5%
    expect(isAnomalous(130, 100)).toBe(false); // +30 ms = +30%
    expect(isAnomalous(135, 100)).toBe(true); // +35 ms
  });
});

describe("crowd anomaly detection", () => {
  it("creates an ISP incident with a human title when one ISP rises", async () => {
    const now = Date.now();
    await seedBaseline(now);
    await seedCurrent(now, "ptcl", 120, 10);
    await seedCurrent(now, "stormfiber", 61, 9);
    await seedCurrent(now, "nayatel", 67, 8);
    const report = await runAnomalyDetection(env, now);
    expect(report.gameRegions).toEqual([]);
    expect(report.created).toHaveLength(1);
    const [inc] = await rows<{ kind: string; status: string; title: string; isps: string; regions: string; added_ms: number; origin: string; topic: string }>(
      "SELECT * FROM incidents",
    );
    expect(inc).toMatchObject({ kind: "isp", status: "active", origin: "crowd", topic: "isp:ptcl:me", isps: '["ptcl"]', regions: '["me"]' });
    expect(inc.title).toMatch(/^PTCL users: \+\d{2} ms to Middle East since \d{1,2}:\d{2} (AM|PM)$/);
    expect(Math.abs(inc.added_ms - 50)).toBeLessThanOrEqual(2);
    const ptcl = report.evaluations.find((e) => e.ispId === "ptcl")!;
    expect(ptcl).toMatchObject({ installs: 10, evaluated: true, anomalous: true });
    expect(report.evaluations.find((e) => e.ispId === "stormfiber")).toMatchObject({ evaluated: true, anomalous: false });
  });

  it("needs at least 8 distinct installs", async () => {
    const now = Date.now();
    await seedBaseline(now);
    await seedCurrent(now, "ptcl", 200, ANOMALY.MIN_INSTALLS - 2);
    // Many rows from ONE install do not count as many players.
    for (let i = 0; i < 20; i++) await raw(now - 10 * MINUTE, "ptcl", 200, "same-install");
    const report = await runAnomalyDetection(env, now);
    expect(report.created).toEqual([]);
    expect(report.evaluations.find((e) => e.ispId === "ptcl")).toMatchObject({ installs: 7, samples: 26, evaluated: false });
  });

  it("does nothing without a same-hour baseline", async () => {
    const now = Date.now();
    await seedCurrent(now, "ptcl", 200, 12);
    const report = await runAnomalyDetection(env, now);
    expect(report.created).toEqual([]);
    expect(report.evaluations[0]).toMatchObject({ evaluated: false });
  });

  it("creates a single 'game' incident when every ISP rises together", async () => {
    const now = Date.now();
    await seedBaseline(now);
    await seedCurrent(now, "ptcl", 120, 9);
    await seedCurrent(now, "stormfiber", 110, 9);
    await seedCurrent(now, "nayatel", 115, 8);
    const report = await runAnomalyDetection(env, now);
    expect(report.gameRegions).toEqual(["me"]);
    const incs = await rows<{ kind: string; topic: string; title: string; isps: string }>("SELECT * FROM incidents");
    expect(incs).toHaveLength(1);
    expect(incs[0]).toMatchObject({ kind: "game", topic: "game:me", isps: "[]" });
    expect(incs[0].title).toMatch(/^Middle East game servers: \+\d+ ms for all ISPs since /);
  });

  it("extends the open incident and auto-resolves 30 minutes after returning to baseline", async () => {
    const now = Date.now();
    await seedBaseline(now);
    await seedCurrent(now, "ptcl", 120, 10);
    const first = await runAnomalyDetection(env, now);
    const id = first.created[0];
    expect(id).toBeTruthy();

    // 10 minutes later, still high -> extended, not duplicated.
    await seedCurrent(now + 10 * MINUTE, "ptcl", 125, 10);
    const second = await runAnomalyDetection(env, now + 10 * MINUTE);
    expect(second.created).toEqual([]);
    expect(second.extended).toEqual([id]);

    // Back to normal: first normal run starts the clock, 30+ minutes later it resolves.
    const t1 = now + 50 * MINUTE;
    await seedCurrent(t1, "ptcl", 71, 10);
    const third = await runAnomalyDetection(env, t1);
    expect(third.resolved).toEqual([]);
    const [inc] = await rows<{ status: string; normal_since: number | null }>("SELECT status, normal_since FROM incidents WHERE id = ?", id);
    expect(inc).toMatchObject({ status: "active", normal_since: t1 });

    const t2 = t1 + 31 * MINUTE;
    await seedCurrent(t2, "ptcl", 70, 10);
    const fourth = await runAnomalyDetection(env, t2);
    expect(fourth.resolved).toEqual([id]);
    const [done] = await rows<{ status: string; resolved_at: string | null }>("SELECT status, resolved_at FROM incidents WHERE id = ?", id);
    expect(done.status).toBe("resolved");
    expect(done.resolved_at).not.toBeNull();
  });

  it("resolves an incident when there is no data at all for 2 hours", async () => {
    const now = Date.now();
    await seedBaseline(now);
    await seedCurrent(now, "ptcl", 130, 10);
    const { created } = await runAnomalyDetection(env, now);
    const later = await runAnomalyDetection(env, now + 2 * HOUR + MINUTE);
    expect(later.resolved).toEqual(created);
  });

  it("runs from the */10 cron trigger", async () => {
    const now = Date.now();
    await seedBaseline(now);
    await seedCurrent(now, "ptcl", 140, 10);
    const ctrl = createScheduledController({ cron: "*/10 * * * *", scheduledTime: now });
    await worker.scheduled(ctrl, env, createExecutionContext());
    const incs = await rows<{ topic: string }>("SELECT topic FROM incidents");
    expect(incs).toEqual([{ topic: "isp:ptcl:me" }]);
    // the cron also folded the latest raw rows into hourly aggregates
    // (the seeded rows span the last 30 min, so near the top of the hour they land in the previous bucket)
    expect((await rows("SELECT * FROM results_hourly WHERE bucket IN (?, ?)", hourBucket(now), hourBucket(now - 3_600_000))).length).toBeGreaterThan(0);
  });
});
