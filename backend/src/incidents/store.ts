// Incident persistence shared by the API, the crons and the bots.
import type { Env } from "../env";
import { randomString } from "../lib/crypto";
import { DAY, HOUR, iso } from "../lib/time";

export type IncidentKind = "cable" | "isp" | "game" | "national" | "other";
export type IncidentStatus = "active" | "possible" | "resolved";
export type IncidentOrigin = "crowd" | "news" | "ioda" | "manual";

export interface IncidentSource {
  title: string;
  url: string;
  publisher: string;
}

/** API shape (shared/contracts/types.ts `Incident`). */
export interface Incident {
  id: string;
  kind: IncidentKind;
  status: IncidentStatus;
  title: string;
  detail: string;
  isps: string[];
  regions: string[];
  startedAt: string;
  resolvedAt: string | null;
  sources: IncidentSource[];
  addedMsEstimate: number | null;
}

export interface IncidentRow {
  id: string;
  kind: IncidentKind;
  status: IncidentStatus;
  title: string;
  detail: string;
  isps: string;
  regions: string;
  started_at: string;
  resolved_at: string | null;
  added_ms: number | null;
  origin: IncidentOrigin;
  topic: string | null;
  last_signal_at: number | null;
  normal_since: number | null;
  updated_at: number;
  notified_status: string | null;
}

function parseList(s: string): string[] {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function toIncident(row: IncidentRow, sources: IncidentSource[]): Incident {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    title: row.title,
    detail: row.detail,
    isps: parseList(row.isps),
    regions: parseList(row.regions),
    startedAt: row.started_at,
    resolvedAt: row.resolved_at,
    sources,
    addedMsEstimate: row.added_ms,
  };
}

async function sourcesFor(env: Env, ids: string[]): Promise<Map<string, IncidentSource[]>> {
  const map = new Map<string, IncidentSource[]>();
  if (ids.length === 0) return map;
  const placeholders = ids.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    `SELECT incident_id, title, url, publisher FROM incident_sources WHERE incident_id IN (${placeholders}) ORDER BY added_at`,
  )
    .bind(...ids)
    .all<{ incident_id: string; title: string; url: string; publisher: string }>();
  for (const r of results) {
    const list = map.get(r.incident_id) ?? [];
    list.push({ title: r.title, url: r.url, publisher: r.publisher });
    map.set(r.incident_id, list);
  }
  return map;
}

export async function hydrate(env: Env, rows: IncidentRow[]): Promise<Incident[]> {
  const src = await sourcesFor(
    env,
    rows.map((r) => r.id),
  );
  return rows.map((r) => toIncident(r, src.get(r.id) ?? []));
}

export async function openIncidentRows(env: Env): Promise<IncidentRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT * FROM incidents WHERE status IN ('active','possible') ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, started_at DESC LIMIT 50",
  ).all<IncidentRow>();
  return results;
}

export async function listIncidents(env: Env, now = Date.now()): Promise<{ active: Incident[]; recent: Incident[] }> {
  const open = await openIncidentRows(env);
  const { results: recent } = await env.DB.prepare(
    "SELECT * FROM incidents WHERE status = 'resolved' AND resolved_at >= ? ORDER BY resolved_at DESC LIMIT 20",
  )
    .bind(iso(now - 7 * DAY))
    .all<IncidentRow>();
  const all = await hydrate(env, [...open, ...recent]);
  return { active: all.slice(0, open.length), recent: all.slice(open.length) };
}

const KIND_PRIORITY: Record<IncidentKind, number> = { national: 0, cable: 1, game: 2, isp: 3, other: 4 };

/** The single most important open incident (for /v1/config). */
export function headline(incidents: Incident[]): Incident | null {
  const open = incidents.filter((i) => i.status !== "resolved");
  if (open.length === 0) return null;
  open.sort(
    (a, b) =>
      (a.status === "active" ? 0 : 1) - (b.status === "active" ? 0 : 1) ||
      KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind] ||
      b.startedAt.localeCompare(a.startedAt),
  );
  return open[0];
}

export async function findOpenByTopic(env: Env, topic: string): Promise<IncidentRow | null> {
  return env.DB.prepare(
    "SELECT * FROM incidents WHERE topic = ? AND status != 'resolved' ORDER BY started_at DESC LIMIT 1",
  )
    .bind(topic)
    .first<IncidentRow>();
}

export interface NewIncident {
  kind: IncidentKind;
  status: IncidentStatus;
  title: string;
  detail: string;
  isps: string[];
  regions: string[];
  startedAt: number;
  addedMs: number | null;
  origin: IncidentOrigin;
  topic: string;
}

export async function createIncident(env: Env, inc: NewIncident, now = Date.now()): Promise<string> {
  const id = randomString(12);
  await env.DB.prepare(
    `INSERT INTO incidents (id, kind, status, title, detail, isps, regions, started_at, resolved_at, added_ms,
       origin, topic, last_signal_at, normal_since, updated_at, notified_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, NULL)`,
  )
    .bind(
      id,
      inc.kind,
      inc.status,
      inc.title,
      inc.detail,
      JSON.stringify(inc.isps),
      JSON.stringify(inc.regions),
      iso(inc.startedAt),
      inc.addedMs,
      inc.origin,
      inc.topic,
      now,
      now,
    )
    .run();
  return id;
}

export async function resolveIncident(env: Env, id: string, now = Date.now()): Promise<void> {
  await env.DB.prepare(
    "UPDATE incidents SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE id = ? AND status != 'resolved'",
  )
    .bind(iso(now), now, id)
    .run();
}

export async function addSource(
  env: Env,
  incidentId: string,
  src: IncidentSource & { publishedAt?: number | null },
  now = Date.now(),
): Promise<boolean> {
  const r = await env.DB.prepare(
    "INSERT OR IGNORE INTO incident_sources (incident_id, title, url, publisher, published_at, added_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(incidentId, src.title, src.url, src.publisher, src.publishedAt ?? null, now)
    .run();
  return (r.meta.changes ?? 0) > 0;
}

export async function distinctPublishers(env: Env, incidentId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT DISTINCT publisher FROM incident_sources WHERE incident_id = ? ORDER BY publisher",
  )
    .bind(incidentId)
    .all<{ publisher: string }>();
  return results.map((r) => r.publisher);
}

/** True when the crowd currently shows a rise (an active crowd incident seen in the last hour). */
export async function hasCrowdSignal(env: Env, now = Date.now()): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 AS x FROM incidents WHERE origin = 'crowd' AND status = 'active' AND last_signal_at >= ? LIMIT 1",
  )
    .bind(now - HOUR)
    .first();
  return row !== null;
}
