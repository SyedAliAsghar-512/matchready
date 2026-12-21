// Privacy audit: exercise every write path with a recognisable client IP, then scan every
// column of every D1 table for it. The raw client IP must never be stored.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SELF, env } from "cloudflare:test";
import { aggregateBuckets, currentBuckets } from "../src/crowd/data";
import { BASE, call, freshDb, mockFetch, ripeResponder, rows, uuid } from "./helpers";

const CLIENT_IP = "81.2.69.199";
const CLIENT_IP6 = "2a02:6b8:1234:5678::199";

beforeEach(freshDb);
afterEach(() => vi.restoreAllMocks());

async function allStoredText(): Promise<string> {
  const tables = await rows<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations'",
  );
  expect(tables.length).toBeGreaterThanOrEqual(15);
  let dump = "";
  for (const t of tables) dump += JSON.stringify(await rows(`SELECT * FROM ${t.name}`));
  return dump;
}

describe("privacy", () => {
  it("never writes the caller's IP to D1 on any endpoint", async () => {
    mockFetch(
      ripeResponder({
        "43.131.10.20": { asn: 132203, city: "Riyadh", country: "SA" },
        [CLIENT_IP]: { asn: 17557, city: "Lahore", country: "PK" },
      }),
    );
    for (const ip of [CLIENT_IP, CLIENT_IP6]) {
      const id = uuid();
      const at = new Date().toISOString();
      await call("/v1/whoami", { ip, cf: { asn: 17557 } });
      await call("/v1/config", { ip });
      await call("/v1/results", {
        ip,
        body: { installId: id, appVersion: "1.0.0", kind: "full", ispAsn: 17557, ispId: null, city: "Lahore", hour: 21, weekday: 1, regions: [{ regionId: "me", medianMs: 70, jitterMs: 1, lossPct: 0, source: "estimate" }], bufferbloatGrade: "A", score: 90, wired: true, at },
      });
      await call("/v1/servers/report", {
        ip,
        body: { installId: id, appVersion: "1.0.0", ip: "43.131.10.20", regionId: "me", kind: "match", mode: "tdm", ispAsn: 17557, city: "Lahore", setup: "wired-through-pc", gameMs: 80, measuredMs: 78, rttFromCaptureMs: null, at },
      });
      // The client even sends its own IP for lookup: answered, but never cached.
      await call("/v1/ipinfo", { ip, body: { ips: [ip, "43.131.10.20"] } });
      await call("/v1/errors", { ip, body: { installId: id, appVersion: "1.0.0", os: "mac", code: "x", message: `my ip is ${ip}`, context: { publicIp: ip, note: `wan ${ip}` } } });
      await call("/v1/feedback", { ip, body: { appVersion: "1.0.0", os: "mac", message: `hello from ${ip}`, diagnostics: { ip, text: ip } } });
      await call("/v1/cert", { ip, body: { installId: id, checkSummary: { score: 90, verdict: "ready", city: ip } } });
      await call("/v1/events", { ip, body: { name: "Cup" } });
      await call("/v1/squad", { ip, body: { nickname: "Ali", regionIds: ["me"] } });
      await call("/v1/stats?region=me", { ip });
      await call("/v1/speed/down?bytes=1000", { ip }).then((r) => r.arrayBuffer());
      await SELF.fetch(`${BASE}/v1/speed/up`, { method: "POST", body: "abc", headers: { "CF-Connecting-IP": ip } });
    }
    await aggregateBuckets(env, currentBuckets(Date.now()));

    const dump = await allStoredText();
    expect(dump).not.toContain(CLIENT_IP);
    expect(dump).not.toContain("81.2.69");
    expect(dump).not.toContain(CLIENT_IP6);
    expect(dump).not.toContain("2a02:6b8");
    // Rate limiting only ever stores salted hashes.
    const keys = await rows<{ key: string }>("SELECT key FROM rate_limits");
    expect(keys.length).toBeGreaterThan(5);
    for (const k of keys) expect(k.key).toMatch(/:[0-9a-f]{64}$/);
    // Game server IPs (data-centre addresses) are of course kept.
    expect(dump).toContain("43.131.10.20");
  });
});
