// IP owner lookup: RIPEstat prefix-overview (ASN + holder) and RIPE IPmap (city / country),
// cached for 7 days in D1. Failures degrade to nulls and are never cached.
import type { Env } from "../env";
import { HOSTING_OWNERS, ispForAsn } from "../config";
import { isPublicIp, type ParsedIp } from "./ip";
import { DAY } from "./time";

export interface IpInfo {
  asn: number | null;
  asName: string | null;
  city: string | null;
  country: string | null;
  owner: string | null;
}

export const EMPTY_INFO: IpInfo = { asn: null, asName: null, city: null, country: null, owner: null };

export const IPINFO_TTL_MS = 7 * DAY;
/** External lookups per request: each IP costs 2 subrequests, Workers free plan allows 50. */
export const LOOKUP_BUDGET = 20;
const CONCURRENCY = 6;
const TIMEOUT_MS = 5000;
const UA = { "User-Agent": "MatchReady-API/1.0 (network diagnostics)" };

export const RIPESTAT_URL = (ip: string) =>
  `https://stat.ripe.net/data/prefix-overview/data.json?resource=${encodeURIComponent(ip)}&sourceapp=matchready`;
export const IPMAP_URL = (ip: string) => `https://ipmap-api.ripe.net/v1/locate/${encodeURIComponent(ip)}/best`;

export function ownerName(asn: number | null, holder: string | null): string | null {
  if (asn !== null && HOSTING_OWNERS[asn]) return HOSTING_OWNERS[asn];
  const isp = ispForAsn(asn);
  if (isp) return isp.brand;
  if (!holder) return null;
  const idx = holder.indexOf(" - ");
  const name = idx >= 0 ? holder.slice(idx + 3) : holder;
  return name.trim().slice(0, 80) || null;
}

interface RipeResult {
  ok: boolean;
  asn: number | null;
  holder: string | null;
  prefix: string | null;
}

async function ripePrefix(ip: string): Promise<RipeResult> {
  try {
    const res = await fetch(RIPESTAT_URL(ip), { headers: UA, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return { ok: false, asn: null, holder: null, prefix: null };
    const body = (await res.json()) as {
      status?: string;
      data?: { asns?: { asn?: number; holder?: string }[]; resource?: string; announced?: boolean };
    };
    if (body.status && body.status !== "ok") return { ok: false, asn: null, holder: null, prefix: null };
    const first = body.data?.asns?.[0];
    return {
      ok: true,
      asn: typeof first?.asn === "number" ? first.asn : null,
      holder: typeof first?.holder === "string" ? first.holder.slice(0, 120) : null,
      prefix: typeof body.data?.resource === "string" ? body.data.resource.slice(0, 64) : null,
    };
  } catch {
    return { ok: false, asn: null, holder: null, prefix: null };
  }
}

interface MapResult {
  ok: boolean;
  city: string | null;
  country: string | null;
}

async function ipmapLocate(ip: string): Promise<MapResult> {
  try {
    const res = await fetch(IPMAP_URL(ip), { headers: UA, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return { ok: false, city: null, country: null };
    const body = (await res.json()) as {
      location?: { cityName?: string; countryCodeAlpha2?: string } | null;
    };
    const loc = body.location;
    return {
      ok: true,
      city: typeof loc?.cityName === "string" ? loc.cityName.slice(0, 80) : null,
      country: typeof loc?.countryCodeAlpha2 === "string" ? loc.countryCodeAlpha2.slice(0, 2).toUpperCase() : null,
    };
  } catch {
    return { ok: false, city: null, country: null };
  }
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

export interface LookupOptions {
  /** Max number of uncached IPs looked up in this call. */
  budget?: number;
  /** IPs that may be looked up but must never be written to the cache (e.g. the caller's own IP). */
  noCache?: Set<string>;
  /** Only the ASN is needed (skips IPmap when there is no cache entry). */
  asnOnly?: boolean;
  now?: number;
}

/** Look up many IPs. Keys of the returned map are canonical IP text. */
export async function lookupIps(env: Env, ips: ParsedIp[], opts: LookupOptions = {}): Promise<Map<string, IpInfo>> {
  const now = opts.now ?? Date.now();
  const out = new Map<string, IpInfo>();
  const wanted: string[] = [];
  for (const ip of ips) {
    if (out.has(ip.text) || wanted.includes(ip.text)) continue;
    if (!isPublicIp(ip)) out.set(ip.text, { ...EMPTY_INFO });
    else wanted.push(ip.text);
  }
  if (wanted.length === 0) return out;

  // 1. cache
  const cached = new Map<string, IpInfo>();
  for (let i = 0; i < wanted.length; i += 50) {
    const chunk = wanted.slice(i, i + 50);
    const { results } = await env.DB.prepare(
      `SELECT ip, asn, as_name, city, country, owner FROM ipinfo_cache WHERE fetched_at >= ? AND ip IN (${chunk
        .map(() => "?")
        .join(",")})`,
    )
      .bind(now - IPINFO_TTL_MS, ...chunk)
      .all<{ ip: string; asn: number | null; as_name: string | null; city: string | null; country: string | null; owner: string | null }>();
    for (const r of results) {
      cached.set(r.ip, { asn: r.asn, asName: r.as_name, city: r.city, country: r.country, owner: r.owner });
    }
  }

  // 2. fetch the misses (bounded budget, limited concurrency)
  const misses = wanted.filter((ip) => !cached.has(ip));
  const budget = opts.budget ?? LOOKUP_BUDGET;
  const toFetch = misses.slice(0, budget);
  const fetched = new Map<string, IpInfo>();
  const writes: D1PreparedStatement[] = [];
  await pool(toFetch, CONCURRENCY, async (ip) => {
    const [ripe, map] = await Promise.all([
      ripePrefix(ip),
      opts.asnOnly ? Promise.resolve<MapResult>({ ok: false, city: null, country: null }) : ipmapLocate(ip),
    ]);
    const info: IpInfo = {
      asn: ripe.asn,
      asName: ripe.holder,
      city: map.city,
      country: map.country,
      owner: ownerName(ripe.asn, ripe.holder),
    };
    fetched.set(ip, info);
    if (ripe.ok && map.ok && !opts.noCache?.has(ip)) {
      writes.push(
        env.DB.prepare(
          "INSERT OR REPLACE INTO ipinfo_cache (ip, asn, as_name, city, country, owner, prefix, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ).bind(ip, info.asn, info.asName, info.city, info.country, info.owner, ripe.prefix, now),
      );
    }
  });
  if (writes.length) await env.DB.batch(writes);

  for (const ip of wanted) out.set(ip, cached.get(ip) ?? fetched.get(ip) ?? { ...EMPTY_INFO });
  return out;
}
