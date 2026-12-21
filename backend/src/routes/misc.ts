// POST /v1/ipinfo, GET /v1/speed/down, POST /v1/speed/up, POST /v1/errors, POST /v1/feedback,
// POST /v1/forget
import { installHash, randomString } from "../lib/crypto";
import { HttpError, clientIp, json, readJson } from "../lib/http";
import { parseIp, type ParsedIp } from "../lib/ip";
import { lookupIps } from "../lib/ipinfo";
import { LIMITS, enforce } from "../lib/ratelimit";
import {
  VERSION_RE,
  arr,
  asObject,
  cleanMultiline,
  cleanText,
  installId as vInstallId,
  onlyKeys,
  redact,
  redactedJson,
  str,
  strOrNull,
} from "../lib/validate";
import { recomputeServer } from "./servers";
import type { Ctx } from "../router";

// ---------------------------------------------------------------------------------- ipinfo
export const IPINFO_MAX_IPS = 40;

export async function ipinfo(c: Ctx): Promise<Response> {
  await enforce(c.env, c.request, LIMITS.ipinfo, c.now);
  const body = asObject(await readJson(c.request, 4096));
  onlyKeys(body, ["ips"]);
  const list = arr(body, "ips", 1, IPINFO_MAX_IPS);
  const parsed: { raw: string; ip: ParsedIp }[] = [];
  for (const [i, v] of list.entries()) {
    if (typeof v !== "string" || v.length > 45) throw new HttpError(400, "invalid", `ips[${i}]: must be an IP string`, { field: "ips" });
    const ip = parseIp(v);
    if (!ip) throw new HttpError(400, "invalid", `ips[${i}]: not an IP address`, { field: "ips" });
    parsed.push({ raw: v.trim(), ip });
  }
  // The caller's own address may be looked up but is never written to the cache.
  const own = parseIp(clientIp(c.request));
  const noCache = new Set<string>(own ? [own.text] : []);
  const info = await lookupIps(
    c.env,
    parsed.map((p) => p.ip),
    { noCache, now: c.now },
  );
  const out: Record<string, unknown> = {};
  for (const p of parsed) out[p.raw] = info.get(p.ip.text) ?? null;
  return json(out, { cache: "private, max-age=3600" });
}

// ---------------------------------------------------------------------------------- speed
export const SPEED_MAX_BYTES = 50 * 1024 * 1024;
export const SPEED_DEFAULT_BYTES = 25 * 1024 * 1024;
const CHUNK = 64 * 1024;
const POOL_BYTES = 1024 * 1024;

// One pool of crypto-random bytes per isolate. Streaming slices of it keeps CPU time tiny
// (fresh randomness for 50 MB would exceed the free-plan CPU budget) while the data stays
// incompressible.
let pool: Uint8Array | null = null;
function randomPool(): Uint8Array {
  if (!pool) {
    pool = new Uint8Array(POOL_BYTES);
    for (let off = 0; off < POOL_BYTES; off += 65536) {
      crypto.getRandomValues(pool.subarray(off, Math.min(off + 65536, POOL_BYTES)));
    }
  }
  return pool;
}

export async function speedDown(c: Ctx): Promise<Response> {
  await enforce(c.env, c.request, LIMITS.speed, c.now);
  const q = c.url.searchParams.get("bytes");
  let bytes = SPEED_DEFAULT_BYTES;
  if (q !== null) {
    const n = Number(q);
    if (!Number.isInteger(n) || n < 1 || n > SPEED_MAX_BYTES) {
      throw new HttpError(400, "invalid", `bytes: 1..${SPEED_MAX_BYTES}`, { field: "bytes" });
    }
    bytes = n;
  }
  const src = randomPool();
  const { readable, writable } = new FixedLengthStream(bytes);
  const pump = async () => {
    const writer = writable.getWriter();
    let sent = 0;
    try {
      while (sent < bytes) {
        const n = Math.min(CHUNK, bytes - sent);
        const off = Math.floor(Math.random() * (POOL_BYTES - n));
        await writer.write(src.slice(off, off + n));
        sent += n;
      }
      await writer.close();
    } catch {
      // client went away
    }
  };
  c.exec.waitUntil(pump());
  return new Response(readable, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store, no-transform",
      "Content-Encoding": "identity",
    },
  });
}

export async function speedUp(c: Ctx): Promise<Response> {
  await enforce(c.env, c.request, LIMITS.speed, c.now);
  const declared = c.request.headers.get("Content-Length");
  if (declared !== null && Number(declared) > SPEED_MAX_BYTES) {
    throw new HttpError(413, "too-large", `Max ${SPEED_MAX_BYTES} bytes`);
  }
  const start = Date.now();
  let bytes = 0;
  if (c.request.body) {
    const reader = c.request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > SPEED_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, "too-large", `Max ${SPEED_MAX_BYTES} bytes`);
      }
    }
  }
  return json({ bytes, ms: Date.now() - start });
}

// ---------------------------------------------------------------------------------- errors
export async function postError(c: Ctx): Promise<Response> {
  await enforce(c.env, c.request, LIMITS.errors, c.now);
  const body = asObject(await readJson(c.request, 8 * 1024));
  onlyKeys(body, ["installId", "appVersion", "os", "code", "message", "context"]);
  const id = vInstallId(body);
  const appVersion = str(body, "appVersion", { max: 40, pattern: VERSION_RE });
  const os = cleanText(str(body, "os", { max: 60 }), 60);
  const code = str(body, "code", { max: 64, pattern: /^[A-Za-z0-9_.:-]+$/ });
  const message = redact(cleanText(str(body, "message", { max: 2000 }), 1000));
  const context = redactedJson(body.context, 4096);
  await c.env.DB.prepare(
    "INSERT INTO errors (install_hash, app_version, os, code, message, context, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(await installHash(id), appVersion, os, code, message, context, c.now)
    .run();
  return json({ ok: true });
}

// ---------------------------------------------------------------------------------- feedback
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}$/;

export async function postFeedback(c: Ctx): Promise<Response> {
  await enforce(c.env, c.request, LIMITS.feedback, c.now);
  const body = asObject(await readJson(c.request, 48 * 1024));
  onlyKeys(body, ["installId", "appVersion", "os", "message", "email", "diagnostics"]);
  const id = body.installId === undefined || body.installId === null ? null : vInstallId(body);
  const appVersion = str(body, "appVersion", { max: 40, pattern: VERSION_RE });
  const os = cleanText(str(body, "os", { max: 60 }), 60);
  // Free text is redacted too: a pasted IP must never end up in storage.
  const message = redact(cleanMultiline(str(body, "message", { max: 8000 }), 4000));
  // The e-mail is volunteered by the user so we can reply; it is stored as given.
  const email = strOrNull(body, "email", { max: 254, pattern: EMAIL_RE });
  const diagnostics = redactedJson(body.diagnostics, 32 * 1024);
  const fid = randomString(10);
  await c.env.DB.prepare(
    "INSERT INTO feedback (id, install_hash, app_version, os, message, email, diagnostics, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(fid, id ? await installHash(id) : null, appVersion, os, message, email, diagnostics, c.now)
    .run();
  return json({ ok: true, id: fid });
}

// ---------------------------------------------------------------------------------- forget
/** Not in api.md: lets the app's "Delete my data" remove everything tied to an installId. */
export async function forget(c: Ctx): Promise<Response> {
  await enforce(c.env, c.request, LIMITS.errors, c.now);
  const body = asObject(await readJson(c.request, 512));
  onlyKeys(body, ["installId"]);
  const hash = await installHash(vInstallId(body));
  const { results: servers } = await c.env.DB.prepare(
    "SELECT DISTINCT server_ip FROM server_reports WHERE install_hash = ? LIMIT 200",
  )
    .bind(hash)
    .all<{ server_ip: string }>();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM results WHERE install_hash = ?").bind(hash),
    c.env.DB.prepare("DELETE FROM server_reports WHERE install_hash = ?").bind(hash),
    c.env.DB.prepare("DELETE FROM errors WHERE install_hash = ?").bind(hash),
    c.env.DB.prepare("DELETE FROM feedback WHERE install_hash = ?").bind(hash),
    c.env.DB.prepare("DELETE FROM certs WHERE install_hash = ?").bind(hash),
  ]);
  for (const s of servers) {
    const left = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM server_reports WHERE server_ip = ?")
      .bind(s.server_ip)
      .first<{ n: number }>();
    if (!left || left.n === 0) await c.env.DB.prepare("DELETE FROM servers WHERE ip = ?").bind(s.server_ip).run();
    else await recomputeServer(c.env, s.server_ip, null, c.now);
  }
  return json({ ok: true });
}
