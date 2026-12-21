// MatchReady API — Cloudflare Worker entry point. Contract: shared/contracts/api.md
import type { Env } from "./env";
import { discordInteractions, telegramWebhook } from "./bots/bots";
import { scheduled } from "./cron";
import { HttpError, errorResponse, finalize, json, preflight } from "./lib/http";
import { match, route, type Route } from "./router";
import { rankings, regionsStatus, stats } from "./routes/community";
import { forget, ipinfo, postError, postFeedback, speedDown, speedUp } from "./routes/misc";
import { config, health, incidents, ping, whoami } from "./routes/public";
import { postResults } from "./routes/results";
import { listServers, reportServer } from "./routes/servers";
import {
  addEventSquad,
  createCert,
  createEvent,
  createSquad,
  eventBoard,
  getCert,
  getSquad,
  squadSocket,
} from "./routes/squad";

export { SquadRoom } from "./squad/room";

const routes: Route[] = [
  route("GET", "/v1/health", health),
  route("GET", "/v1/whoami", whoami),
  route("GET", "/v1/config", config),
  route("GET", "/v1/incidents", incidents),
  route("GET", "/v1/regions/status", regionsStatus),
  route("GET", "/v1/servers", listServers),
  route("POST", "/v1/servers/report", reportServer),
  route("POST", "/v1/results", postResults),
  route("GET", "/v1/stats", stats),
  route("GET", "/v1/rankings", rankings),
  route("POST", "/v1/ipinfo", ipinfo),
  route("GET", "/v1/speed/down", speedDown),
  route("POST", "/v1/speed/up", speedUp),
  route("GET", "/v1/ping", ping),
  route("POST", "/v1/errors", postError),
  route("POST", "/v1/feedback", postFeedback),
  route("POST", "/v1/forget", forget),
  route("POST", "/v1/squad", createSquad),
  route("GET", "/v1/squad/:code", getSquad),
  route("GET", "/v1/squad/:code/ws", squadSocket),
  route("POST", "/v1/cert", createCert),
  route("GET", "/v1/cert/:id", getCert),
  route("POST", "/v1/events", createEvent),
  route("POST", "/v1/events/:joinCode/squads", addEventSquad),
  route("GET", "/v1/events/:eventId", eventBoard),
  route("POST", "/discord/interactions", discordInteractions),
  route("POST", "/telegram/webhook", telegramWebhook),
];

export async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
  const method = request.method.toUpperCase();
  if (method === "OPTIONS") return finalize(preflight(request, path), request, path);

  let res: Response;
  try {
    const m = match(routes, method, path);
    if (!m) res = json({ error: "not-found", message: "No such endpoint" }, { status: 404 });
    else if ("allowed" in m) {
      res = json(
        { error: "method-not-allowed" },
        { status: 405, headers: { Allow: [...new Set([...m.allowed, "OPTIONS"])].join(", ") } },
      );
    } else {
      res = await m.route.handler({ request, env, exec: ctx, url, params: m.params, now: Date.now() });
    }
  } catch (e) {
    if (e instanceof HttpError) res = errorResponse(e);
    else {
      // Never log request details here: only the path and the error message.
      console.error(`unhandled error on ${path}:`, e instanceof Error ? e.message : String(e));
      res = json({ error: "internal", message: "Something went wrong" }, { status: 500 });
    }
  }
  if (method === "HEAD" && res.status !== 101) res = new Response(null, res);
  return finalize(res, request, path);
}

export default {
  fetch: handle,
  scheduled,
} satisfies ExportedHandler<Env>;
