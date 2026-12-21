# Backend API contract (Cloudflare Worker `matchready-api`)

Base URL: `https://matchready-api.<account>.workers.dev` (final value injected at build time as
`MR_API_BASE`; the app and website must read it from config, never hard-code a guess).
All JSON. Types from `shared/contracts/types.ts`. CORS: allow `*` for GET of public endpoints
and the squad/phone endpoints; app requests send header `X-MR-Client: app/<version>`.

Privacy rules enforced server-side: never store a client's IP. For rate limiting store
`sha256(ip + daily_salt)` only, rotated daily. `installId` is a random UUID from the app.

## Public / app
| method | path | body / query | response |
|---|---|---|---|
| GET | `/v1/health` | – | `{ ok: true, version }` |
| GET | `/v1/whoami` | – | `{ asn, asName, ispId, brand, mobile, city, country, ip }` — from `request.cf`; `ip` is echoed only to the caller, never stored |
| GET | `/v1/config` | – | `{ version, regions: RegionConfig[], isps: IspConfig[], streaming, cities, minAppVersion, latestAppVersion, incident: Incident \| null }` |
| GET | `/v1/incidents` | – | `{ active: Incident[], recent: Incident[] }` (also used by website) |
| GET | `/v1/regions/status` | – | `{ regions: { regionId, status: 'ok'\|'degraded'\|'unknown', medianMs \| null, sample }[] }` (website; no IPs) |
| GET | `/v1/servers` | `?region=me` (app only, rate limited) | `{ servers: GameServer[] }` |
| POST | `/v1/servers/report` | `ServerReport` | `{ accepted: boolean, verified: boolean, reason? }` |
| POST | `/v1/results` | `ResultSummary` | `{ accepted: boolean }` |
| GET | `/v1/stats` | `?asn=&city=&region=` | `CommunityStats` |
| GET | `/v1/rankings` | `?city=&region=` | `{ city, region, isps: { ispId, brand, medianMs, jitterMs, samples }[], updatedAt }` |
| POST | `/v1/ipinfo` | `{ ips: string[] }` (max 40) | `{ [ip]: { asn, asName, city, country, owner } }` (RIPEstat + IPmap, cached 7 days) |
| GET | `/v1/speed/down` | `?bytes=` (max 50 MB, default 25 MB) | streamed random bytes, `Cache-Control: no-store` (load test / speed test) |
| POST | `/v1/speed/up` | raw body (max 50 MB), discarded | `{ bytes, ms }` |
| GET | `/v1/ping` | – | `204` tiny response (HTTP RTT probe for the phone/web light test) |
| POST | `/v1/errors` | `{ installId, appVersion, os, code, message, context }` | `{ ok }` (opt-in only) |
| POST | `/v1/feedback` | `{ installId?, appVersion, os, message, email?, diagnostics? }` | `{ ok, id }` |

```ts
interface ServerReport {
  installId: string; appVersion: string;
  ip: string; regionId: RegionId; kind: 'match'|'region-test'; mode: 'tdm'|'classic'|'arena'|'unknown';
  ispAsn: number | null; city: string | null;
  setup: ConnectionSetup;
  gameMs: number | null; measuredMs: number | null; rttFromCaptureMs: number | null;
  at: string;
}
interface ResultSummary {
  installId: string; appVersion: string; kind: CheckKind;
  ispAsn: number | null; ispId: string | null; city: string | null; hour: number; weekday: number;
  regions: { regionId: RegionId; medianMs: number | null; jitterMs: number | null; lossPct: number | null; source: 'estimate'|'server'|'game' }[];
  bufferbloatGrade: string | null; score: number; wired: boolean;
  at: string;
}
interface CommunityStats {
  asn: number | null; city: string | null;
  regions: { regionId: RegionId; medianMs: number | null; p25Ms: number | null; p75Ms: number | null; samples: number;
             last30MinMedianMs: number | null; byHour: (number|null)[] /* 24 */ }[];
  percentileOf?: { regionId: RegionId; ms: number; betterThanPct: number }[];
  bestTimeTonight: { regionId: RegionId; hour: number; medianMs: number } | null;
  updatedAt: string;
}
```

Server validation for `/v1/servers/report`: reject private/reserved/bogon IPs; require the IP's ASN
to be a known hosting/cloud ASN (Tencent 132203/45090/132591, AWS 16509/14618, Alibaba 45102,
Google 15169/396982, Akamai/Linode 63949, Oracle 31898, Huawei Cloud 136907, Omantel 28885 and
an editable allow-list); one report per installId+ip per hour; verified after 3 distinct
installIds. `status`: active (seen ≤ 14 days), new (< 3 reporters), stale (> 14 days).
Region assignment of a server = majority vote of reports.

## Squad Check (Durable Object `SquadRoom`, WebSocket)
| method | path | body | response |
|---|---|---|---|
| POST | `/v1/squad` | `{ nickname, regionIds }` | `{ code: 'K7P29X', joinUrl, leaderToken, expiresAt }` |
| GET | `/v1/squad/:code` | – | `SquadState` |
| GET (WS) | `/v1/squad/:code/ws?nick=&client=app\|web&token=` | – | WebSocket messages below |

WS messages (JSON, `type` field):
client→server: `hello {nickname, client}`, `result {score, verdict, regions:[{regionId, ms, jitterMs, lossPct}], issues:[{title, fix}], light:boolean}`,
`live {rttMs}`, `start` (leader), `kick {memberId}` (leader), `bye`.
server→client: `state SquadState`, `start {at}`, `kicked`, `closed`.
`SquadState = { code, expiresAt, leaderId, you /* the receiving member's id */, regionIds: RegionId[], phase: 'lobby'|'testing'|'results'|'live', members: { id, nickname, client: 'app'|'web', light, connected, result?, live? }[], bestRegion: { regionId, worstMs } | null }`.
Rooms close after 3 h; max 6 members; nicknames 1–20 chars, sanitized.

## Certificates & organizer
| POST | `/v1/cert` | `{ installId, checkSummary }` | `{ id, url, expiresAt }` (valid 7 days) |
| GET | `/v1/cert/:id` | – | `{ valid, issuedAt, summary }` (stored only in D1, so cannot be forged) |
| POST | `/v1/events` | `{ name }` | `{ eventId, adminCode, joinCode }` |
| POST | `/v1/events/:joinCode/squads` | `{ squadCode, teamName }` | `{ ok }` |
| GET | `/v1/events/:eventId?admin=` | – | `{ name, squads: { teamName, squadCode, members, bestRegion, readiness }[] }` |

## Bots (optional; enabled only when secrets exist)
`POST /discord/interactions` — verifies Ed25519 signature with `DISCORD_PUBLIC_KEY`; commands
`/status [region]`, `/incidents`. `POST /telegram/webhook` — `TELEGRAM_BOT_TOKEN`; posts new
incidents to `TELEGRAM_CHANNEL_ID`. Missing secrets → endpoints return 404 and cron skips posting.

## Scheduled jobs (Cron Triggers)
- `*/10 * * * *` — crowd anomaly detection: per (ispId, regionId) compare last-30-min median of
  results vs same-hour 7-day baseline; ≥ 8 distinct installs and +35 ms, or +40% with at least +20 ms, → create/extend
  `isp` incident ("PTCL users: +50 ms to Middle East since 8:40 PM"). If all ISPs rise together
  for one region → `game` incident. Auto-resolve after 30 min back within baseline.
- `*/15 * * * *` — news: fetch RSS of Dawn, ProPakistani, TechJuice, Express Tribune, Business
  Recorder; keyword match (submarine cable, SMW-4, SMW-5, AAE-1, IMEWE, PEACE, 2Africa, TW1,
  Africa-1, internet slowdown, PTA, outage); 2 sources (or 1 + crowd signal) → `active`,
  1 source → `possible`. Store headline + link only. Also IODA (Pakistan country + major ASNs).
- `0 3 * * *` — cleanup: delete raw results > 30 days (keep hourly aggregates), rotate salt,
  mark stale servers, purge expired squads/certs.
Admin override: `scripts/incident.sh` runs `wrangler d1 execute` (no admin key in the Worker).
