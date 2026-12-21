// Small strict validators for request bodies. Every failure is a 400 with the offending field.
import { HttpError } from "./http";

type Obj = Record<string, unknown>;

function fail(field: string, msg: string): never {
  throw new HttpError(400, "invalid", `${field}: ${msg}`, { field });
}

export function asObject(v: unknown, field = "body"): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(field, "must be an object");
  return v as Obj;
}

/** Reject unknown keys so clients cannot smuggle extra data into storage. */
export function onlyKeys(o: Obj, allowed: readonly string[], field = "body"): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail(`${field}.${k}`, "unknown field");
}

interface StrOpts {
  min?: number;
  max: number;
  pattern?: RegExp;
}
export function str(o: Obj, key: string, opts: StrOpts): string {
  const v = o[key];
  if (typeof v !== "string") fail(key, "must be a string");
  const s = v.trim();
  if (s.length < (opts.min ?? 1)) fail(key, "too short");
  if (s.length > opts.max) fail(key, `longer than ${opts.max}`);
  if (opts.pattern && !opts.pattern.test(s)) fail(key, "bad format");
  return s;
}
export function strOrNull(o: Obj, key: string, opts: StrOpts): string | null {
  const v = o[key];
  if (v === null || v === undefined) return null;
  return str(o, key, opts);
}

interface NumOpts {
  min: number;
  max: number;
  int?: boolean;
}
export function num(o: Obj, key: string, opts: NumOpts): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isFinite(v)) fail(key, "must be a number");
  if (opts.int && !Number.isInteger(v)) fail(key, "must be an integer");
  if (v < opts.min || v > opts.max) fail(key, `must be between ${opts.min} and ${opts.max}`);
  return v;
}
export function numOrNull(o: Obj, key: string, opts: NumOpts): number | null {
  const v = o[key];
  if (v === null || v === undefined) return null;
  return num(o, key, opts);
}

export function bool(o: Obj, key: string, fallback?: boolean): boolean {
  const v = o[key];
  if (v === undefined && fallback !== undefined) return fallback;
  if (typeof v !== "boolean") fail(key, "must be a boolean");
  return v;
}

export function oneOf<T extends string>(o: Obj, key: string, values: readonly T[]): T {
  const v = o[key];
  if (typeof v !== "string" || !(values as readonly string[]).includes(v)) {
    fail(key, `must be one of ${values.join(", ")}`);
  }
  return v as T;
}
export function oneOfOrNull<T extends string>(o: Obj, key: string, values: readonly T[]): T | null {
  const v = o[key];
  if (v === null || v === undefined) return null;
  return oneOf(o, key, values);
}

export function arr(o: Obj, key: string, min: number, max: number): unknown[] {
  const v = o[key];
  if (!Array.isArray(v)) fail(key, "must be an array");
  if (v.length < min || v.length > max) fail(key, `must have ${min}..${max} items`);
  return v;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][0-9A-Za-z.-]{1,32})?$/;

export function installId(o: Obj, key = "installId"): string {
  return str(o, key, { max: 36, min: 36, pattern: UUID_RE }).toLowerCase();
}

/** ISO-8601 timestamp, returned as epoch ms. */
export function isoTime(o: Obj, key: string): number {
  const s = str(o, key, { max: 40, pattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/ });
  const t = Date.parse(s);
  if (!Number.isFinite(t)) fail(key, "bad date");
  return t;
}

// ------------------------------------------------------------------------------- sanitising
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/** Zero-width, bidi-override and BOM characters: removed entirely. */
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;

/** Plain single-line text: NFKC, no control / bidi / zero-width characters, collapsed spaces. */
export function cleanText(s: string, max: number): string {
  const out = s.normalize("NFKC").replace(INVISIBLE, "").replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  return Array.from(out).slice(0, max).join("");
}

/** Multi-line text (feedback): keeps newlines, strips other control characters. */
export function cleanMultiline(s: string, max: number): string {
  const out = s
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    .replace(INVISIBLE, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .trim();
  return Array.from(out).slice(0, max).join("");
}

/** Nicknames / team names: also strips markup-significant characters. */
export function cleanName(s: unknown, max: number): string | null {
  if (typeof s !== "string") return null;
  const out = cleanText(redact(s).replace(/[<>&"'`\\{}[\]]/g, ""), max);
  return out.length > 0 ? out : null;
}

const IPV4_ANY = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const IPV6_ANY =
  /(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:)*[0-9a-f]{0,4}::(?:[0-9a-f]{1,4}:)*[0-9a-f]{0,4}(?:%\w+)?/gi;
const EMAIL_ANY = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

/** Removes anything that looks like an IP address, MAC address or e-mail from free text. */
export function redact(s: string): string {
  return s
    .replace(EMAIL_ANY, "[email]")
    .replace(IPV4_ANY, "[ip]")
    .replace(IPV6_ANY, (m) => (m.includes(":") && m.replace(/[^:]/g, "").length >= 2 ? "[ip]" : m));
}

/** JSON-serialise an arbitrary value with a byte cap, redacting sensitive strings inside it. */
export function redactedJson(v: unknown, maxBytes: number): string | null {
  if (v === undefined || v === null) return null;
  const walk = (x: unknown, depth: number): unknown => {
    if (depth > 6) return "[depth]";
    if (typeof x === "string") return redact(cleanMultiline(x, 2000));
    if (typeof x === "number" || typeof x === "boolean" || x === null) return x;
    if (Array.isArray(x)) return x.slice(0, 100).map((i) => walk(i, depth + 1));
    if (typeof x === "object") {
      const out: Record<string, unknown> = {};
      let i = 0;
      for (const [k, val] of Object.entries(x as Obj)) {
        if (i++ >= 100) break;
        // Never keep fields that are obviously identifying.
        if (/^(ip|publicIp|publicIpv6|wanIp|localIp|gateway|gatewayIp|mac|ssid|bssid|email)$/i.test(k)) continue;
        out[redact(cleanText(k, 64))] = walk(val, depth + 1);
      }
      return out;
    }
    return null;
  };
  const s = JSON.stringify(walk(v, 0));
  if (new TextEncoder().encode(s).byteLength > maxBytes) {
    throw new HttpError(413, "too-large", `JSON field larger than ${maxBytes} bytes`);
  }
  return s;
}
