# MatchReady backend (`matchready-api`)

Cloudflare Worker + D1 + one Durable Object (`SquadRoom`). The API contract is
[`shared/contracts/api.md`](../shared/contracts/api.md); the bundled configs come from
`shared/config/*.json` (imported at build time and served by `GET /v1/config`).

```
backend/
├── wrangler.toml              Worker config: D1 binding DB, Durable Object SQUAD, crons, vars
├── migrations/0001_init.sql   D1 schema (15 tables + indexes)
├── src/
│   ├── index.ts               router + fetch/scheduled entry points, exports SquadRoom
│   ├── cron.ts                */10 crowd, */15 news + IODA, 03:00 UTC cleanup
│   ├── routes/                public, servers, results, community (stats/rankings/status), misc, squad (+certs, events)
│   ├── crowd/                 raw/hourly data access + anomaly detection
│   ├── news/                  RSS/Atom parser, keyword matcher, news + IODA runner
│   ├── incidents/store.ts     incident persistence
│   ├── squad/room.ts          Squad Check Durable Object (WebSocket hibernation API)
│   ├── bots/bots.ts           Discord interactions, Telegram webhook, incident posting
│   └── lib/                   http/CORS/security headers, validation, IP parsing, crypto, rate limit, stats, ipinfo
├── scripts/
│   ├── incident.sh            owner tool: add / source / resolve / list incidents (wrangler d1 execute)
│   ├── register-discord-commands.mjs
│   └── register-telegram-webhook.mjs
└── test/                      vitest + @cloudflare/vitest-pool-workers (runs inside workerd)
```

## Requirements

Node 20 + npm. The toolchain is pinned to the newest versions that still run on Node 20
(`wrangler@4.86.0`, `@cloudflare/vitest-pool-workers@0.15.1`, `vitest@4.1.12`); newer wrangler
releases need Node 22.19+. `npm audit` reports advisories in these dev tools (esbuild dev server
on Windows, sharp/undici inside Miniflare) — they affect local tooling only, not the deployed
Worker. When you move to Node 22, update to the latest `wrangler` and `@cloudflare/vitest-plugin`.

## Local development

```bash
cd backend
npm install
npx wrangler d1 migrations apply matchready --local
npx wrangler dev --local                 # http://localhost:8787
npm test                                 # 99 tests, all inside the Workers runtime
npm run typecheck
```

Trigger crons locally while `wrangler dev` runs:

```bash
curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=*/10+*+*+*+*"   # aggregation + anomalies
curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=*/15+*+*+*+*"   # news + IODA
curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=0+3+*+*+*"      # cleanup
```

## Deploy (owner)

1. Log in once: `npx wrangler login`
2. Create the database: `npx wrangler d1 create matchready`
   Copy the printed `database_id` into `wrangler.toml` (replace `LOCAL_DEV_ONLY`).
3. Create the tables: `npx wrangler d1 migrations apply matchready --remote`
4. Deploy: `npx wrangler deploy`
   Wrangler prints the URL, e.g. `https://matchready-api.<account>.workers.dev`. That value is
   `MR_API_BASE` for the app and the website.
5. Optional: set `SITE_URL` in `wrangler.toml` `[vars]` to the website origin (for example
   `https://<user>.github.io/matchready`) and deploy again. Squad join links then become
   `${SITE_URL}/squad/?code=K7P29X` and certificate links `${SITE_URL}/cert/?id=<id>`. Without it
   they point at the API (`/v1/squad/:code`, `/v1/cert/:id`).
6. Check: `curl https://matchready-api.<account>.workers.dev/v1/health` and watch logs with
   `npx wrangler tail` (logs contain counts and error messages only, never IPs).

Change `MIN_APP_VERSION` / `LATEST_APP_VERSION` in `wrangler.toml` and redeploy when you ship
an app release. Extra hosting ASNs for the server list can be added in `HOSTING_ASNS_EXTRA`
(comma separated) or in `shared/config/isps.json` → `hostingAsns`.

## Bots (optional)

Without these secrets `/discord/interactions` and `/telegram/webhook` return 404 and the crons
skip posting. You run these commands yourself; the values never go into the repo.

```bash
npx wrangler secret put DISCORD_PUBLIC_KEY    # Discord developer portal → General Information
npx wrangler secret put DISCORD_APP_ID
npx wrangler secret put DISCORD_BOT_TOKEN
npx wrangler secret put DISCORD_CHANNEL_ID    # optional: channel that receives incident posts
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHANNEL_ID   # e.g. @your_channel or -100…; the bot must be an admin
```

- Discord: run `DISCORD_APP_ID=… DISCORD_BOT_TOKEN=… node scripts/register-discord-commands.mjs`
  (add `--guild <server id>` for instant registration on one server), then set
  *Interactions Endpoint URL* to `https://<worker>/discord/interactions`. Commands: `/status [region]`,
  `/incidents`. Requests are verified with Ed25519 (`X-Signature-Ed25519`) via Web Crypto.
- Telegram: run `TELEGRAM_BOT_TOKEN=… node scripts/register-telegram-webhook.mjs https://<worker>`.
  The webhook secret header is derived from the bot token, so nothing else to store. Commands:
  `/status [region]`, `/incidents`. New / confirmed / resolved incidents are posted to the channel.

## Incident script

Talks to D1 with `npx wrangler d1 execute matchready --remote` (there is no admin key in the
Worker). Add `LOCAL=1` in front to use the local dev database.

```bash
scripts/incident.sh list
scripts/incident.sh add cable active "SMW-4 cable fault: slow international internet" \
  "PTCL says repairs take about 3 days." ptcl,transworld me,eu 40
scripts/incident.sh source <id> "Headline of the article" "https://…" "Dawn"
scripts/incident.sh resolve <id>
```

`add <kind> <status> "<title>" "<detail>" [isps] [regions] [addedMs]` — kind: `cable|isp|game|national|other`,
status: `active|possible`, isps: ids from `isps.json` (empty = all), regions: `me,asia,eu,krjp,na,sa,af`
(empty = all). Manual incidents are never auto-resolved; resolve them with the script.

## API notes (details the contract leaves open)

- Errors: `{ error: "<code>", message, field? }` with 400 (validation, unknown fields rejected),
  403, 404, 405, 413 (body too large), 415, 426 (WebSocket required), 429 (`retryAfterSec`).
- App requests may send `X-MR-Client: app/<version>`; `GET /v1/servers` requires it.
- CORS: `*` for every GET, and for `/v1/squad*`, `/v1/events*`, `/v1/speed/*`, `/v1/ping`. Other POSTs
  allow the Tauri origins (`tauri://localhost`, `http(s)://tauri.localhost`) and `http://localhost:*`.
- `GET /v1/stats` extras for `percentileOf`: `&ms=<n>` (with `&region=`) or `&mine=me:45,eu:120`.
  Medians are only published with ≥ 3 samples. Window: 14 days (`byHour` = local hour of the client).
  `bestTimeTonight` = lowest hourly median between 18:00 and 01:59 Pakistan time, from now on.
- `GET /v1/rankings`: 7-day window, ISPs with ≥ 5 samples, `region` defaults to `me`.
- `POST /v1/servers/report` rejections (`accepted:false`): `private-ip`, `not-hosting-asn`,
  `asn-unknown` (lookup failed), `duplicate` (same install + IP within the hour), `bad-time`, `rate-limited`.
  `confidence`: high ≥ 5 reporters, medium ≥ 3, low otherwise.
- `POST /v1/ipinfo`: max 40 IPs; at most 20 uncached IPs are looked up per call (2 subrequests each,
  under the free plan's 50) — the rest come back with null fields; call again to fill them.
  Private / reserved IPs are answered with nulls without any lookup. The caller's own IP is never cached.
- `GET /v1/speed/down`: random bytes from a per-isolate 1 MiB crypto-random pool, streamed in 64 KiB
  chunks with `Content-Length` (fresh randomness for 50 MB would exceed free-plan CPU limits).
- Squad WebSocket: every server message is flattened JSON. `{ type: "state", code, expiresAt, leaderId,
  you, regionIds, phase, members, bestRegion }` (`you` = the receiving member's id; over plain HTTP
  `GET /v1/squad/:code` returns the same shape with `you: null`), `{ type: "start", at }` (start time,
  3 s ahead), `{ type: "kicked" }`, `{ type: "closed" }`, `{ type: "error", code, message }`.
  Close codes: 4001 kicked (also when a kicked nickname tries to rejoin), 4409 room full.
  Phases: `lobby` → `testing` (leader `start`, clears results) → `results` (every connected member
  sent a result) → `live` (first `live` message). Rejoining with the same nickname after a disconnect
  reuses the member slot; the leader is identified only by `token`.
- `GET /v1/events/:eventId?admin=` squads: `{ teamName, squadCode, members: [{ id, nickname, client,
  light, connected, score, verdict }], bestRegion, readiness }` where readiness is
  `ready | playable | not-recommended | waiting | closed`. Max 32 squads per event; events last 30 days.
- `GET /v1/cert/:id` returns `{ valid, issuedAt, expiresAt, summary }` (404 with `valid:false` when unknown).
  The summary is what the app sent (known fields only); the guarantee is that only this Worker can
  create a certificate id.
- Not in api.md: `POST /v1/forget { installId }` deletes everything stored for that install
  (for the app's "Delete my data").

## Privacy

- No client IP is stored or logged. Rate limiting uses `sha256(ip + daily salt)`; salts live in D1,
  rotate every UTC day and are deleted after a day, so old keys cannot be linked back.
  A test exercises every write path with a known IP and scans all tables for it.
- Install ids are stored only as `sha256("install:" + id)`.
- Error reports, feedback and certificate text are redacted (IP addresses, MAC addresses, e-mails
  in free text; fields such as `publicIp`, `wanIp`, `ssid`, `bssid` are dropped).
- Workers invocation logs are switched off in `wrangler.toml`.
- Retention: raw results 30 days (hourly aggregates ~13 months), server reports 90 days, errors 30 days,
  feedback 1 year, news items 90 days, IP lookups 7 days (deleted after 30), certificates 7 days + 30 days grace,
  squad rooms 3 hours (Durable Object alarm deletes all storage), events 30 days.

## Scheduled jobs

- `*/10 * * * *` — fold raw results of the current and previous hour into `results_hourly`; anomaly
  detection per (ISP, region): last-30-minute median vs the same hour on the previous 7 days, ≥ 8 distinct
  installs and +35 ms or +40% → `isp` incident ("PTCL users: +50 ms to Middle East since 8:40 PM");
  every ISP with data rising together for a region → one `game` incident. Resolves after 30 minutes
  back within the baseline (or 2 hours without any data).
- `*/15 * * * *` — news feeds (verified 2026-12-21):
  Dawn `https://www.dawn.com/feeds/home`, `/feeds/business`, `/feeds/tech`;
  ProPakistani `https://propakistani.pk/feed/`; TechJuice `https://www.techjuice.pk/feed/`;
  Express Tribune `https://tribune.com.pk/feed/home`, `/feed/technology`;
  Business Recorder `https://www.brecorder.com/feeds/latest-news`, `/feeds/technology`.
  Items must mention a cable / internet keyword **and** a disruption word (fault, cut, slow, outage,
  damaged, repair …) so routine news does not raise incidents. One rolling news incident:
  2 distinct publishers (or 1 + an active crowd incident) → `active`, 1 → `possible`; resolves 72 h after
  the last new item unless a crowd incident is still active. Only headline + link + publisher are stored.
  IODA (`https://api.ioda.inetintel.cc.gatech.edu/v2/outages/alerts`) for country PK and 8 Pakistani ASNs:
  a country alert counts as one more source ("IODA") for the news incident; a strong ASN alert
  (2 datasources, or a ≥ 20% drop) opens a `possible` ISP incident.
- `0 3 * * *` — cleanup and salt rotation (see retention above), stale servers (not seen 14 days).
