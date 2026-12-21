// HTTP helpers: JSON responses, errors, size-limited body reading, CORS and security headers.

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message ?? code);
  }
}

export function json(data: unknown, init: ResponseInit & { cache?: string } = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", init.cache ?? "no-store");
  return new Response(JSON.stringify(data), { status: init.status ?? 200, headers });
}

export function errorResponse(err: HttpError): Response {
  return json({ error: err.code, message: err.message, ...(err.extra ?? {}) }, { status: err.status });
}

/** Read a request body as text with a hard byte cap (checks Content-Length and the real stream). */
export async function readTextLimited(request: Request, maxBytes: number): Promise<string> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null) {
    const n = Number(declared);
    if (!Number.isFinite(n) || n < 0) throw new HttpError(400, "bad-length");
    if (n > maxBytes) throw new HttpError(413, "too-large", `Body larger than ${maxBytes} bytes`);
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, "too-large", `Body larger than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf);
  } catch {
    throw new HttpError(400, "bad-encoding", "Body must be UTF-8");
  }
}

export async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  const ct = request.headers.get("Content-Type") ?? "";
  if (ct && !/^application\/json\b/i.test(ct) && !/^text\/plain\b/i.test(ct)) {
    throw new HttpError(415, "unsupported-media-type", "Send application/json");
  }
  const text = await readTextLimited(request, maxBytes);
  if (!text) throw new HttpError(400, "empty-body");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "bad-json", "Body is not valid JSON");
  }
}

// ---------------------------------------------------------------------------------- CORS
const APP_ORIGINS = new Set(["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"]);
const LOCAL_DEV_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

/** Paths whose every method is open to any origin (squad, phone light test, organizer pages). */
function isPublicCorsPath(path: string): boolean {
  return (
    path === "/v1/ping" ||
    path.startsWith("/v1/speed/") ||
    path === "/v1/squad" ||
    path.startsWith("/v1/squad/") ||
    path === "/v1/events" ||
    path.startsWith("/v1/events/")
  );
}

export function corsHeaders(request: Request, path: string, method: string): Record<string, string> {
  if (!path.startsWith("/v1/")) return {};
  const origin = request.headers.get("Origin");
  if (method === "GET" || method === "HEAD" || isPublicCorsPath(path)) {
    return { "Access-Control-Allow-Origin": "*" };
  }
  if (origin && (APP_ORIGINS.has(origin) || LOCAL_DEV_ORIGIN.test(origin))) {
    return { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
  }
  return {};
}

export function preflight(request: Request, path: string): Response {
  const wanted = (request.headers.get("Access-Control-Request-Method") ?? "GET").toUpperCase();
  const cors = corsHeaders(request, path, wanted);
  const headers = new Headers(cors);
  if (cors["Access-Control-Allow-Origin"]) {
    headers.set("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Content-Type, X-MR-Client");
    headers.set("Access-Control-Max-Age", "86400");
  }
  return new Response(null, { status: 204, headers });
}

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "interest-cohort=()",
};

/** Adds CORS + security headers. WebSocket upgrades (101) are returned untouched. */
export function finalize(response: Response, request: Request, path: string): Response {
  if (response.status === 101 || response.webSocket) return response;
  const res = new Response(response.body, response);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
  for (const [k, v] of Object.entries(corsHeaders(request, path, request.method.toUpperCase()))) {
    res.headers.set(k, v);
  }
  return res;
}

/** The app identifies itself with `X-MR-Client: app/<version>`. */
export function appClientVersion(request: Request): string | null {
  const v = request.headers.get("X-MR-Client") ?? "";
  const m = /^app\/(\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][0-9A-Za-z.-]{1,32})?)$/.exec(v.trim());
  return m ? m[1] : null;
}

/** The caller's IP. Used only transiently (whoami echo, salted rate-limit hash). Never stored. */
export function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "0.0.0.0";
}
