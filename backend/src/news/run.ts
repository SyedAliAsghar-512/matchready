// News + IODA cron (*/15). Fetches Pakistani news RSS feeds and IODA outage alerts, stores
// matching headlines (headline + link + publisher only), and maintains one rolling news
// incident: 2 distinct sources (or 1 + a crowd signal) -> active, 1 source -> possible.
// News incidents auto-resolve 72 h after the last new item unless the crowd still shows a rise.
import type { Env } from "../env";
import { IODA_WATCHED_ASNS, ispForAsn } from "../config";
import {
  addSource,
  createIncident,
  distinctPublishers,
  findOpenByTopic,
  hasCrowdSignal,
  resolveIncident,
  type IncidentRow,
} from "../incidents/store";
import { HOUR } from "../lib/time";
import { cableName, matchNews, type Match } from "./match";
import { canonicalLink, parseFeed, titleKey, type FeedItem } from "./parse";

/** Verified 2026-12-21 (all return RSS 2.0). */
export const FEEDS: { publisher: string; url: string }[] = [
  { publisher: "Dawn", url: "https://www.dawn.com/feeds/home" },
  { publisher: "Dawn", url: "https://www.dawn.com/feeds/business" },
  { publisher: "Dawn", url: "https://www.dawn.com/feeds/tech" },
  { publisher: "ProPakistani", url: "https://propakistani.pk/feed/" },
  { publisher: "TechJuice", url: "https://www.techjuice.pk/feed/" },
  { publisher: "Express Tribune", url: "https://tribune.com.pk/feed/home" },
  { publisher: "Express Tribune", url: "https://tribune.com.pk/feed/technology" },
  { publisher: "Business Recorder", url: "https://www.brecorder.com/feeds/latest-news" },
  { publisher: "Business Recorder", url: "https://www.brecorder.com/feeds/technology" },
];

export const IODA_API = "https://api.ioda.inetintel.cc.gatech.edu/v2";
export const IODA_DASHBOARD = "https://ioda.inetintel.cc.gatech.edu";

export const NEWS = {
  MAX_ITEM_AGE_MS: 72 * HOUR,
  RESOLVE_AFTER_MS: 72 * HOUR,
  FEED_MAX_BYTES: 3 * 1024 * 1024,
  IODA_WINDOW_MS: 6 * HOUR,
  IODA_ONGOING_MS: 2 * HOUR,
  IODA_STALE_MS: 6 * HOUR,
};

const UA = {
  "User-Agent": "MatchReady-NewsBot/1.0 (internet status for gamers)",
  Accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8",
};

async function fetchText(url: string, maxBytes: number): Promise<string | null> {
  try {
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(10_000), redirect: "follow" });
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
    const buf = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
    let off = 0;
    for (const c of chunks) {
      buf.set(c, off);
      off += c.byteLength;
    }
    return new TextDecoder().decode(buf);
  } catch {
    return null;
  }
}

interface Candidate {
  publisher: string;
  item: FeedItem;
  link: string;
  key: string;
  match: Match;
}

export interface NewsReport {
  feedsOk: number;
  feedsFailed: string[];
  matched: number;
  stored: number;
  incidentId: string | null;
  ioda: { country: boolean; asns: number[]; failed: boolean };
}

/** Pure part: parse feed texts and pick the relevant, recent items. */
export function selectCandidates(feeds: { publisher: string; xml: string }[], now: number): Candidate[] {
  const out: Candidate[] = [];
  const seenLinks = new Set<string>();
  const seenKeys = new Set<string>();
  for (const f of feeds) {
    for (const item of parseFeed(f.xml)) {
      if (item.publishedAt !== null && (now - item.publishedAt > NEWS.MAX_ITEM_AGE_MS || item.publishedAt > now + HOUR)) {
        continue;
      }
      const match = matchNews(item.title, item.summary);
      if (!match) continue;
      const link = canonicalLink(item.link);
      const key = titleKey(item.title);
      if (seenLinks.has(link) || seenKeys.has(key)) continue;
      seenLinks.add(link);
      seenKeys.add(key);
      out.push({ publisher: f.publisher, item, link, key, match });
    }
  }
  return out;
}

interface NewsMeta {
  /** Named cables mentioned by the incident's news items. */
  cables: string[];
  /** Any item matched a cable keyword (named or generic "submarine cable"). */
  anyCable: boolean;
}

async function newsMeta(env: Env, incidentId: string): Promise<NewsMeta> {
  const { results } = await env.DB.prepare("SELECT keywords FROM news_items WHERE incident_id = ?")
    .bind(incidentId)
    .all<{ keywords: string }>();
  const cables = new Set<string>();
  let anyCable = false;
  for (const r of results) {
    try {
      const m = JSON.parse(r.keywords) as Match;
      m.cables?.forEach((c) => cables.add(c));
      if (m.topic === "cable") anyCable = true;
    } catch {
      /* ignore malformed rows */
    }
  }
  return { cables: [...cables], anyCable };
}

function describe(
  meta: NewsMeta,
  publishers: string[],
  status: "active" | "possible",
): { kind: "cable" | "national"; title: string; detail: string } {
  const names = meta.cables.map(cableName).slice(0, 3);
  const anyCable = meta.anyCable;
  let kind: "cable" | "national" = anyCable ? "cable" : "national";
  let title: string;
  if (names.length === 1) title = `${names[0]} cable fault: slow international internet`;
  else if (names.length > 1) title = `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]} cable faults: slow international internet`;
  else if (anyCable) title = "Submarine cable fault: slow international internet";
  else if (publishers.length === 1 && publishers[0] === "IODA") {
    title = "Internet disruption in Pakistan detected by IODA";
    kind = "national";
  } else title = "Internet slowdown reported across Pakistan";
  const src = publishers.join(", ");
  const detail =
    (kind === "cable"
      ? "News reports say an undersea internet cable serving Pakistan has a problem. International connections — including game servers outside Pakistan — may be slower than usual until repairs finish."
      : "Reports say internet in Pakistan is slower or disrupted right now. This can raise ping to every game region and is outside your control.") +
    ` Sources: ${src}.` +
    (status === "possible" ? " Only one source so far, so this is not confirmed yet." : "");
  return { kind, title, detail };
}

/** Recompute status / title of open news incidents and auto-resolve stale ones. */
export async function reevaluateNewsIncidents(env: Env, now = Date.now()): Promise<string[]> {
  const resolved: string[] = [];
  const { results } = await env.DB.prepare(
    "SELECT * FROM incidents WHERE topic = 'news' AND status != 'resolved'",
  ).all<IncidentRow>();
  if (results.length === 0) return resolved;
  const crowd = await hasCrowdSignal(env, now);
  for (const inc of results) {
    const lastNews = inc.last_signal_at ?? inc.updated_at;
    if (now - lastNews >= NEWS.RESOLVE_AFTER_MS && !crowd) {
      await resolveIncident(env, inc.id, now);
      resolved.push(inc.id);
      continue;
    }
    const pubs = await distinctPublishers(env, inc.id);
    const status: "active" | "possible" =
      inc.status === "active" || pubs.length >= 2 || (pubs.length >= 1 && crowd) ? "active" : "possible";
    const d = describe(await newsMeta(env, inc.id), pubs, status);
    if (status !== inc.status || d.title !== inc.title || d.detail !== inc.detail || d.kind !== inc.kind) {
      await env.DB.prepare("UPDATE incidents SET status = ?, kind = ?, title = ?, detail = ?, updated_at = ? WHERE id = ?")
        .bind(status, d.kind, d.title, d.detail, now, inc.id)
        .run();
    }
  }
  return resolved;
}

async function rollingNewsIncident(env: Env, startedAt: number, now: number): Promise<string> {
  const open = await findOpenByTopic(env, "news");
  if (open) return open.id;
  return createIncident(
    env,
    {
      kind: "national",
      status: "possible",
      title: "Internet slowdown reported across Pakistan",
      detail: "",
      isps: [],
      regions: [],
      startedAt,
      addedMs: null,
      origin: "news",
      topic: "news",
    },
    now,
  );
}

/** Store new matching items and attach them to the rolling news incident. */
export async function ingestCandidates(env: Env, candidates: Candidate[], now = Date.now()): Promise<{ stored: number; incidentId: string | null }> {
  if (candidates.length === 0) return { stored: 0, incidentId: null };
  // Drop items already stored (same link, or same headline within 7 days).
  const fresh: Candidate[] = [];
  for (const c of candidates) {
    const dup = await env.DB.prepare(
      "SELECT 1 AS x FROM news_items WHERE link = ? OR (title_key = ? AND fetched_at >= ?) LIMIT 1",
    )
      .bind(c.link, c.key, now - 7 * 24 * HOUR)
      .first();
    if (!dup) fresh.push(c);
  }
  if (fresh.length === 0) return { stored: 0, incidentId: null };
  const startedAt = Math.min(...fresh.map((c) => c.item.publishedAt ?? now));
  const incidentId = await rollingNewsIncident(env, Math.min(startedAt, now), now);
  for (const c of fresh) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO news_items (link, title_key, title, publisher, published_at, fetched_at, topic, keywords, incident_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        c.link,
        c.key,
        c.item.title,
        c.publisher,
        c.item.publishedAt ?? now,
        now,
        c.match.topic,
        JSON.stringify(c.match),
        incidentId,
      )
      .run();
    await addSource(env, incidentId, { title: c.item.title, url: c.link, publisher: c.publisher, publishedAt: c.item.publishedAt }, now);
  }
  await env.DB.prepare("UPDATE incidents SET last_signal_at = ?, updated_at = ? WHERE id = ?")
    .bind(now, now, incidentId)
    .run();
  return { stored: fresh.length, incidentId };
}

// ------------------------------------------------------------------------------------ IODA
export interface IodaAlert {
  datasource: string;
  time: number; // unix seconds
  level: string; // 'critical' | 'warning' | 'normal'
  value: number | null;
  historyValue: number | null;
}

export function parseIodaAlerts(body: unknown): IodaAlert[] | null {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return null;
  const out: IodaAlert[] = [];
  for (const a of data) {
    if (typeof a !== "object" || a === null) continue;
    const o = a as Record<string, unknown>;
    if (typeof o.datasource !== "string" || typeof o.time !== "number" || typeof o.level !== "string") continue;
    out.push({
      datasource: o.datasource,
      time: o.time,
      level: o.level,
      value: typeof o.value === "number" ? o.value : null,
      historyValue: typeof o.historyValue === "number" ? o.historyValue : null,
    });
  }
  return out;
}

/** Datasources whose latest alert is still 'critical' (recent), plus the deepest drop ratio. */
export function ongoingOutage(alerts: IodaAlert[], now: number): { datasources: string[]; worstRatio: number } | null {
  const latest = new Map<string, IodaAlert>();
  for (const a of alerts) {
    const cur = latest.get(a.datasource);
    if (!cur || a.time > cur.time) latest.set(a.datasource, a);
  }
  const ds: string[] = [];
  let worst = 1;
  for (const a of latest.values()) {
    if (a.level !== "critical") continue;
    if (now / 1000 - a.time > NEWS.IODA_ONGOING_MS / 1000) continue;
    ds.push(a.datasource);
    if (a.value !== null && a.historyValue) worst = Math.min(worst, a.value / a.historyValue);
  }
  return ds.length ? { datasources: ds.sort(), worstRatio: worst } : null;
}

export function iodaAlertsUrl(entityType: "country" | "asn", code: string, now: number): string {
  const from = Math.floor((now - NEWS.IODA_WINDOW_MS) / 1000);
  const until = Math.floor(now / 1000);
  return `${IODA_API}/outages/alerts?entityType=${entityType}&entityCode=${encodeURIComponent(code)}&from=${from}&until=${until}`;
}

async function fetchIoda(entityType: "country" | "asn", code: string, now: number): Promise<IodaAlert[] | null> {
  try {
    const res = await fetch(iodaAlertsUrl(entityType, code, now), {
      headers: { "User-Agent": UA["User-Agent"], Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.warn(`ioda ${entityType} ${code}: HTTP ${res.status}`);
      return null;
    }
    return parseIodaAlerts(await res.json());
  } catch (e) {
    console.warn(`ioda ${entityType} ${code}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

export async function runIoda(env: Env, now = Date.now()): Promise<NewsReport["ioda"]> {
  const report = { country: false, asns: [] as number[], failed: false };
  const country = await fetchIoda("country", "PK", now);
  if (country === null) report.failed = true;
  const pk = country ? ongoingOutage(country, now) : null;
  if (pk) {
    report.country = true;
    const id = await rollingNewsIncident(env, now, now);
    await addSource(
      env,
      id,
      {
        title: `IODA: ${pk.datasources.join(", ")} signal dropped for Pakistan`,
        url: `${IODA_DASHBOARD}/country/PK`,
        publisher: "IODA",
      },
      now,
    );
    await env.DB.prepare("UPDATE incidents SET last_signal_at = ?, updated_at = ? WHERE id = ?").bind(now, now, id).run();
  }

  const results = await Promise.all(IODA_WATCHED_ASNS.map(async (asn) => ({ asn, alerts: await fetchIoda("asn", String(asn), now) })));
  for (const { asn, alerts } of results) {
    const topic = `ioda:asn:${asn}`;
    const open = await findOpenByTopic(env, topic);
    if (alerts === null) {
      report.failed = true;
      if (open && now - (open.last_signal_at ?? open.updated_at) >= NEWS.IODA_STALE_MS) await resolveIncident(env, open.id, now);
      continue;
    }
    const o = ongoingOutage(alerts, now);
    // ASN-level IODA alerts are noisy: need two datasources, or one with a >= 20% drop.
    const strong = o && (o.datasources.length >= 2 || o.worstRatio < 0.8);
    if (!strong) {
      if (open) await resolveIncident(env, open.id, now);
      continue;
    }
    report.asns.push(asn);
    const isp = ispForAsn(asn);
    const brand = isp?.brand ?? `AS${asn}`;
    const crowd = isp
      ? await env.DB.prepare(
          "SELECT 1 AS x FROM incidents WHERE origin = 'crowd' AND status = 'active' AND topic LIKE ? AND last_signal_at >= ? LIMIT 1",
        )
          .bind(`isp:${isp.id}:%`, now - HOUR)
          .first()
      : null;
    let id = open?.id;
    if (!id) {
      id = await createIncident(
        env,
        {
          kind: "isp",
          status: crowd ? "active" : "possible",
          title: `${brand}: connectivity drop detected by IODA`,
          detail: `IODA (Georgia Tech) sees a drop in ${brand}'s ${o!.datasources.join(" / ")} signals. Some ${brand} users may be offline or see very high ping.`,
          isps: isp ? [isp.id] : [],
          regions: [],
          startedAt: now,
          addedMs: null,
          origin: "ioda",
          topic,
        },
        now,
      );
    } else {
      await env.DB.prepare(
        "UPDATE incidents SET last_signal_at = ?, updated_at = ?, status = CASE WHEN ? THEN 'active' ELSE status END WHERE id = ?",
      )
        .bind(now, now, crowd ? 1 : 0, id)
        .run();
    }
    await addSource(
      env,
      id,
      { title: `IODA: ${o!.datasources.join(", ")} signal dropped for AS${asn}`, url: `${IODA_DASHBOARD}/asn/${asn}`, publisher: "IODA" },
      now,
    );
  }
  return report;
}

export async function runNews(env: Env, now = Date.now()): Promise<NewsReport> {
  const fetched = await Promise.all(
    FEEDS.map(async (f) => ({ ...f, xml: await fetchText(f.url, NEWS.FEED_MAX_BYTES) })),
  );
  const ok = fetched.filter((f): f is { publisher: string; url: string; xml: string } => f.xml !== null);
  const candidates = selectCandidates(ok, now);
  const { stored, incidentId } = await ingestCandidates(env, candidates, now);
  const ioda = await runIoda(env, now);
  await reevaluateNewsIncidents(env, now);
  return {
    feedsOk: ok.length,
    feedsFailed: fetched.filter((f) => f.xml === null).map((f) => f.url),
    matched: candidates.length,
    stored,
    incidentId,
    ioda,
  };
}

