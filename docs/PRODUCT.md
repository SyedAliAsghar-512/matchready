# MatchReady — product spec (v1.0)

MatchReady is a free Mac + Windows app that checks a player's home internet before a
PUBG MOBILE match, finds where any problem is (phone Wi-Fi, PC, router, ISP, international
link, game region) and turns that into a fix or an ISP report. Made by Syed Ali Asghar (Fast Ali).
English only. Not affiliated with KRAFTON, Level Infinite or Tencent. "PUBG" never appears
in the product name, icon or domain; descriptive text "for PUBG MOBILE players" is fine.

Primary market: Pakistan (PTCL, StormFiber, Nayatel, Transworld, Wateen, Jazz/Zong 4G, etc.).

## Hard rules (never break)
1. Measure only. Never change router / OS / network settings on its own. Any change is a
   guided step, or a one-click action the user approves, with automatic undo.
2. Never touch the game: no reading/modifying game memory or files, no injecting, no
   tunnelling/redirecting game traffic, never send packets to game ports. Capture reads
   IP headers + timing only, never payload, and never stores full captures.
3. No admin rights for normal use. Only "Advanced" features (packet capture, one-click
   Windows sharing) ask, after explaining why.
4. Every test is cancellable, time-limited and safe on data caps (ask first on 4G/metered).
5. A refused permission disables only that one feature. Backend down => last cached config.
6. Privacy: everything is processed on device. Uploads are anonymous and opt-in (asked once at
   setup, toggle in Settings). Never upload the user's own IP, name, MAC, SSID or BSSID.
   City is chosen by the user from a list (no GPS).
7. Honest labels: estimates are called "estimated". Unverified data says so.

## Platforms / distribution
- macOS 11+ (Intel + Apple Silicon, universal build), Windows 10 + 11 (x64).
- Downloads on GitHub Releases only; website on GitHub Pages; backend on a Cloudflare Worker.
- Unsigned builds (install guide on website). Auto-update via Tauri updater (signed updates).

## Navigation (sidebar)
Home · Live Monitor · Servers · Phone & Wi-Fi · Network · Squad · Streaming · Fix Center ·
Reports · History · (bottom) Learn · Settings (gear) · About (inside Settings)

## First-run flow
1. Welcome.
2. "Plug in Ethernet" — animated cable illustration; auto-continues when a wired link appears.
   "Skip — I'm on Wi-Fi" allowed with a warning.
3. ISP detection: "Looks like you're on PTCL. Correct?" (from backend whoami ASN; editable).
4. City (list of Pakistani cities + "Other country").
5. Your game: region you play (ME/Asia/Europe/KRJP/NA/SA/Africa); device (Android/iPhone/iPad/
   PC emulator); phone connection (Wi-Fi / Ethernet adapter).
6. Sharing consent: "Share anonymous results to improve the server list and ISP rankings."
7. Permissions explained (location only for Wi-Fi scan; optional).
8. First Full Check.

## Pre-Match Check (Home)
Quick (~20 s), Full (~2 min), Deep (~10 min). Stages:
link → router → stability (300 probes @ 30 ms) → servers (regions + known real servers) →
load (bufferbloat, idle/down/up) → route (trace to chosen region) → network (NAT, CGNAT,
ISP, DNS, IPv6, MTU, VPN, busy network) → phone (optional QR) → wifi (optional scan).
Results: Match Readiness score 0–100 (built from the worst part, not an average), verdict
(Ready to play / Playable / Not recommended right now), connection map
(Phone → Wi-Fi → PC → Router → ISP → International → Game server) with the broken segment
highlighted, top 1–3 issues with Fix buttons, "Make ISP report", "Show technical details".

## Thresholds
Ping to chosen region: good <60, playable 60–100, bad >100 (red >200).
Jitter: good <5, playable 5–15, bad >15 (PTA limit 15 ms).
Loss: good 0, playable <1%, bad ≥1% (PTA limit 1%).
Bufferbloat added latency: A+ <5, A <30, B <60, C <200, D <400, F ≥400.
Periodic spikes (repeat every N s): always flagged (phone Wi-Fi scanning signature).
Judge ping against the physics minimum (distance/100 km per ms RTT) too.

## Features
### Core checks
Cable/link (speed, errors), router ping, first ISP hop, internet stability, load test,
hop view with plain labels (Your router / Your ISP's local network / ISP backbone /
International link / Game data center), ASN owners, "loss at one hop only is harmless" rule,
detour detection (e.g. route to Riyadh via Marseille), DNS timing (+ myth note), IPv6 status,
MTU, NAT type (info only), CGNAT/double NAT (info only), ISP detection.

### Game servers
- Region estimates: TCP-connect timing to two cloud providers per region (remote-updatable list).
- Find my server (Advanced, admin): phone routes through PC (wired preferred: phone USB-C
  Ethernet → PC second Ethernet port with Internet Sharing/ICS; fallback PC hotspot; iPhone+Mac
  USB via rvictl). Capture during a TDM match: the game server is the remote IP with a steady
  bidirectional UDP stream (15–60 pps) for the whole match. Lookup owner/city.
- Server-list capture ("Read server list"): user opens the in-game server list twice; the burst
  of new small request/reply UDP flows = one region test server per region. RTT = time between
  outgoing packet and reply (the game's own measurement). Region assignment uses 5 clues:
  match with game numbers (OCR/typed), owner+city lookup, physics check, community
  confirmation, present in both rounds. Confidence High/Medium/Low.
- Game ping reading: screenshot of in-game server list → OCR (Mac Vision / Windows.Media.Ocr)
  via file drop, phone upload (QR page) or "Read from screen" (emulator). Manual entry fallback.
- Calibration: store per-region offset (game ms − our estimate).
- Community server list: servers from all users; Verified after 3+ distinct reporters;
  live ping from your PC; "Players on your ISP" median; filters region/mode/ISP/city;
  detail page (history chart, ISP comparison, route, make report). Stale → "Not seen recently".
  List is served only to the app (rate limited), never on a public web page.
- Servers page columns: Region | Server | Data center | Game says | Live from your PC |
  Players on your ISP | Status.
- Region lock warning (changing region may lock it for days — sources disagree 7–60 days).
- Emulator mode (Gameloop/BlueStacks): capture on the same PC, no sharing needed.
- Game problem vs ISP problem: if all ISPs get worse to one region at once → game-side.

### Phone & Wi-Fi
- QR phone test: local HTTP+WebSocket server with one-time token; 30–60 s ping loop; spike
  hunter (5–10 Hz for 2–5 min, detects periodic spikes); repeat under load; phone-on-Ethernet
  mode skips Wi-Fi advice. Room tester (name spots, rank them).
- Wi-Fi analyzer (PC radio): signal, noise, SNR, band, channel, width, rate, security;
  neighbours chart; same-channel vs overlapping; best channel; DFS warning; weak security
  (WEP/TKIP caps ~54 Mbps); works when SSID/BSSID are hidden (location denied).
- Phone brand setup guides (Samsung, Xiaomi/Redmi/POCO, Infinix, Tecno, Vivo, Oppo, realme,
  iPhone): turn off auto-switch to mobile data, Wi-Fi scanning, enable game mode, battery.
- Unknown devices on your Wi-Fi (LAN scan: ARP/mDNS, vendor from MAC prefix).
- Router model detection (UPnP description) + model-specific guides.
- "Someone is downloading" detector (UPnP IGD byte counters; fallback router ping rise).
- Power-cut detection (router uptime via UPnP) + UPS tip.

### PC checks
VPN detector; apps using internet on this PC (links to pause them in their own settings).

### Live Monitor
During a match: PC pings the match server (or region server) every second; floating
always-on-top mini widget + tray/menu-bar ping dot; in wired-through-PC mode also watches game
packet timing (jitter / loss bursts from inter-arrival gaps). After the match: timeline with
spikes, where they started (hop), game ms vs PC ms.

### ISP evidence
- ISP report (PDF + WhatsApp-ready text + copy): ISP, account ID field, connection type,
  router/ONT model, WAN vs public IP (hideable), CGNAT flag, ASN, setup ("Fully wired: Phone →
  Ethernet → PC → Ethernet → Router"), exact server IP + data center, game ms vs PC ms with
  timestamps, optional cropped server-list screenshot, match ping chart, route with problem hop,
  peak vs off-peak, physics minimum, other ISPs same city same server, PTA limits table,
  fibre signal / DSL stats if entered, speed vs package, ONE clear request, contacts,
  PTA escalation steps.
- Fibre signal check (guided read of ONT Rx optical power: good −8..−25 dBm, weak < −25,
  bad < −27) and DSL line check (SNR margin, attenuation, CRC errors).
- Speed vs package; Evidence mode (auto checks 3×/day for 7 days); complaint tracker
  (ticket number, reminders, PTA complaint text prepared).
- "Do I need more Mbps?" advisor; Booster test (on vs off A/B).

### Community
Automatic incident line (crowd anomaly + Pakistani news RSS + IODA/Cloudflare Radar; auto
close); ISP rankings by city; best time to play tonight; "your rank among players";
share card image; weekly report card; Discord bot (/status, incident posts); Telegram channel
posts; tournament connection certificate (verify link); organizer dashboard (events with squads).

### Squad Check
Leader creates room (code like K7P-29X + link). PC teammates join in app (full test);
phone-only teammates open the link in a browser (light test, marked "Phone (light test)").
Everyone starts together; shared table; best region by worst player ping; per-player fixes;
optional live squad dots during the match. No accounts (nickname), shares only scores/pings,
room closes after 3 h, leader can remove players.

### Streaming
Platform (YouTube, Twitch, Facebook, TikTok, Kick) → 30–60 s sustained upload test → bitrate =
0.7–0.8 × sustained minimum → resolution/fps → game+stream test (bufferbloat while uploading
at that bitrate). Warn if added latency > 30 ms.

### Fix Center, Learn, Gear
Fix cards linked to issues; router guides; guided modem restart (check LOS light first;
ONT off 30–60 s; ONT on, wait for steady PON; router on; re-test; never press the reset
pinhole); myths (DNS, RAM-cleaner boosters, NAT, restart before every game, more Mbps);
phone tips; gear guide (no affiliate links); Learn center (ping, jitter, loss, bufferbloat,
NAT, CGNAT, routes).

### History
Trends, best-time heatmap (hour × weekday), before/after records.

### Settings
General (start with computer, minimize to tray), Appearance (Dark / Pure black, reduce
motion, light mode for old PCs), Tests (default length, data-saving mode, game region, city),
Phone & devices, Privacy (sharing toggle, hide IPs in reports, delete my data), Notifications,
Updates (auto-update toggle, Check for updates, version), Advanced (Find my server etc.),
About ("Made by Syed Ali Asghar (Fast Ali)", website, GitHub, Report a problem, licences,
not-affiliated note).

### Updates
Check on launch + every 6 h; background download; "Version X is ready — Restart to update"
with release notes; toggle off in Settings; manual "Check for updates".

### Report a problem
Button in About and on error screens; opt-in error reports to backend.
