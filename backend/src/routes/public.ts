// /v1/health, /v1/whoami, /v1/config, /v1/incidents, /v1/ping
import { API_VERSION } from "../env";
import {
  CONFIG_VERSION,
  citiesConfig,
  ispForAsn,
  ispsConfig,
  regionsConfig,
  streamingConfig,
  hostingAsns,
} from "../config";
import { headline, hydrate, listIncidents, openIncidentRows } from "../incidents/store";
import { json } from "../lib/http";
import type { Ctx } from "../router";

export function health(): Response {
  return json({ ok: true, version: API_VERSION });
}

export function whoami(c: Ctx): Response {
  const cf = (c.request.cf ?? {}) as { asn?: unknown; asOrganization?: unknown; city?: unknown; country?: unknown };
  const asn = typeof cf.asn === "number" && cf.asn > 0 ? cf.asn : null;
  const asName = typeof cf.asOrganization === "string" && cf.asOrganization ? cf.asOrganization : null;
  const isp = ispForAsn(asn);
  // The IP is echoed back to the caller only; it is never stored or logged.
  const ip = c.request.headers.get("CF-Connecting-IP");
  return json(
    {
      asn,
      asName,
      ispId: isp?.id ?? null,
      brand: isp?.brand ?? asName ?? "Your ISP",
      mobile: isp?.mobile ?? false,
      city: typeof cf.city === "string" ? cf.city : null,
      country: typeof cf.country === "string" ? cf.country : null,
      ip,
    },
    { cache: "private, no-store" },
  );
}

export async function config(c: Ctx): Promise<Response> {
  const open = await hydrate(c.env, await openIncidentRows(c.env));
  return json(
    {
      version: CONFIG_VERSION,
      regions: regionsConfig.regions,
      regionLockNote: regionsConfig.regionLockNote,
      stabilityTargets: regionsConfig.stabilityTargets,
      stun: regionsConfig.stun,
      isps: ispsConfig.isps,
      pta: ispsConfig.pta,
      hostingAsns: [...hostingAsns(c.env)].sort((a, b) => a - b),
      streaming: streamingConfig,
      cities: citiesConfig,
      minAppVersion: c.env.MIN_APP_VERSION,
      latestAppVersion: c.env.LATEST_APP_VERSION,
      incident: headline(open),
    },
    { cache: "public, max-age=120" },
  );
}

export async function incidents(c: Ctx): Promise<Response> {
  return json(await listIncidents(c.env, c.now), { cache: "public, max-age=60" });
}

export function ping(): Response {
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
