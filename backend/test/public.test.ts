import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createIncident } from "../src/incidents/store";
import { BASE, call, freshDb, jsonOf } from "./helpers";
import { SELF } from "cloudflare:test";

beforeEach(freshDb);

describe("health / ping / routing", () => {
  it("GET /v1/health", async () => {
    const res = await call("/v1/health");
    expect(res.status).toBe(200);
    expect(await jsonOf(res)).toEqual({ ok: true, version: "1.0.0" });
  });

  it("GET /v1/ping returns 204 no-store", async () => {
    const res = await call("/v1/ping");
    expect(res.status).toBe(204);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("unknown path -> 404, wrong method -> 405", async () => {
    expect((await call("/v1/nope")).status).toBe(404);
    const r = await call("/v1/health", { method: "POST", body: {} });
    expect(r.status).toBe(405);
    expect(r.headers.get("Allow")).toContain("GET");
  });

  it("adds security headers to every response", async () => {
    const res = await call("/v1/health");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(res.headers.get("Strict-Transport-Security")).toContain("max-age=");
  });
});

describe("CORS", () => {
  it("public GETs allow any origin", async () => {
    const res = await call("/v1/incidents", { headers: { Origin: "https://example.org" } });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("preflight for squad endpoints is open to any origin", async () => {
    const res = await SELF.fetch(`${BASE}/v1/squad`, {
      method: "OPTIONS",
      headers: { Origin: "https://example.org", "Access-Control-Request-Method": "POST" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("X-MR-Client");
  });

  it("app-only POSTs are not open to random websites but are to the Tauri app", async () => {
    const evil = await SELF.fetch(`${BASE}/v1/results`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" },
    });
    expect(evil.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const app = await SELF.fetch(`${BASE}/v1/results`, {
      method: "OPTIONS",
      headers: { Origin: "tauri://localhost", "Access-Control-Request-Method": "POST" },
    });
    expect(app.headers.get("Access-Control-Allow-Origin")).toBe("tauri://localhost");
  });
});

describe("whoami", () => {
  it("maps the ASN through isps.json and echoes the IP without storing it", async () => {
    const res = await call("/v1/whoami", {
      ip: "39.32.10.20",
      cf: { asn: 17557, asOrganization: "Pakistan Telecommunication Company Limited", city: "Lahore", country: "PK" },
    });
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body).toMatchObject({ asn: 17557, ispId: "ptcl", brand: "PTCL", mobile: false, ip: "39.32.10.20" });
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });

  it("falls back to the AS organisation for unknown ISPs", async () => {
    const res = await call("/v1/whoami", { cf: { asn: 64500, asOrganization: "Some ISP", country: "AE" } });
    const body = await jsonOf(res);
    expect(body.ispId).toBeNull();
    expect(body.brand).toBe("Some ISP");
  });
});

describe("config & incidents", () => {
  it("GET /v1/config returns bundled configs, versions and the headline incident", async () => {
    let body = await jsonOf(await call("/v1/config"));
    expect(body.regions.map((r: { id: string }) => r.id)).toEqual(["me", "asia", "eu", "krjp", "na", "sa", "af"]);
    expect(body.isps.find((i: { id: string }) => i.id === "ptcl").asns).toContain(17557);
    expect(body.streaming.platforms.length).toBeGreaterThan(0);
    expect(body.cities.pakistan.length).toBeGreaterThan(10);
    expect(body.minAppVersion).toBe("1.0.0");
    expect(body.latestAppVersion).toBe("1.0.0");
    expect(body.incident).toBeNull();
    expect(typeof body.version).toBe("number");

    const now = Date.now();
    await createIncident(env, {
      kind: "isp", status: "active", title: "PTCL users: +50 ms to Middle East since 8:40 PM", detail: "x",
      isps: ["ptcl"], regions: ["me"], startedAt: now, addedMs: 50, origin: "crowd", topic: "isp:ptcl:me",
    });
    await createIncident(env, {
      kind: "cable", status: "active", title: "SMW-4 cable fault: slow international internet", detail: "y",
      isps: [], regions: [], startedAt: now - 1000, addedMs: null, origin: "news", topic: "news",
    });
    body = await jsonOf(await call("/v1/config"));
    expect(body.incident.kind).toBe("cable"); // cable outranks a single-ISP incident
  });

  it("GET /v1/incidents splits active and recent", async () => {
    const now = Date.now();
    const id = await createIncident(env, {
      kind: "game", status: "active", title: "t", detail: "d", isps: [], regions: ["me"],
      startedAt: now, addedMs: 40, origin: "crowd", topic: "game:me",
    });
    await env.DB.prepare("INSERT INTO incident_sources (incident_id, title, url, publisher, added_at) VALUES (?, 'h', 'https://x.test/a', 'Dawn', 1)").bind(id).run();
    const old = await createIncident(env, {
      kind: "isp", status: "resolved", title: "old", detail: "d", isps: ["ptcl"], regions: ["me"],
      startedAt: now - 3600_000, addedMs: 40, origin: "crowd", topic: "isp:ptcl:me",
    });
    await env.DB.prepare("UPDATE incidents SET resolved_at = ? WHERE id = ?").bind(new Date(now).toISOString(), old).run();
    const body = await jsonOf(await call("/v1/incidents"));
    expect(body.active).toHaveLength(1);
    expect(body.active[0]).toMatchObject({
      id, kind: "game", status: "active", regions: ["me"], isps: [], addedMsEstimate: 40, resolvedAt: null,
      sources: [{ title: "h", url: "https://x.test/a", publisher: "Dawn" }],
    });
    expect(body.recent.map((i: { id: string }) => i.id)).toEqual([old]);
  });
});
