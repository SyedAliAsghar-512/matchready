// GET /v1/servers (app only), POST /v1/servers/report
import type { Env } from "../env";
import { canonicalCity, gameHostFor, hostingAsns, ispForAsn, isRegionId } from "../config";
import { installHash } from "../lib/crypto";
import { HttpError, appClientVersion, json, readJson } from "../lib/http";
import { isPublicIp, parseIp } from "../lib/ip";
import { lookupIps, type IpInfo } from "../lib/ipinfo";
import { LIMITS, enforce, enforceKey } from "../lib/ratelimit";
import { DAY, hourBucket, iso } from "../lib/time";
import {
  VERSION_RE,
  asObject,
  installId as vInstallId,
  isoTime,
  numOrNull,
  oneOf,
  onlyKeys,
  str,
  strOrNull,
} from "../lib/validate";
import type { Ctx } from "../router";

const KINDS = ["match", "region-test"] as const;
const MODES = ["tdm", "classic", "arena", "unknown"] as const;
const SETUPS = ["wired-through-pc", "hotspot", "usb-mirror", "emulator", "phone-capture", "none"] as const;
const REGIONS = ["me", "asia", "eu", "krjp", "na", "sa", "af"] as const;
const REPORT_KEYS = [
  "installId",
  "appVersion",
  "ip",
  "regionId",
  "kind",
  "mode",
  "ispAsn",
  "city",
  "setup",
  "gameMs",
  "measuredMs",
  "rttFromCaptureMs",
  "at",
] as const;

export const VERIFY_REPORTERS = 3;
export const STALE_AFTER_MS = 14 * DAY;
const MAX_REPORT_BYTES = 2048;

interface ServerRow {
  ip: string;
  region_id: string;
  kind: string;
  mode: string;
  owner: string | null;
  asn: number | null;
  city: string | null;
  country: string | null;
  reporters: number;
  reports: number;
  verified: number;
  status: string;
  first_seen: number;
  last_seen: number;
}

export function serverStatus(lastSeen: number, reporters: number, now: number): "active" | "new" | "stale" {
  if (now - lastSeen > STALE_AFTER_MS) return "stale";
  if (reporters < VERIFY_REPORTERS) return "new";
  return "active";
}

function confidence(reporters: number): "high" | "medium" | "low" {
  if (reporters >= 5) return "high";
  if (reporters >= VERIFY_REPORTERS) return "medium";
  return "low";
}

function toGameServer(r: ServerRow, now: number) {
  return {
    ip: r.ip,
    regionId: r.region_id,
    kind: r.kind,
    owner: r.owner,
    asn: r.asn,
    city: r.city,
    country: r.country,
    verified: r.verified === 1,
    reports: r.reports,
    lastSeen: iso(r.last_seen),
    confidence: confidence(r.reporters),
    mode: r.mode,
    status: serverStatus(r.last_seen, r.reporters, now),
  };
}

export async function listServers(c: Ctx): Promise<Response> {
  if (!appClientVersion(c.request)) {
    throw new HttpError(403, "app-only", "The server list is only available in the MatchReady app");
  }
  await enforce(c.env, c.request, LIMITS.servers, c.now);
  const region = c.url.searchParams.get("region");
  if (region !== null && !isRegionId(region)) throw new HttpError(400, "invalid", "region: unknown region");
  const order = "ORDER BY verified DESC, reporters DESC, last_seen DESC";
  const stmt = region
    ? c.env.DB.prepare(`SELECT * FROM servers WHERE region_id = ? AND reporters > 0 ${order} LIMIT 200`).bind(region)
    : c.env.DB.prepare(`SELECT * FROM servers WHERE reporters > 0 ${order} LIMIT 500`);
  const { results } = await stmt.all<ServerRow>();
  return json({ servers: results.map((r) => toGameServer(r, c.now)) }, { cache: "private, max-age=60" });
}

/** Re-derive a server's counts, majority-vote region/kind/mode and status from its reports. */
export async function recomputeServer(env: Env, ip: string, info: IpInfo | null, now: number): Promise<{ verified: boolean }> {
  const vote = (col: string, extra = "") =>
    env.DB.prepare(
      `SELECT ${col} AS v, COUNT(DISTINCT install_hash) AS c, MAX(created_at) AS m FROM server_reports
       WHERE server_ip = ? ${extra} GROUP BY ${col} ORDER BY c DESC, m DESC LIMIT 1`,
    ).bind(ip);
  const [agg, region, kind, mode] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT COUNT(*) AS reports, COUNT(DISTINCT install_hash) AS reporters, MIN(created_at) AS first_seen,
              MAX(created_at) AS last_seen FROM server_reports WHERE server_ip = ?`,
    ).bind(ip),
    vote("region_id"),
    vote("kind"),
    vote("mode", "AND mode != 'unknown'"),
  ]);
  const a = agg.results[0] as { reports: number; reporters: number; first_seen: number; last_seen: number };
  if (!a || a.reports === 0) return { verified: false };
  const regionId = (region.results[0]?.v as string) ?? "me";
  const kindV = (kind.results[0]?.v as string) ?? "match";
  const modeV = (mode.results[0]?.v as string) ?? "unknown";
  const verified = a.reporters >= VERIFY_REPORTERS;
  const status = serverStatus(a.last_seen, a.reporters, now);
  await env.DB.prepare(
    `INSERT INTO servers (ip, region_id, kind, mode, owner, asn, city, country, reporters, reports, verified, status, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (ip) DO UPDATE SET
       region_id = excluded.region_id, kind = excluded.kind, mode = excluded.mode,
       owner = COALESCE(excluded.owner, servers.owner), asn = COALESCE(excluded.asn, servers.asn),
       city = COALESCE(excluded.city, servers.city), country = COALESCE(excluded.country, servers.country),
       reporters = excluded.reporters, reports = excluded.reports, verified = excluded.verified,
       status = excluded.status, first_seen = excluded.first_seen, last_seen = excluded.last_seen`,
  )
    .bind(
      ip,
      regionId,
      kindV,
      modeV,
      info?.owner ?? null,
      info?.asn ?? null,
      info?.city ?? null,
      info?.country ?? null,
      a.reporters,
      a.reports,
      verified ? 1 : 0,
      status,
      a.first_seen,
      a.last_seen,
    )
    .run();
  return { verified };
}

export async function reportServer(c: Ctx): Promise<Response> {
  const { env, now } = c;
  await enforce(env, c.request, LIMITS.serverReport, now);
  const body = asObject(await readJson(c.request, MAX_REPORT_BYTES));
  onlyKeys(body, REPORT_KEYS);
  const id = vInstallId(body);
  str(body, "appVersion", { max: 40, pattern: VERSION_RE });
  const ip = parseIp(str(body, "ip", { max: 45 }));
  if (!ip) throw new HttpError(400, "invalid", "ip: not an IP address", { field: "ip" });
  const regionId = oneOf(body, "regionId", REGIONS);
  const kind = oneOf(body, "kind", KINDS);
  const mode = oneOf(body, "mode", MODES);
  const ispAsn = numOrNull(body, "ispAsn", { min: 1, max: 4294967295, int: true });
  const city = canonicalCity(strOrNull(body, "city", { max: 60 }));
  const setup = oneOf(body, "setup", SETUPS);
  const gameMs = numOrNull(body, "gameMs", { min: 0, max: 5000 });
  const measuredMs = numOrNull(body, "measuredMs", { min: 0, max: 5000 });
  const rttMs = numOrNull(body, "rttFromCaptureMs", { min: 0, max: 5000 });
  const at = isoTime(body, "at");

  const reject = (reason: string, status = 200, verified = false) =>
    json({ accepted: false, verified, reason }, { status });

  if (at < now - 7 * DAY || at > now + DAY) return reject("bad-time");
  if (!isPublicIp(ip)) return reject("private-ip");

  const hash = await installHash(id);
  if (!(await enforceKey(env, hash, { bucket: "srvrep-install", limit: 30, windowSec: 3600 }, now))) {
    return reject("rate-limited", 429);
  }

  // Owner check: the IP must belong to a known hosting / cloud network.
  // Known game-server ranges without a public owner (PUBG MOBILE's Pakistani servers) pass too.
  const info = (await lookupIps(env, [ip], { budget: 1, now })).get(ip.text) ?? null;
  if (!gameHostFor(ip.text)) {
    if (!info || info.asn === null) return reject("asn-unknown");
    if (!hostingAsns(env).has(info.asn)) return reject("not-hosting-asn");
  }

  const isp = ispForAsn(ispAsn);
  const ins = await env.DB.prepare(
    `INSERT OR IGNORE INTO server_reports (server_ip, install_hash, hour_bucket, region_id, kind, mode, isp_asn, isp_id,
       city, setup, game_ms, measured_ms, rtt_capture_ms, client_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      ip.text,
      hash,
      hourBucket(now),
      regionId,
      kind,
      mode,
      ispAsn,
      isp?.id ?? null,
      city,
      setup,
      gameMs,
      measuredMs,
      rttMs,
      new Date(at).toISOString(),
      now,
    )
    .run();
  if ((ins.meta.changes ?? 0) === 0) {
    const row = await env.DB.prepare("SELECT verified FROM servers WHERE ip = ?").bind(ip.text).first<{ verified: number }>();
    return reject("duplicate", 200, row?.verified === 1);
  }
  const { verified } = await recomputeServer(env, ip.text, info, now);
  return json({ accepted: true, verified });
}

