// POST /v1/squad, GET /v1/squad/:code, GET /v1/squad/:code/ws, plus certificates and events.
import type { Env } from "../env";
import { REGION_IDS } from "../config";
import { installHash, normaliseCode, randomCode, randomString, randomToken, sha256Hex } from "../lib/crypto";
import { HttpError, json, readJson } from "../lib/http";
import { LIMITS, enforce, enforceKey } from "../lib/ratelimit";
import { DAY, iso } from "../lib/time";
import {
  arr,
  asObject,
  cleanName,
  cleanText,
  installId as vInstallId,
  onlyKeys,
  redact,
} from "../lib/validate";
import type { SquadState } from "../squad/room";
import type { Ctx } from "../router";

function stub(env: Env, code: string) {
  return env.SQUAD.get(env.SQUAD.idFromName(code));
}

/** Link base: the public website when configured, otherwise this API itself. */
function siteBase(c: Ctx): string | null {
  const s = (c.env.SITE_URL ?? "").trim().replace(/\/+$/, "");
  return /^https?:\/\//.test(s) ? s : null;
}

// ------------------------------------------------------------------------------------ squad
export async function createSquad(c: Ctx): Promise<Response> {
  await enforce(c.env, c.request, LIMITS.squadCreate, c.now);
  const body = asObject(await readJson(c.request, 1024));
  onlyKeys(body, ["nickname", "regionIds"]);
  const nickname = cleanName(body.nickname, 20);
  if (!nickname) throw new HttpError(400, "invalid", "nickname: 1-20 characters", { field: "nickname" });
  const regionIds = body.regionIds === undefined ? [] : arr(body, "regionIds", 0, REGION_IDS.length);
  for (const r of regionIds) {
    if (!(REGION_IDS as readonly unknown[]).includes(r)) throw new HttpError(400, "invalid", "regionIds: unknown region", { field: "regionIds" });
  }
  const regions = [...new Set(regionIds as string[])];
  const leaderToken = randomToken(24);
  const leaderTokenHash = await sha256Hex(leaderToken);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomCode();
    const res = await stub(c.env, code).init({ code, nickname, regionIds: regions, leaderTokenHash, now: c.now });
    if (!res.ok || !res.expiresAt) continue;
    const site = siteBase(c);
    const joinUrl = site ? `${site}/squad/?code=${code}` : `${c.url.origin}/v1/squad/${code}`;
    return json({ code, joinUrl, leaderToken, expiresAt: iso(res.expiresAt) });
  }
  throw new HttpError(503, "busy", "Could not allocate a room code, try again");
}

function codeParam(c: Ctx, key = "code"): string {
  const code = normaliseCode(c.params[key] ?? "");
  if (!code) throw new HttpError(404, "not-found", "Unknown squad code");
  return code;
}

export async function getSquad(c: Ctx): Promise<Response> {
  const state = await stub(c.env, codeParam(c)).getState();
  if (!state) throw new HttpError(404, "not-found", "Squad room not found or closed");
  return json(state);
}

export async function squadSocket(c: Ctx): Promise<Response> {
  if ((c.request.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") {
    throw new HttpError(426, "upgrade-required", "Connect with a WebSocket");
  }
  const code = codeParam(c);
  if ((c.url.searchParams.get("nick") ?? "").length > 64) throw new HttpError(400, "invalid", "nick: too long");
  await enforce(c.env, c.request, LIMITS.squadJoin, c.now);
  return stub(c.env, code).fetch(c.request);
}

// ------------------------------------------------------------------------------------ certs
export const CERT_TTL_MS = 7 * DAY;
const CERT_ID_RE = /^[a-z2-9]{10}$/;
const VERDICTS = ["ready", "playable", "not-recommended"];
const GRADES = ["A+", "A", "B", "C", "D", "F"];

function n(v: unknown, min: number, max: number): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? Math.round(v * 10) / 10 : null;
}

/** Keep only known, validated fields of the app's check summary. */
export function sanitizeSummary(v: unknown): Record<string, unknown> {
  const o = asObject(v, "checkSummary");
  const score = n(o.score, 0, 100);
  if (score === null) throw new HttpError(400, "invalid", "checkSummary.score: 0..100", { field: "checkSummary.score" });
  if (typeof o.verdict !== "string" || !VERDICTS.includes(o.verdict)) {
    throw new HttpError(400, "invalid", "checkSummary.verdict: unknown", { field: "checkSummary.verdict" });
  }
  const out: Record<string, unknown> = { score: Math.round(score), verdict: o.verdict };
  if (typeof o.kind === "string" && ["quick", "full", "deep"].includes(o.kind)) out.kind = o.kind;
  if (typeof o.checkedAt === "string" && Number.isFinite(Date.parse(o.checkedAt)) && o.checkedAt.length <= 40) {
    out.checkedAt = new Date(o.checkedAt).toISOString();
  }
  if (typeof o.ispBrand === "string") out.ispBrand = redact(cleanText(o.ispBrand, 40));
  if (typeof o.city === "string") out.city = redact(cleanText(o.city, 40));
  if (typeof o.nickname === "string") out.nickname = cleanName(o.nickname, 20);
  if (typeof o.bufferbloatGrade === "string" && GRADES.includes(o.bufferbloatGrade)) out.bufferbloatGrade = o.bufferbloatGrade;
  if (typeof o.wired === "boolean") out.wired = o.wired;
  for (const k of ["jitterMs", "lossPct", "downMbps", "upMbps"]) {
    const val = n(o[k], 0, 100000);
    if (val !== null) out[k] = val;
  }
  if (Array.isArray(o.regions)) {
    out.regions = o.regions
      .slice(0, REGION_IDS.length)
      .filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null)
      .filter((r) => (REGION_IDS as readonly unknown[]).includes(r.regionId))
      .map((r) => ({
        regionId: r.regionId,
        medianMs: n(r.medianMs, 0, 5000),
        jitterMs: n(r.jitterMs, 0, 5000),
        lossPct: n(r.lossPct, 0, 100),
      }));
  }
  return out;
}

export async function createCert(c: Ctx): Promise<Response> {
  await enforce(c.env, c.request, LIMITS.cert, c.now);
  const body = asObject(await readJson(c.request, 8 * 1024));
  onlyKeys(body, ["installId", "checkSummary"]);
  const hash = await installHash(vInstallId(body));
  const summary = sanitizeSummary(body.checkSummary);
  if (!(await enforceKey(c.env, hash, { bucket: "cert-install", limit: 10, windowSec: 86400 }, c.now))) {
    throw new HttpError(429, "rate-limited", "Too many certificates today");
  }
  const id = randomString(10);
  const expiresAt = c.now + CERT_TTL_MS;
  await c.env.DB.prepare("INSERT INTO certs (id, install_hash, summary, issued_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, hash, JSON.stringify(summary), c.now, expiresAt)
    .run();
  const site = siteBase(c);
  const url = site ? `${site}/cert/?id=${id}` : `${c.url.origin}/v1/cert/${id}`;
  return json({ id, url, expiresAt: iso(expiresAt) });
}

export async function getCert(c: Ctx): Promise<Response> {
  const id = c.params.id ?? "";
  const row = CERT_ID_RE.test(id)
    ? await c.env.DB.prepare("SELECT summary, issued_at, expires_at FROM certs WHERE id = ?")
        .bind(id)
        .first<{ summary: string; issued_at: number; expires_at: number }>()
    : null;
  if (!row) return json({ valid: false, issuedAt: null, expiresAt: null, summary: null }, { status: 404 });
  return json(
    {
      valid: row.expires_at > c.now,
      issuedAt: iso(row.issued_at),
      expiresAt: iso(row.expires_at),
      summary: JSON.parse(row.summary),
    },
    { cache: "public, max-age=60" },
  );
}

// ------------------------------------------------------------------------------------ events
export const EVENT_TTL_MS = 30 * DAY;
export const EVENT_MAX_SQUADS = 32;

export async function createEvent(c: Ctx): Promise<Response> {
  await enforce(c.env, c.request, LIMITS.events, c.now);
  const body = asObject(await readJson(c.request, 1024));
  onlyKeys(body, ["name"]);
  const name = cleanName(body.name, 60);
  if (!name) throw new HttpError(400, "invalid", "name: 1-60 characters", { field: "name" });
  const eventId = randomString(12);
  const adminCode = randomString(20);
  const adminHash = await sha256Hex(adminCode);
  for (let attempt = 0; attempt < 5; attempt++) {
    const joinCode = randomCode();
    const r = await c.env.DB.prepare(
      "INSERT OR IGNORE INTO events (id, name, admin_hash, join_code, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(eventId, name, adminHash, joinCode, c.now, c.now + EVENT_TTL_MS)
      .run();
    if ((r.meta.changes ?? 0) > 0) return json({ eventId, adminCode, joinCode });
  }
  throw new HttpError(503, "busy", "Could not allocate an event code, try again");
}

export async function addEventSquad(c: Ctx): Promise<Response> {
  await enforce(c.env, c.request, LIMITS.eventSquads, c.now);
  const joinCode = normaliseCode(c.params.joinCode ?? "");
  const event = joinCode
    ? await c.env.DB.prepare("SELECT id FROM events WHERE join_code = ? AND expires_at > ?")
        .bind(joinCode, c.now)
        .first<{ id: string }>()
    : null;
  if (!event) throw new HttpError(404, "not-found", "Unknown event code");
  const body = asObject(await readJson(c.request, 1024));
  onlyKeys(body, ["squadCode", "teamName"]);
  const squadCode = typeof body.squadCode === "string" ? normaliseCode(body.squadCode) : null;
  if (!squadCode) throw new HttpError(400, "invalid", "squadCode: bad code", { field: "squadCode" });
  const teamName = cleanName(body.teamName, 40);
  if (!teamName) throw new HttpError(400, "invalid", "teamName: 1-40 characters", { field: "teamName" });
  const state = await stub(c.env, squadCode).getState();
  if (!state) throw new HttpError(404, "squad-not-found", "That squad room does not exist or has closed");
  const exists = await c.env.DB.prepare("SELECT 1 AS x FROM event_squads WHERE event_id = ? AND squad_code = ?")
    .bind(event.id, squadCode)
    .first();
  if (!exists) {
    const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM event_squads WHERE event_id = ?")
      .bind(event.id)
      .first<{ n: number }>();
    if ((count?.n ?? 0) >= EVENT_MAX_SQUADS) throw new HttpError(409, "event-full", `Max ${EVENT_MAX_SQUADS} squads`);
  }
  await c.env.DB.prepare(
    `INSERT INTO event_squads (event_id, squad_code, team_name, added_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (event_id, squad_code) DO UPDATE SET team_name = excluded.team_name`,
  )
    .bind(event.id, squadCode, teamName, c.now)
    .run();
  return json({ ok: true });
}

export type Readiness = "ready" | "playable" | "not-recommended" | "waiting" | "closed";

export function readiness(state: SquadState | null): Readiness {
  if (!state) return "closed";
  const connected = state.members.filter((m) => m.connected || m.result);
  const tested = connected.filter((m) => m.result);
  if (tested.length === 0 || tested.length < connected.length) return "waiting";
  const verdicts = tested.map((m) => m.result!.verdict);
  if (verdicts.includes("not-recommended")) return "not-recommended";
  if (verdicts.includes("playable")) return "playable";
  return "ready";
}

export async function eventBoard(c: Ctx): Promise<Response> {
  await enforce(c.env, c.request, LIMITS.eventBoard, c.now);
  const eventId = c.params.eventId ?? "";
  const admin = c.url.searchParams.get("admin") ?? "";
  const event = /^[a-z2-9]{12}$/.test(eventId)
    ? await c.env.DB.prepare("SELECT id, name, admin_hash, expires_at FROM events WHERE id = ?")
        .bind(eventId)
        .first<{ id: string; name: string; admin_hash: string; expires_at: number }>()
    : null;
  if (!event || event.expires_at <= c.now) throw new HttpError(404, "not-found", "Unknown event");
  if (!admin || admin.length > 64 || (await sha256Hex(admin)) !== event.admin_hash) {
    throw new HttpError(403, "forbidden", "Wrong admin code");
  }
  const { results } = await c.env.DB.prepare(
    "SELECT squad_code, team_name FROM event_squads WHERE event_id = ? ORDER BY added_at",
  )
    .bind(event.id)
    .all<{ squad_code: string; team_name: string }>();
  const states: (SquadState | null)[] = new Array(results.length).fill(null);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(8, results.length) }, async () => {
      while (next < results.length) {
        const i = next++;
        states[i] = await stub(c.env, results[i].squad_code)
          .getState()
          .catch(() => null);
      }
    }),
  );
  const squads = results.map((r, i) => {
    const s = states[i];
    return {
      teamName: r.team_name,
      squadCode: r.squad_code,
      members: (s?.members ?? []).map((m) => ({
        id: m.id,
        nickname: m.nickname,
        client: m.client,
        light: m.light,
        connected: m.connected,
        score: m.result?.score ?? null,
        verdict: m.result?.verdict ?? null,
      })),
      bestRegion: s?.bestRegion ?? null,
      readiness: readiness(s),
    };
  });
  return json({ name: event.name, squads });
}

