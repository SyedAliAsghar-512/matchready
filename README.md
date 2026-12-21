# MatchReady

Free Mac and Windows app that checks your internet before a PUBG MOBILE match, shows **where**
lag comes from — your phone's Wi-Fi, your router, your ISP, the international link or the game
region — and turns that into a fix or a report your ISP can act on.

Made by **Syed Ali Asghar (Fast Ali)**. Not affiliated with KRAFTON, Level Infinite or Tencent.

- Website and downloads: https://syedaliasghar-512.github.io/matchready/
- Install help (the app is not code-signed yet): https://syedaliasghar-512.github.io/matchready/install/
- Privacy: [PRIVACY.md](PRIVACY.md)

## What it does

- **Pre-Match Check** (quick, full or deep): cable and router health, 300-packet stability test,
  ping to every game region, load test (bufferbloat), hop-by-hop route, NAT/CGNAT, ISP, DNS,
  IPv6, MTU, VPN, Wi-Fi, and a Match Readiness score with the top issues and fixes.
- **Phone test** by QR code — no install on the phone — to see what the phone's Wi-Fi adds.
- **Find my server** (advanced): route the phone through the PC with a cable, play one TDM, and
  see the exact game server, its data center and your real ping. Read the in-game server list to
  learn every region's test server.
- **Read game ping** from a screenshot (on-device text recognition) to calibrate estimates.
- **Community server list** with live ping from your PC, ISP rankings by city, best time to play,
  and an automatic incident line for cable faults and ISP slowdowns.
- **ISP report** as PDF and WhatsApp text, compared with PTA's limits, with one clear request.
- **Squad Check**: teammates test together; phone-only teammates join from a browser link.
- Live Monitor with a floating ping widget, streaming check, Fix Center, guided modem restart,
  history and heatmap, Learn center, and automatic updates.

The app only measures. It never changes your settings on its own and never touches the game.

## Repository layout

| Path | What |
|---|---|
| `app/` | Desktop app: React UI (`src/`) + Tauri 2 shell (`src-tauri/`) |
| `crates/netcore` | Network engine: probes, stats, traceroute, load test, NAT, ISP, scoring |
| `crates/netextra` | Platform extras: Wi-Fi, capture, OCR, phone test server, LAN, apps, sharing |
| `crates/mrtypes` | Shared data model (mirrors `shared/contracts/types.ts`) |
| `backend/` | Cloudflare Worker + D1 + Durable Object (community data, incidents, squads) |
| `site/` | Website for GitHub Pages, including the Squad Check join page |
| `content/` | Help content: fixes, phone and router guides, myths, Learn, FAQ |
| `shared/` | Contracts, design tokens, bundled config (regions, ISPs, cities, streaming) |

## Development

Requirements: Node 20+, Rust (stable), Xcode command line tools on macOS / MSVC build tools on
Windows.

```bash
cd app && npm install
npm run dev            # UI only, with realistic mock data, at http://localhost:1420
npx tauri dev          # full desktop app
npm test               # UI tests (Playwright, mock mode)
```

```bash
cargo test --workspace                                   # engine, extras, app shell
cargo test -p netcore --test live -- --ignored           # real-network tests
cd backend && npm install && npm test                    # Worker tests
cd site && npm install && npm test                       # website tests
```

## Releasing

1. Bump the version in `app/src-tauri/tauri.conf.json`, `app/src-tauri/Cargo.toml` and
   `app/package.json`, commit, then tag: `git tag v1.0.1 && git push origin v1.0.1`.
2. GitHub Actions builds the macOS universal `.dmg` and the Windows `.exe`/`.msi` into a draft
   release.
3. On the maintainer's Mac run `scripts/release.sh v1.0.1 "Release notes"`. It signs the update
   files with the private update key (kept only at `~/.matchready-keys/updater.key`), uploads
   `latest.json` and publishes the release. Installed apps update themselves from it.

**Back up `~/.matchready-keys/` somewhere safe.** Without that key, existing installs can't
receive updates.

## Backend

See [backend/README.md](backend/README.md). Live at `https://matchready-api.aligee512.workers.dev`.
Add or resolve an incident by hand with `backend/scripts/incident.sh`.

## License

MIT — see [LICENSE](LICENSE).
