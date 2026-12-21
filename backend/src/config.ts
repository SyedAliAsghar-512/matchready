// Bundled copies of shared/config/*.json (the single source of truth for the app, website and
// backend). Served to clients by GET /v1/config.
import regionsJson from "../../shared/config/regions.json";
import ispsJson from "../../shared/config/isps.json";
import streamingJson from "../../shared/config/streaming.json";
import citiesJson from "../../shared/config/cities.json";
import type { Env } from "./env";
import { parseIPv4 } from "./lib/ip";

export type RegionId = "me" | "asia" | "eu" | "krjp" | "na" | "sa" | "af";
export const REGION_IDS: readonly RegionId[] = ["me", "asia", "eu", "krjp", "na", "sa", "af"];

export const regionsConfig = regionsJson;
export const ispsConfig = ispsJson;
export const streamingConfig = streamingJson;
export const citiesConfig = citiesJson;

export const CONFIG_VERSION = Math.max(
  regionsJson.version,
  ispsJson.version,
  streamingJson.version,
  citiesJson.version,
);

export interface IspEntry {
  id: string;
  brand: string;
  asns: number[];
  mobile: boolean;
}

const ispByAsn = new Map<number, IspEntry>();
const ispById = new Map<string, IspEntry>();
for (const isp of ispsJson.isps as IspEntry[]) {
  ispById.set(isp.id, isp);
  for (const asn of isp.asns) ispByAsn.set(asn, isp);
}

export function ispForAsn(asn: number | null | undefined): IspEntry | null {
  if (asn == null) return null;
  return ispByAsn.get(asn) ?? null;
}

export function ispByIdOrNull(id: string | null | undefined): IspEntry | null {
  if (!id) return null;
  return ispById.get(id) ?? null;
}

export function isRegionId(v: unknown): v is RegionId {
  return typeof v === "string" && (REGION_IDS as readonly string[]).includes(v);
}

const regionNames = new Map<string, string>(regionsJson.regions.map((r) => [r.id, r.name]));
export function regionName(id: string): string {
  return regionNames.get(id) ?? id;
}

const cityByLower = new Map<string, string>(
  citiesJson.pakistan.map((c) => [c.name.toLowerCase(), c.name]),
);
/** Canonical city name from the bundled list, or null for anything else ("Other country"). */
export function canonicalCity(v: string | null | undefined): string | null {
  if (!v) return null;
  return cityByLower.get(v.trim().toLowerCase()) ?? null;
}

/** Friendly owner names for hosting / cloud ASNs. */
export const HOSTING_OWNERS: Record<number, string> = {
  132203: "Tencent Cloud",
  45090: "Tencent Cloud",
  132591: "Tencent Cloud",
  16509: "AWS",
  14618: "AWS",
  45102: "Alibaba Cloud",
  15169: "Google Cloud",
  396982: "Google Cloud",
  63949: "Akamai (Linode)",
  31898: "Oracle Cloud",
  136907: "Huawei Cloud",
  28885: "Omantel",
  8075: "Microsoft Azure",
  13335: "Cloudflare",
  20940: "Akamai",
  16625: "Akamai",
  21859: "Zenlayer",
  139341: "ACE (Tencent edge)",
  37963: "Alibaba Cloud",
  133929: "Tencent Cloud",
};

/**
 * Game-server ranges with no public route owner (no ASN), e.g. PUBG MOBILE's Pakistani servers
 * at Multinet Broadband. Reports for these IPs are accepted like hosting ASNs.
 */
export function gameHostFor(ipText: string): { owner: string; country: string } | null {
  const n = parseIPv4(ipText);
  if (n === null) return null;
  for (const g of (ispsJson as { gameHostPrefixes?: { prefix: string; owner: string; country: string }[] }).gameHostPrefixes ?? []) {
    const [base, bitsText] = g.prefix.split("/");
    const b = parseIPv4(base);
    const bits = Number(bitsText);
    if (b === null || !(bits >= 8 && bits <= 32)) continue;
    const mask = bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
    if (((n & mask) >>> 0) === ((b & mask) >>> 0)) return { owner: g.owner, country: g.country };
  }
  return null;
}

/** Hosting / cloud ASN allow-list: isps.json hostingAsns + the contract's list + HOSTING_ASNS_EXTRA. */
export function hostingAsns(env: Pick<Env, "HOSTING_ASNS_EXTRA">): Set<number> {
  const set = new Set<number>(ispsJson.hostingAsns);
  for (const k of Object.keys(HOSTING_OWNERS)) set.add(Number(k));
  for (const part of (env.HOSTING_ASNS_EXTRA ?? "").split(",")) {
    const n = Number(part.trim().replace(/^AS/i, ""));
    if (Number.isInteger(n) && n > 0) set.add(n);
  }
  return set;
}

/** Major Pakistani access ASNs watched on IODA. */
export const IODA_WATCHED_ASNS = [17557, 38193, 9541, 23674, 38264, 58470, 59257, 24499];
