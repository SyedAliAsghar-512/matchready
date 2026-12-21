// Privacy-preserving rate limiting. The only thing derived from a client IP that ever reaches
// D1 is sha256(ip + daily salt). Salts rotate every UTC day and old salts are deleted by the
// daily cleanup, after which yesterday's hashes can no longer be linked to anything.
import type { Env } from "../env";
import { HttpError, clientIp } from "./http";
import { randomToken, sha256Hex } from "./crypto";

const saltCache = new Map<string, string>();

export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export async function dailySalt(env: Env, now = Date.now()): Promise<string> {
  const day = utcDay(now);
  const cached = saltCache.get(day);
  if (cached) return cached;
  await env.DB.prepare("INSERT OR IGNORE INTO salts (day, salt, created_at) VALUES (?, ?, ?)")
    .bind(day, randomToken(32), now)
    .run();
  const row = await env.DB.prepare("SELECT salt FROM salts WHERE day = ?").bind(day).first<{ salt: string }>();
  if (!row) throw new Error("salt missing");
  saltCache.clear(); // only ever keep today's salt in memory
  saltCache.set(day, row.salt);
  return row.salt;
}

/** sha256(ip + daily salt) — the anonymous per-day client key. */
export async function clientKey(env: Env, request: Request, now = Date.now()): Promise<string> {
  const salt = await dailySalt(env, now);
  return sha256Hex(clientIp(request) + salt);
}

export interface Limit {
  bucket: string;
  limit: number;
  windowSec: number;
}

export const LIMITS = {
  servers: { bucket: "servers", limit: 60, windowSec: 3600 },
  serverReport: { bucket: "srvrep", limit: 120, windowSec: 3600 },
  results: { bucket: "results", limit: 40, windowSec: 3600 },
  stats: { bucket: "stats", limit: 240, windowSec: 3600 },
  ipinfo: { bucket: "ipinfo", limit: 60, windowSec: 3600 },
  speed: { bucket: "speed", limit: 300, windowSec: 3600 },
  errors: { bucket: "errors", limit: 30, windowSec: 3600 },
  feedback: { bucket: "feedback", limit: 10, windowSec: 3600 },
  squadCreate: { bucket: "squad", limit: 30, windowSec: 3600 },
  squadJoin: { bucket: "squadws", limit: 120, windowSec: 3600 },
  cert: { bucket: "cert", limit: 20, windowSec: 3600 },
  events: { bucket: "events", limit: 10, windowSec: 3600 },
  eventSquads: { bucket: "evsq", limit: 120, windowSec: 3600 },
  eventBoard: { bucket: "evboard", limit: 600, windowSec: 3600 },
} satisfies Record<string, Limit>;

/** Fixed-window counter in D1 (`win` = window start, unix seconds). Returns the new count. */
export async function hit(env: Env, key: string, windowSec: number, now = Date.now()): Promise<number> {
  const win = Math.floor(now / 1000 / windowSec) * windowSec;
  const row = await env.DB.prepare(
    "INSERT INTO rate_limits (key, win, count) VALUES (?, ?, 1) " +
      "ON CONFLICT (key, win) DO UPDATE SET count = count + 1 RETURNING count",
  )
    .bind(key, win)
    .first<{ count: number }>();
  return row?.count ?? 1;
}

/** Throws 429 when the caller (identified only by the salted IP hash) is over the limit. */
export async function enforce(env: Env, request: Request, l: Limit, now = Date.now()): Promise<void> {
  const key = `${l.bucket}:${await clientKey(env, request, now)}`;
  const count = await hit(env, key, l.windowSec, now);
  if (count > l.limit) {
    throw new HttpError(429, "rate-limited", "Too many requests, try again later", {
      retryAfterSec: l.windowSec - (Math.floor(now / 1000) % l.windowSec),
    });
  }
}

/** Same as enforce() but keyed on an already-anonymous id (e.g. an install hash). */
export async function enforceKey(env: Env, key: string, l: Limit, now = Date.now()): Promise<boolean> {
  return (await hit(env, `${l.bucket}:${key}`, l.windowSec, now)) <= l.limit;
}
