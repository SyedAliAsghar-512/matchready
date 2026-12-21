import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SELF, createExecutionContext, createScheduledController, env } from "cloudflare:test";
import worker from "../src/index";
import { runCleanup } from "../src/cron";
import { clientKey, dailySalt, utcDay } from "../src/lib/ratelimit";
import { redact } from "../src/lib/validate";
import { DAY, HOUR } from "../src/lib/time";
import { BASE, call, freshDb, jsonOf, mockFetch, ripeResponder, rows, uuid } from "./helpers";

beforeEach(freshDb);
afterEach(() => vi.restoreAllMocks());

describe("POST /v1/ipinfo", () => {
  const table = {
    "43.131.10.20": { asn: 132203, holder: "TENCENT-NET-AP - Tencent", city: "Riyadh", country: "SA" },
    "15.185.33.44": { asn: 16509, holder: "AMAZON-02 - Amazon.com, Inc.", city: "Manama", country: "BH" },
    "39.32.1.2": { asn: 17557, holder: "PKTELECOM-AS-PK - Pakistan Telecom", city: "Lahore", country: "PK" },
    "185.1.1.1": { asn: 64999, holder: "EXAMPLE-AS - Example Transit Ltd", city: null, country: null },
  };

  it("looks up owners via RIPEstat + IPmap and caches for 7 days", async () => {
    const { calls } = mockFetch(ripeResponder(table));
    const res = await call("/v1/ipinfo", { body: { ips: ["43.131.10.20", "192.168.1.1", "39.32.1.2", "185.1.1.1"] } });
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body["43.131.10.20"]).toEqual({ asn: 132203, asName: "TENCENT-NET-AP - Tencent", city: "Riyadh", country: "SA", owner: "Tencent Cloud" });
    expect(body["39.32.1.2"]).toMatchObject({ asn: 17557, owner: "PTCL", city: "Lahore" });
    expect(body["185.1.1.1"]).toMatchObject({ asn: 64999, owner: "Example Transit Ltd", city: null });
    expect(body["192.168.1.1"]).toEqual({ asn: null, asName: null, city: null, country: null, owner: null });
    expect(calls).toHaveLength(6); // 3 public IPs x (RIPEstat + IPmap); private IPs are never looked up
    const again = await jsonOf(await call("/v1/ipinfo", { body: { ips: ["43.131.10.20"] } }));
    expect(again["43.131.10.20"].owner).toBe("Tencent Cloud");
    expect(calls).toHaveLength(6); // served from D1
    await env.DB.prepare("UPDATE ipinfo_cache SET fetched_at = ?").bind(Date.now() - 8 * DAY).run();
    await call("/v1/ipinfo", { body: { ips: ["43.131.10.20"] } });
    expect(calls).toHaveLength(8); // expired -> refetched
  });

  it("degrades gracefully and does not cache failures", async () => {
    mockFetch(() => new Response("busy", { status: 503 }));
    const body = await jsonOf(await call("/v1/ipinfo", { body: { ips: ["43.131.10.20"] } }));
    expect(body["43.131.10.20"]).toEqual({ asn: null, asName: null, city: null, country: null, owner: null });
    expect(await rows("SELECT * FROM ipinfo_cache")).toHaveLength(0);
  });

  it("limits batch size and per-request lookups", async () => {
    mockFetch(ripeResponder({}));
    const ips41 = Array.from({ length: 41 }, (_, i) => `8.8.${i}.8`);
    expect((await call("/v1/ipinfo", { body: { ips: ips41 } })).status).toBe(400);
    expect((await call("/v1/ipinfo", { body: { ips: ["not-an-ip"] } })).status).toBe(400);
    expect((await call("/v1/ipinfo", { body: { ips: [] } })).status).toBe(400);
    vi.restoreAllMocks();
    const { calls } = mockFetch(ripeResponder({}));
    const ips = Array.from({ length: 40 }, (_, i) => `8.8.${i}.8`);
    const body = await jsonOf(await call("/v1/ipinfo", { body: { ips } }));
    expect(Object.keys(body)).toHaveLength(40);
    // budget: 12 IPs x 2 subrequests (+2 Team Cymru calls each only when RIPE has no route) stays under the free-plan 50
    expect(calls.length).toBeGreaterThanOrEqual(24);
    expect(calls.length).toBeLessThanOrEqual(48);
  });
});

describe("speed test endpoints", () => {
  it("streams the requested number of random bytes, no-store", async () => {
    const res = await call("/v1/speed/down?bytes=200000");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    const buf = new Uint8Array(await res.arrayBuffer());
    expect(buf.byteLength).toBe(200000);
    // looks random: not all zero, many distinct byte values
    expect(new Set(buf.slice(0, 4096)).size).toBeGreaterThan(200);
  });

  it("defaults to 25 MB and caps at 50 MB", async () => {
    const res = await call("/v1/speed/down");
    let total = 0;
    const reader = res.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
    }
    expect(total).toBe(25 * 1024 * 1024);
    expect((await call(`/v1/speed/down?bytes=${50 * 1024 * 1024 + 1}`)).status).toBe(400);
    expect((await call("/v1/speed/down?bytes=0")).status).toBe(400);
    expect((await call("/v1/speed/down?bytes=abc")).status).toBe(400);
  });

  it("upload: reads, discards and reports bytes / ms", async () => {
    const payload = new Uint8Array(1024 * 1024);
    const res = await SELF.fetch(`${BASE}/v1/speed/up`, { method: "POST", body: payload, headers: { "CF-Connecting-IP": "81.2.69.5" } });
    const body = await jsonOf(res);
    expect(body.bytes).toBe(1024 * 1024);
    expect(typeof body.ms).toBe("number");
  });

  it("upload: rejects more than 50 MB", async () => {
    const declared = await SELF.fetch(`${BASE}/v1/speed/up`, {
      method: "POST",
      body: "x",
      headers: { "CF-Connecting-IP": "81.2.69.5", "Content-Length": String(60 * 1024 * 1024) },
    }).catch(() => null);
    // Either the runtime refuses the mismatched length or the Worker answers 413.
    if (declared) expect([413, 400]).toContain(declared.status);
    let sent = 0;
    const chunk = new Uint8Array(1024 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent > 51 * 1024 * 1024) return c.close();
        sent += chunk.byteLength;
        c.enqueue(chunk);
      },
    });
    const res = await SELF.fetch(`${BASE}/v1/speed/up`, { method: "POST", body: stream, headers: { "CF-Connecting-IP": "81.2.69.6" } });
    expect(res.status).toBe(413);
  });
});

describe("errors & feedback", () => {
  it("stores opt-in error reports with IPs, MACs and e-mails redacted", async () => {
    const res = await call("/v1/errors", {
      body: {
        installId: uuid(), appVersion: "1.0.0", os: "macOS 15.2", code: "probe.timeout",
        message: "connect to 39.32.1.2 via fe80::1:2:3:4 (aa:bb:cc:dd:ee:ff) failed, mail me@x.com",
        context: { stage: "router", publicIp: "39.32.1.2", gateway: "192.168.1.1", nested: { hop: "10.0.0.1" } },
      },
    });
    expect(await jsonOf(res)).toEqual({ ok: true });
    const [row] = await rows<{ message: string; context: string }>("SELECT message, context FROM errors");
    expect(row.message).toBe("connect to [ip] via [ip] ([ip]) failed, mail [email]");
    expect(JSON.parse(row.context)).toEqual({ stage: "router", nested: { hop: "[ip]" } });
    expect((await call("/v1/errors", { body: { installId: uuid(), appVersion: "1.0.0", os: "x", code: "bad code!", message: "m", context: null } })).status).toBe(400);
  });

  it("stores feedback and returns an id", async () => {
    const res = await call("/v1/feedback", { body: { appVersion: "1.0.0", os: "Windows 11", message: "Great app!\nThanks", email: "player@example.com", diagnostics: { score: 90, wanIp: "1.2.3.4" } } });
    const body = await jsonOf(res);
    expect(body.ok).toBe(true);
    expect(body.id).toMatch(/^[a-z2-9]{10}$/);
    const [row] = await rows<{ message: string; email: string; diagnostics: string; install_hash: string | null }>("SELECT * FROM feedback");
    expect(row).toMatchObject({ message: "Great app!\nThanks", email: "player@example.com", install_hash: null });
    expect(JSON.parse(row.diagnostics)).toEqual({ score: 90 });
    expect((await call("/v1/feedback", { body: { appVersion: "1.0.0", os: "x", message: "", email: null } })).status).toBe(400);
    expect((await call("/v1/feedback", { body: { appVersion: "1.0.0", os: "x", message: "hi", email: "nope" } })).status).toBe(400);
    expect((await call("/v1/feedback", { body: { appVersion: "1.0.0", os: "x", message: "hi", diagnostics: { blob: "x".repeat(1999), more: Array(30).fill("y".repeat(1999)) } } })).status).toBe(413);
  });

  it("redact() helper", () => {
    expect(redact("2001:db8::1 and ::1 and 12:30:45")).toBe("[ip] and [ip] and 12:30:45");
  });
});

describe("POST /v1/forget", () => {
  it("deletes everything tied to an installId", async () => {
    const id = uuid();
    await call("/v1/results", {
      body: { installId: id, appVersion: "1.0.0", kind: "quick", ispAsn: 17557, ispId: null, city: "Lahore", hour: 20, weekday: 1, regions: [{ regionId: "me", medianMs: 70, jitterMs: 1, lossPct: 0, source: "estimate" }], bufferbloatGrade: null, score: 80, wired: true, at: new Date().toISOString() },
    });
    await call("/v1/errors", { body: { installId: id, appVersion: "1.0.0", os: "x", code: "c", message: "m", context: null } });
    expect(await rows("SELECT * FROM results")).toHaveLength(1);
    expect(await jsonOf(await call("/v1/forget", { body: { installId: id } }))).toEqual({ ok: true });
    expect(await rows("SELECT * FROM results")).toHaveLength(0);
    expect(await rows("SELECT * FROM errors")).toHaveLength(0);
  });
});

describe("rate limiting", () => {
  it("returns 429 per salted client key and window", async () => {
    const body = { appVersion: "1.0.0", os: "x", message: "hello" };
    for (let i = 0; i < 10; i++) expect((await call("/v1/feedback", { body, ip: "81.2.69.20" })).status).toBe(200);
    const blocked = await call("/v1/feedback", { body, ip: "81.2.69.20" });
    expect(blocked.status).toBe(429);
    expect((await jsonOf(blocked)).retryAfterSec).toBeGreaterThan(0);
    expect((await call("/v1/feedback", { body, ip: "81.2.69.21" })).status).toBe(200);
    const keys = await rows<{ key: string }>("SELECT key FROM rate_limits");
    for (const k of keys) expect(k.key).toMatch(/^[a-z-]+:[0-9a-f]{64}$/);
  });

  it("rotates the salt daily so keys change between days", async () => {
    const req = new Request("https://x/", { headers: { "CF-Connecting-IP": "81.2.69.30" } });
    const now = Date.now();
    const today = await clientKey(env, req, now);
    const tomorrow = await clientKey(env, req, now + DAY);
    expect(today).not.toBe(tomorrow);
    expect(await clientKey(env, req, now)).toBe(today);
    expect(await dailySalt(env, now)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("daily cleanup cron", () => {
  it("purges old data, rotates salts, marks stale servers", async () => {
    const now = Date.now();
    const old = now - 31 * DAY;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO results (install_hash, created_at, bucket, local_hour, weekday, kind, region_id, median_ms, source) VALUES ('a', ?, ?, 1, 1, 'quick', 'me', 70, 'estimate')").bind(old, Math.floor(old / HOUR)),
      env.DB.prepare("INSERT INTO results (install_hash, created_at, bucket, local_hour, weekday, kind, region_id, median_ms, source) VALUES ('b', ?, ?, 1, 1, 'quick', 'me', 70, 'estimate')").bind(now, Math.floor(now / HOUR)),
      env.DB.prepare("INSERT INTO results_hourly (bucket, local_hour, region_id, isp_id, isp_asn, city, n, installs, sum_ms, hist) VALUES (?, 1, 'me', '', 0, '', 1, 1, 70, '{}')").bind(Math.floor(old / HOUR)),
      env.DB.prepare("INSERT INTO servers (ip, region_id, kind, reporters, reports, verified, status, first_seen, last_seen) VALUES ('43.1.1.1', 'me', 'match', 3, 3, 1, 'active', ?, ?)").bind(old, now - 15 * DAY),
      env.DB.prepare("INSERT INTO salts (day, salt, created_at) VALUES ('2000-01-01', 'old', 0)"),
      env.DB.prepare("INSERT INTO rate_limits (key, win, count) VALUES ('x:old', ?, 5)").bind(Math.floor((now - 3 * DAY) / 1000)),
      env.DB.prepare("INSERT INTO certs (id, install_hash, summary, issued_at, expires_at) VALUES ('oldcert222', 'h', '{}', ?, ?)").bind(old - 40 * DAY, old - 31 * DAY),
      env.DB.prepare("INSERT INTO events (id, name, admin_hash, join_code, created_at, expires_at) VALUES ('ev', 'n', 'h', 'ABCDEF', ?, ?)").bind(old, now - 1),
      env.DB.prepare("INSERT INTO event_squads (event_id, squad_code, team_name, added_at) VALUES ('ev', 'ZZZZZZ', 't', ?)").bind(old),
    ]);
    const ctrl = createScheduledController({ cron: "0 3 * * *", scheduledTime: now });
    await worker.scheduled(ctrl, env, createExecutionContext());
    expect(await rows("SELECT install_hash FROM results")).toEqual([{ install_hash: "b" }]);
    expect(await rows("SELECT * FROM results_hourly")).toHaveLength(1); // aggregates are kept
    expect((await rows<{ status: string }>("SELECT status FROM servers"))[0].status).toBe("stale");
    expect(await rows("SELECT day FROM salts WHERE day = '2000-01-01'")).toHaveLength(0);
    expect(await rows("SELECT day FROM salts WHERE day = ?", utcDay(now))).toHaveLength(1);
    expect(await rows("SELECT * FROM rate_limits WHERE key = 'x:old'")).toHaveLength(0);
    expect(await rows("SELECT * FROM certs")).toHaveLength(0);
    expect(await rows("SELECT * FROM events")).toHaveLength(0);
    expect(await rows("SELECT * FROM event_squads")).toHaveLength(0);
    await runCleanup(env, now); // idempotent
  });
});
