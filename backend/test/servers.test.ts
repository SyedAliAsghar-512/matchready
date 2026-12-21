import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { isPublicIp, parseIp, formatIPv6, parseIPv6 } from "../src/lib/ip";
import { APP_HEADERS, call, freshDb, jsonOf, mockFetch, ripeResponder, rows, uuid } from "./helpers";

const TENCENT_IP = "43.131.10.20";
const AWS_IP = "15.185.33.44";
const RESIDENTIAL_IP = "39.32.1.2";

function report(over: Record<string, unknown> = {}) {
  return {
    installId: uuid(),
    appVersion: "1.0.0",
    ip: TENCENT_IP,
    regionId: "me",
    kind: "match",
    mode: "tdm",
    ispAsn: 17557,
    city: "Lahore",
    setup: "wired-through-pc",
    gameMs: 82,
    measuredMs: 79,
    rttFromCaptureMs: 80,
    at: new Date().toISOString(),
    ...over,
  };
}

let fetchMock: ReturnType<typeof mockFetch>;
beforeEach(async () => {
  await freshDb();
  fetchMock = mockFetch(
    ripeResponder({
      [TENCENT_IP]: { asn: 132203, holder: "TENCENT-NET-AP-CN - Tencent Building", city: "Riyadh", country: "SA" },
      [AWS_IP]: { asn: 16509, holder: "AMAZON-02 - Amazon.com, Inc.", city: "Manama", country: "BH" },
      [RESIDENTIAL_IP]: { asn: 17557, holder: "PKTELECOM-AS-PK - Pakistan Telecom", city: "Lahore", country: "PK" },
    }),
  );
});
afterEach(() => vi.restoreAllMocks());

describe("IP validation helpers", () => {
  it("rejects private, reserved and bogon ranges", () => {
    for (const ip of [
      "10.1.2.3", "172.16.5.4", "192.168.1.1", "127.0.0.1", "100.64.1.1", "169.254.3.3", "0.1.2.3",
      "192.0.2.1", "198.51.100.7", "203.0.113.9", "224.0.0.1", "255.255.255.255", "198.18.0.1",
      "::1", "fe80::1", "fc00::1", "fd12:3456::1", "2001:db8::1", "ff02::1", "::ffff:192.168.1.1", "2002::1",
    ]) {
      expect(isPublicIp(parseIp(ip)!), ip).toBe(false);
    }
    for (const ip of ["43.131.10.20", "8.8.8.8", "2600:1f18::1", "2a00:1450:4001::1", "::ffff:8.8.8.8"]) {
      expect(isPublicIp(parseIp(ip)!), ip).toBe(true);
    }
  });

  it("parses and canonicalises addresses strictly", () => {
    expect(parseIp("1.2.3")).toBeNull();
    expect(parseIp("01.2.3.4")).toBeNull();
    expect(parseIp("256.1.1.1")).toBeNull();
    expect(parseIp("1:2:3:4:5:6:7:8:9")).toBeNull();
    expect(parseIp("2001:DB8:0:0:0:0:0:1")!.text).toBe("2001:db8::1");
    expect(formatIPv6(parseIPv6("::ffff:1.2.3.4")!)).toBe("::ffff:102:304");
  });
});

describe("POST /v1/servers/report", () => {
  it("accepts a hosting-ASN server, then verifies it after 3 distinct installs", async () => {
    const r1 = await jsonOf(await call("/v1/servers/report", { body: report() }));
    expect(r1).toEqual({ accepted: true, verified: false });
    const r2 = await jsonOf(await call("/v1/servers/report", { body: report() }));
    expect(r2).toEqual({ accepted: true, verified: false });
    const r3 = await jsonOf(await call("/v1/servers/report", { body: report() }));
    expect(r3).toEqual({ accepted: true, verified: true });
    const [srv] = await rows<{ reporters: number; verified: number; owner: string; asn: number; city: string; country: string; status: string }>(
      "SELECT * FROM servers WHERE ip = ?",
      TENCENT_IP,
    );
    expect(srv).toMatchObject({ reporters: 3, verified: 1, owner: "Tencent Cloud", asn: 132203, city: "Riyadh", country: "SA", status: "active" });
  });

  it("allows one report per install + ip per hour (spam rejection)", async () => {
    const id = uuid();
    expect(await jsonOf(await call("/v1/servers/report", { body: report({ installId: id }) }))).toMatchObject({ accepted: true });
    expect(await jsonOf(await call("/v1/servers/report", { body: report({ installId: id }) }))).toEqual({
      accepted: false,
      verified: false,
      reason: "duplicate",
    });
    // The same install repeating three times never verifies a server.
    await call("/v1/servers/report", { body: report({ installId: id }) });
    const [srv] = await rows<{ reporters: number; verified: number }>("SELECT reporters, verified FROM servers");
    expect(srv).toEqual({ reporters: 1, verified: 0 });
  });

  it("rejects private / bogon IPs without any lookup", async () => {
    for (const ip of ["192.168.1.1", "10.0.0.8", "100.64.0.1", "203.0.113.5", "fe80::1"]) {
      const body = await jsonOf(await call("/v1/servers/report", { body: report({ ip }) }));
      expect(body, ip).toEqual({ accepted: false, verified: false, reason: "private-ip" });
    }
    expect(fetchMock.calls).toHaveLength(0);
    expect(await rows("SELECT * FROM server_reports")).toHaveLength(0);
  });

  it("rejects IPs that are not on a hosting / cloud ASN", async () => {
    const body = await jsonOf(await call("/v1/servers/report", { body: report({ ip: RESIDENTIAL_IP }) }));
    expect(body).toEqual({ accepted: false, verified: false, reason: "not-hosting-asn" });
    expect(await rows("SELECT * FROM servers")).toHaveLength(0);
  });

  it("honours the HOSTING_ASNS_EXTRA allow-list", async () => {
    const { handle } = await import("../src/index");
    const { createExecutionContext } = await import("cloudflare:test");
    const req = new Request("https://api.test/v1/servers/report", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "81.2.69.1" },
      body: JSON.stringify(report({ ip: RESIDENTIAL_IP })),
    });
    const res = await handle(req, { ...env, HOSTING_ASNS_EXTRA: "AS17557, 1234" }, createExecutionContext());
    expect(await res.json()).toMatchObject({ accepted: true });
  });

  it("assigns the region by majority vote of distinct reporters", async () => {
    await call("/v1/servers/report", { body: report({ ip: AWS_IP, regionId: "eu" }) });
    for (let i = 0; i < 3; i++) await call("/v1/servers/report", { body: report({ ip: AWS_IP, regionId: "me" }) });
    let [srv] = await rows<{ region_id: string }>("SELECT region_id FROM servers WHERE ip = ?", AWS_IP);
    expect(srv.region_id).toBe("me"); // 3 vs 1
    // A single install flooding "eu" counts once (one report per hour, distinct installs).
    const spammer = uuid();
    for (let i = 0; i < 5; i++) await call("/v1/servers/report", { body: report({ ip: AWS_IP, regionId: "eu", installId: spammer }) });
    [srv] = await rows<{ region_id: string }>("SELECT region_id FROM servers WHERE ip = ?", AWS_IP);
    expect(srv.region_id).toBe("me"); // 3 vs 2
    await call("/v1/servers/report", { body: report({ ip: AWS_IP, regionId: "eu" }) });
    await call("/v1/servers/report", { body: report({ ip: AWS_IP, regionId: "eu" }) });
    [srv] = await rows<{ region_id: string }>("SELECT region_id FROM servers WHERE ip = ?", AWS_IP);
    expect(srv.region_id).toBe("eu"); // 4 distinct installs (eu) vs 3 (me)
  });

  it("validates the body strictly", async () => {
    const bad: [Record<string, unknown>, string][] = [
      [{ installId: "not-a-uuid" }, "installId"],
      [{ regionId: "mars" }, "regionId"],
      [{ kind: "lobby" }, "kind"],
      [{ setup: "wifi" }, "setup"],
      [{ gameMs: -5 }, "gameMs"],
      [{ gameMs: "80" }, "gameMs"],
      [{ ip: "999.1.1.1" }, "ip"],
      [{ at: "yesterday" }, "at"],
      [{ extra: 1 }, "extra"],
    ];
    for (const [over, field] of bad) {
      const res = await call("/v1/servers/report", { body: report(over) });
      expect(res.status, field).toBe(400);
      expect((await jsonOf(res)).field).toContain(field);
    }
    expect((await call("/v1/servers/report", { body: "{not json" })).status).toBe(400);
    expect((await call("/v1/servers/report", { body: "x".repeat(5000) })).status).toBe(413);
  });

  it("reports a lookup failure gracefully", async () => {
    vi.restoreAllMocks();
    mockFetch(() => new Response("down", { status: 503 }));
    const body = await jsonOf(await call("/v1/servers/report", { body: report() }));
    expect(body).toEqual({ accepted: false, verified: false, reason: "asn-unknown" });
  });

  it("accepts PUBG MOBILE's Pakistani servers that have no public owner", async () => {
    vi.restoreAllMocks();
    mockFetch(() => new Response("down", { status: 503 }));
    const body = await jsonOf(await call("/v1/servers/report", { body: report({ ip: "43.245.206.89", regionId: "me" }) }));
    expect(body).toEqual({ accepted: true, verified: false });
    const [row] = await rows<{ owner: string | null; country: string | null; region_id: string }>("SELECT * FROM servers WHERE ip = '43.245.206.89'");
    expect(row.owner).toBe("Multinet Broadband");
    expect(row.country).toBe("PK");
    expect(row.region_id).toBe("me");
  });
});

describe("GET /v1/servers", () => {
  it("is app-only", async () => {
    const res = await call("/v1/servers?region=me");
    expect(res.status).toBe(403);
  });

  it("lists servers with status / confidence", async () => {
    for (let i = 0; i < 3; i++) await call("/v1/servers/report", { body: report() });
    await call("/v1/servers/report", { body: report({ ip: AWS_IP, regionId: "eu" }) });
    const res = await call("/v1/servers?region=me", { headers: APP_HEADERS });
    expect(res.status).toBe(200);
    const { servers } = await jsonOf(res);
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({
      ip: TENCENT_IP, regionId: "me", kind: "match", owner: "Tencent Cloud", asn: 132203, city: "Riyadh",
      country: "SA", verified: true, reports: 3, confidence: "medium", mode: "tdm", status: "active",
    });
    const all = await jsonOf(await call("/v1/servers", { headers: APP_HEADERS }));
    expect(all.servers).toHaveLength(2);
    expect(all.servers.find((s: { ip: string }) => s.ip === AWS_IP).status).toBe("new");
  });

  it("marks servers not seen for 14 days as stale", async () => {
    await call("/v1/servers/report", { body: report() });
    await env.DB.prepare("UPDATE servers SET last_seen = ?").bind(Date.now() - 15 * 86400_000).run();
    const { servers } = await jsonOf(await call("/v1/servers", { headers: APP_HEADERS }));
    expect(servers[0].status).toBe("stale");
  });

  it("rejects an unknown region", async () => {
    expect((await call("/v1/servers?region=xx", { headers: APP_HEADERS })).status).toBe(400);
  });
});
