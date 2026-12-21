import { SELF, env } from "cloudflare:test";
import { vi } from "vitest";

export const BASE = "https://api.matchready.test";
export const APP_HEADERS = { "X-MR-Client": "app/1.0.0", "Content-Type": "application/json" };

const TABLES = [
  "servers",
  "server_reports",
  "results",
  "results_hourly",
  "incidents",
  "incident_sources",
  "news_items",
  "ipinfo_cache",
  "rate_limits",
  "certs",
  "events",
  "event_squads",
  "feedback",
  "errors",
];

/** Empty every table (schema stays). Salts are kept: the Worker caches today's salt in memory. */
export async function freshDb(): Promise<void> {
  await env.DB.batch(TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
}

export function uuid(): string {
  return crypto.randomUUID();
}

export interface CallOpts {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  ip?: string;
  cf?: Record<string, unknown>;
}

/** Calls the Worker through the SELF service binding. */
export async function call(path: string, opts: CallOpts = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  headers["CF-Connecting-IP"] = opts.ip ?? "81.2.69.142";
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    headers["Content-Type"] ??= "application/json";
  }
  const init: RequestInit & { cf?: Record<string, unknown> } = {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers,
    body,
  };
  if (opts.cf) init.cf = opts.cf;
  return SELF.fetch(`${BASE}${path}`, init);
}

export async function jsonOf<T = any>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

type Responder = (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined;

/**
 * Replace global fetch (outbound subrequests from the Worker share this isolate with the
 * tests). Unmatched URLs throw, so no test ever reaches the real internet.
 */
export function mockFetch(responder: Responder) {
  const calls: string[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push(url.toString());
    const res = await responder(url, init);
    if (!res) throw new Error(`unexpected outbound fetch: ${url}`);
    return res;
  });
  return { spy, calls };
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

/** RIPEstat + IPmap fakes keyed by IP. */
export function ripeResponder(table: Record<string, { asn: number | null; holder?: string; city?: string | null; country?: string | null }>): Responder {
  return (url) => {
    if (url.hostname === "stat.ripe.net") {
      const ip = url.searchParams.get("resource") ?? "";
      const row = table[ip];
      if (!row) return jsonResponse({ status: "ok", data: { asns: [], resource: ip } });
      return jsonResponse({
        status: "ok",
        data: { asns: row.asn === null ? [] : [{ asn: row.asn, holder: row.holder ?? `AS${row.asn}-HOLDER - Holder ${row.asn}` }], resource: `${ip}/24` },
      });
    }
    if (url.hostname === "ipmap-api.ripe.net") {
      const ip = decodeURIComponent(url.pathname.split("/")[3] ?? "");
      const row = table[ip];
      if (!row || !row.city) return jsonResponse({ location: null });
      return jsonResponse({ location: { cityName: row.city, countryCodeAlpha2: row.country ?? null } });
    }
    return undefined;
  };
}

export async function rows<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): Promise<T[]> {
  const { results } = await env.DB.prepare(sql)
    .bind(...binds)
    .all<T>();
  return results;
}

export async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 3000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}
