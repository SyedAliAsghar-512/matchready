// Discord + Telegram bots. Both are optional: without their secrets the endpoints return 404
// and the crons skip posting.
import type { Env } from "../env";
import { REGION_IDS, isRegionId, regionName } from "../config";
import { hydrate, openIncidentRows, type Incident, type IncidentRow } from "../incidents/store";
import { sha256Hex, verifyEd25519 } from "../lib/crypto";
import { HttpError, json, readTextLimited } from "../lib/http";
import { HOUR, formatPkTime } from "../lib/time";
import { computeRegionStatus } from "../routes/community";
import type { Ctx } from "../router";

// ---------------------------------------------------------------------------------- text
const STATUS_WORD = { ok: "OK", degraded: "Slow right now", unknown: "Not enough data" } as const;

function incidentLine(i: Pick<Incident, "status" | "title">): string {
  return `• ${i.status === "possible" ? "[possible] " : ""}${i.title}`;
}

export async function statusText(env: Env, region: string | null, now = Date.now()): Promise<string> {
  const statuses = await computeRegionStatus(env, now);
  const open = await hydrate(env, await openIncidentRows(env));
  const regions = region && isRegionId(region) ? [region] : [...REGION_IDS];
  const lines = [`MatchReady status — ${formatPkTime(now)} PKT`];
  for (const r of regions) {
    const s = statuses.find((x) => x.regionId === r)!;
    const ms = s.medianMs !== null ? `, typical ping ${s.medianMs} ms (${s.sample} checks in the last hour)` : "";
    lines.push(`• ${regionName(r)}: ${STATUS_WORD[s.status]}${ms}`);
  }
  const relevant = open.filter((i) => !region || i.regions.length === 0 || i.regions.includes(region));
  lines.push("");
  lines.push(relevant.length ? "Incidents:" : "No known incidents right now.");
  for (const i of relevant.slice(0, 8)) lines.push(incidentLine(i));
  return lines.join("\n");
}

export async function incidentsText(env: Env): Promise<string> {
  const open = await hydrate(env, await openIncidentRows(env));
  if (open.length === 0) return "No known incidents right now. Internet to the game regions looks normal.";
  const lines = ["Current incidents:"];
  for (const i of open.slice(0, 10)) {
    lines.push(incidentLine(i));
    if (i.sources.length) lines.push(`  Source: ${i.sources[0].publisher} — ${i.sources[0].url}`);
  }
  return lines.join("\n");
}

export function incidentPost(i: Incident, previous: string | null): string {
  if (i.status === "resolved") return `✅ Resolved: ${i.title}`;
  const head =
    i.status === "active" && previous === "possible"
      ? "⚠️ Confirmed"
      : i.status === "active"
        ? "⚠️ Incident"
        : "❔ Possible incident";
  const src = i.sources.length ? `\nSources: ${i.sources.slice(0, 3).map((s) => `${s.publisher} ${s.url}`).join(" · ")}` : "";
  return `${head}: ${i.title}\n${i.detail}${src}`.slice(0, 1900);
}

// ---------------------------------------------------------------------------------- Discord
export async function discordInteractions(c: Ctx): Promise<Response> {
  const key = c.env.DISCORD_PUBLIC_KEY;
  if (!key) throw new HttpError(404, "not-found", "Not found");
  const sig = c.request.headers.get("X-Signature-Ed25519") ?? "";
  const ts = c.request.headers.get("X-Signature-Timestamp") ?? "";
  const body = await readTextLimited(c.request, 64 * 1024);
  if (!sig || !ts || !(await verifyEd25519(key, sig, ts + body))) {
    return new Response("invalid request signature", { status: 401 });
  }
  let interaction: { type?: number; data?: { name?: string; options?: { name: string; value: unknown }[] } };
  try {
    interaction = JSON.parse(body);
  } catch {
    throw new HttpError(400, "bad-json");
  }
  if (interaction.type === 1) return json({ type: 1 }); // PING
  if (interaction.type === 2) {
    const name = interaction.data?.name;
    let content = "Unknown command.";
    if (name === "status") {
      const region = interaction.data?.options?.find((o) => o.name === "region")?.value;
      content = await statusText(c.env, typeof region === "string" ? region : null, c.now);
    } else if (name === "incidents") {
      content = await incidentsText(c.env);
    }
    return json({ type: 4, data: { content: content.slice(0, 1990), allowed_mentions: { parse: [] } } });
  }
  return json({ type: 4, data: { content: "Unsupported interaction.", flags: 64 } });
}

// ---------------------------------------------------------------------------------- Telegram
/** Webhook secret derived from the bot token, so no extra secret has to be configured. */
export async function telegramWebhookSecret(token: string): Promise<string> {
  return (await sha256Hex(`matchready-telegram-webhook:${token}`)).slice(0, 48);
}

export async function telegramWebhook(c: Ctx): Promise<Response> {
  const token = c.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new HttpError(404, "not-found", "Not found");
  const secret = c.request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (secret !== (await telegramWebhookSecret(token))) return new Response("forbidden", { status: 401 });
  let update: Record<string, unknown>;
  try {
    update = JSON.parse(await readTextLimited(c.request, 64 * 1024));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, "bad-json");
  }
  const msg = (update.message ?? update.edited_message ?? update.channel_post) as
    | { text?: unknown; chat?: { id?: unknown } }
    | undefined;
  const text = typeof msg?.text === "string" ? msg.text.trim() : "";
  const chatId = msg?.chat?.id;
  if (!text || (typeof chatId !== "number" && typeof chatId !== "string")) return json({ ok: true });
  const m = /^\/(status|incidents|start|help)(?:@\w+)?(?:\s+(\S+))?/i.exec(text);
  if (!m) return json({ ok: true });
  const cmd = m[1].toLowerCase();
  let reply: string;
  if (cmd === "status") reply = await statusText(c.env, m[2]?.toLowerCase() ?? null, c.now);
  else if (cmd === "incidents") reply = await incidentsText(c.env);
  else reply = "MatchReady bot. Commands: /status [me|asia|eu|krjp|na|sa|af], /incidents";
  // Reply inside the webhook response: no outbound call needed.
  return json({ method: "sendMessage", chat_id: chatId, text: reply.slice(0, 4000), disable_web_page_preview: true });
}

// ---------------------------------------------------------------------------------- posting
export function telegramPostEnabled(env: Env): boolean {
  return Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHANNEL_ID);
}
export function discordPostEnabled(env: Env): boolean {
  return Boolean(env.DISCORD_BOT_TOKEN && env.DISCORD_CHANNEL_ID);
}

async function postTelegram(env: Env, text: string): Promise<boolean> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHANNEL_ID, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function postDiscord(env: Env, text: string): Promise<boolean> {
  try {
    const res = await fetch(`https://discord.com/api/v10/channels/${env.DISCORD_CHANNEL_ID}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` },
      body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(8000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Post new / upgraded / resolved incidents to the configured channels. */
export async function notifyIncidents(env: Env, now = Date.now()): Promise<{ posted: number; skipped: boolean }> {
  const tg = telegramPostEnabled(env);
  const dc = discordPostEnabled(env);
  if (!tg && !dc) return { posted: 0, skipped: true };
  const { results } = await env.DB.prepare(
    `SELECT * FROM incidents WHERE (notified_status IS NULL OR notified_status != status) AND updated_at >= ?
     ORDER BY updated_at LIMIT 10`,
  )
    .bind(now - 2 * HOUR)
    .all<IncidentRow>();
  let posted = 0;
  for (const row of results) {
    const mark = () =>
      env.DB.prepare("UPDATE incidents SET notified_status = ? WHERE id = ?").bind(row.status, row.id).run();
    if (row.status === "resolved" && row.notified_status === null) {
      await mark(); // never announced, nothing to resolve publicly
      continue;
    }
    const [inc] = await hydrate(env, [row]);
    const text = incidentPost(inc, row.notified_status);
    let ok = true;
    if (tg) ok = (await postTelegram(env, text)) && ok;
    if (dc) ok = (await postDiscord(env, text)) && ok;
    if (ok) {
      await mark();
      posted++;
    }
  }
  return { posted, skipped: false };
}
