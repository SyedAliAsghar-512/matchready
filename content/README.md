# content/

All help text for MatchReady: fix cards, phone and router guides, Learn, myths, gear, the
guided restart, ISP report wording and the website FAQ. Plain JSON, English only, no code.

Voice rules (from `shared/design/DESIGN.md`): plain, short, specific. Sentence case. No emoji,
no exclamation marks, no hype. Never claim something lowers in-game ping unless it does. Never
suggest anything that touches the game (no GFX tools, no game-file tweaks, no RAM-cleaner
"boosters").

Every file has a top-level `version` number (bump it when the shape changes). Some files also
have `checked` (month the menu paths were last verified) or `note`. The UI can ignore these.

Menu paths use `>` between steps, for example `Settings > Connections > Wi-Fi`. dBm values use
the real minus sign (`−25`).

## Files

### fixes.json

One fix card per fix ID in `shared/contracts/issues.md`, plus the extra Fix Center IDs
(`restart-router`, `phone-brand-setup`, `router-guide`, `gear`, `booster-test`, `more-mbps`).

```ts
{ fixes: Array<{
  id: string;                 // exact fixId from issues.md
  title: string;
  summary: string;            // 1–2 sentences: what is wrong and why it matters
  steps: Array<{ text: string; note?: string }>;
  level: 'easy' | 'medium' | 'advanced';
  time: string;               // "2 min"
  proven: boolean;            // true = backed by vendor docs or measurable evidence for this problem;
                              // false = situational, informational, or depends on the ISP
  appliesTo: Zone[];          // 'phone' | 'wifi' | 'pc' | 'router' | 'isp' | 'international' | 'server'
  related?: string[];         // other fix ids
  sources?: Array<{ title: string; url: string }>;
}> }
```

### phone-brands.json

Setup guides per phone brand (Phone & Wi-Fi > Phone setup, and the `phone-brand-setup` fix).
Brands: `samsung`, `xiaomi`, `infinix`, `tecno`, `vivo`, `oppo`, `realme`, `iphone`,
`other-android`.

```ts
{ brands: Array<{
  id: string; name: string; os: 'android' | 'ios';
  sections: Array<{ title: string; why: string; path: string; steps: string[] }>;
  note?: string;
}> }
```

### routers.json

Model-specific router and ONT guides. The app picks an entry by matching UPnP
`RouterInfo.manufacturer` / `model` against `match` (case-insensitive substring). `generic` has an
empty `match` and is the fallback. `RouterInfo.guideId` holds the chosen `id`.

```ts
{ routers: Array<{
  id: string;
  match: { manufacturer?: string; model?: string[] };
  name: string;
  isps: string[];             // isps.json ids known or reported to supply this unit; [] = bought by the user.
                              // For sorting only, not verified for every ISP.
  adminUrl: string;           // usual default; the app should prefer the real gateway it detects
  loginHint: string;          // never contains passwords
  tasks: Array<{
    id: 'change-channel' | 'enable-5ghz' | 'channel-width' | 'qos' | 'bridge-mode'
      | 'wifi-password' | 'fibre-signal' | 'restart';
    title: string; steps: string[];
  }>;
  sources?: Array<{ title: string; url: string }>;
}> }
```

Show `adminUrl` and `loginHint` above the task list; task steps start from the logged-in page.
`fibre-signal` exists only for fibre ONTs (Huawei, ZTE, generic).

### learn.json

Learn center topics.

```ts
{ topics: Array<{
  id: string; title: string; short: string; body: string[];   // body = paragraphs
  visual: 'ping' | 'jitter' | 'loss' | 'bufferbloat' | 'nat' | 'cgnat' | 'route';
}> }
```

### myths.json

```ts
{ myths: Array<{
  id: string; claim: string; verdict: 'myth' | 'partly' | 'true';
  explanation: string; source?: { title: string; url: string };
}> }
```

### gear.json

Gear guide. No affiliate links. Prices are approximate and labelled so.

```ts
{ note: string; items: Array<{
  id: string; name: string; why: string; whatToBuy: string;
  priceHintPkr?: string; priority: 1 | 2 | 3;   // 1 = buy first
}> }
```

### restart-guide.json

Guided modem/ONT restart (Fix Center and the `restart-router` fix).

```ts
{
  steps: Array<{ id: string; title: string; body: string; seconds?: number;
    illustration: 'ont-lights' | 'power-off' | 'ont-on' | 'router-on' | 'retest' }>;
  warnings: string[];
  ledGuide: Array<{ led: string; normal: string; problem: string; action: string }>;
}
```

`seconds` drives the countdown ring. LEDs covered: POWER, PON, LOS, LAN, WLAN, INTERNET.

### isp-report.json

Wording for the ISP report: one clear request, PTA escalation and the disclaimer.

```ts
{
  intro: string;
  requests: Array<{ id: string; when: string; text: string }>;
  ptaSteps: string[];
  disclaimer: string;
}
```

Request ids: `routing`, `line-check`, `congestion`, `public-ip`, `speed`, `fibre-signal`,
`dsl-line`. Placeholders the app must fill before showing `text`:

| Placeholder | Used in | Example |
|---|---|---|
| `{serverIp}` | routing | `203.0.113.10` (respect "hide IPs in reports") |
| `{dataCenter}` | routing | `Riyadh (Tencent Cloud)` |
| `{hop}` | routing, line-check, congestion | `4` |
| `{measured}` | speed | `18 Mbps` |
| `{package}` | speed | `50 Mbps` |
| `{rxDbm}` | fibre-signal | `−27.4` |
| `{snr}` | dsl-line | `4.5` |
| `{crc}` | dsl-line | `1,240` |

Suggested mapping from issues: `route-detour`, `ping-high-region` → `routing`; `loss-high`,
`loss-bursts`, `jitter-high`, `route-problem-hop`, `bufferbloat-isp` → `line-check`, or
`congestion` when only peak-time runs are bad; `cgnat` (only when the user reports voice/party
failures) → `public-ip`; `speed-below-package` → `speed`; `fibre-signal-weak` → `fibre-signal`;
`dsl-line-bad` → `dsl-line`.

PTA portal details (complaint.pta.gov.pk/CMS, PTA CMS app, helpline 0800-55055) were checked
against ARY News, 8 Nov 2026. `shared/config/isps.json` still has `complaintUrlVerified: false`;
whoever owns that file can flip it.

### faq.json

Website FAQ (23 items).

```ts
{ items: Array<{ q: string; a: string }> }
```

## Checks

```sh
for f in content/*.json; do node -e "JSON.parse(require('fs').readFileSync('$f'))" || echo "BAD $f"; done
```

Every `fixId` in `shared/contracts/issues.md` must exist in `fixes.json`. No emoji and no exclamation marks in
any text.

## Verification status of menu paths

Menu paths were researched in December 2026. Where a vendor or ISP document confirmed a path it
is listed in that entry's `sources`. Where names vary by firmware or OS version, the text says so.
Best-effort (not confirmed by a vendor source): all Infinix and Tecno paths; vivo's mobile-data
switch; OPPO/realme scanning and Games app paths; Huawei HG8245H/HG8546M channel pages and QoS
absence; EG8145V5 reboot item name; ZTE F660 channel fields, bridge and reboot paths; ZTE
new-UI PON page; TP-Link AX23/C64 QoS path; Tenda F3 (from the sibling F6/N301 guide).
