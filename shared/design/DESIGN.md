# MatchReady design rules

Goal: looks like a serious, hand-crafted pro tool (Linear, Discord, Steam, NVIDIA app, Riot
Client) — dark, calm, data-first. It must NOT look AI-generated or template-made.

## Do
- Tokens only from `shared/design/tokens.css`. 4 px spacing grid. 1 px borders do the
  separating; shadows only on floating layers (menus, dialogs, widget).
- Native system font (SF Pro on Mac, Segoe UI Variable on Windows). Numbers always use
  `.num` (tabular digits) so live values never jitter sideways. Units in `--text-3`, smaller:
  `58` + ` ms`.
- One accent (`--accent`) used sparingly: primary button, focus ring, active nav item,
  the live ping line, selected tab underline. Everything else is greys.
- Status = colour + icon + word ("● Good", "▲ Warning"). Never colour alone.
- Dense, aligned layouts. Left-aligned text. Section labels: 11 px uppercase, tracking 0.06em,
  `--text-3`. Card padding 16–20 px. Radius 8 (cards 12).
- Real data everywhere: numbers, small charts, hop lists. Empty states say exactly what to
  do next, with one button.
- Hand-made illustrations as simple line SVG (1.5 px strokes, `--text-3` with one accent or
  status highlight): fibre ONT/router with LEDs, Ethernet cable, phone, PC, server rack.
- Charts drawn by us (SVG/canvas): thin 1.5 px lines, faint 1 px grid, no chart-library look,
  no legends when a direct label works.
- Copy is short, direct, human, specific: "Your router is fine. The delay starts inside PTCL's
  network." Not "Unlock your full potential". Sentence case everywhere. No exclamation marks.
- Custom window chrome: title bar 40 px (`--bg-1`), Mac traffic lights on the left with
  `titleBarStyle: Overlay`, Windows caption buttons on the right; macOS vibrancy / Windows 11
  Mica on the sidebar when available.

## Don't (these make a UI look AI-made)
- No purple/blue/pink gradients, glowing blobs, glassmorphism on everything, neon outlines.
- No emoji in the UI. No sparkle/magic-wand icons. No "AI" anything.
- No giant hero slogans, no centred marketing text inside the app, no oversized rounded
  bubbly cards, no stock illustrations, no "Welcome back, Gamer!".
- No random icon soup: one icon set (lucide-react, strokeWidth 1.5, size 16/18) plus our own
  SVGs for router/cable/phone/server/ONT.
- No placeholder lorem text, no fake testimonials, no fake numbers in production UI.

## Motion (purposeful, fast, interruptible)
- Durations from tokens (120/180/260 ms; score reveal 1200 ms). Ease-out for enter.
- Only animate transform/opacity (GPU). Never block a test on an animation.
- Signature animations:
  1. Check running: a soft sonar ring around the Start button (2 rings, 1.6 s loop),
     a live ping line scrolling right-to-left (canvas, 60 fps), stage list with a drawn
     checkmark (stroke-dashoffset) as each stage completes.
  2. Score reveal: ring fills 0 → score with ease-out over 1.2 s, number counts up in sync,
     colour switches at thresholds (bad < 50 ≤ okay < 80 ≤ good). No confetti.
  3. Connection map: small dots travel Phone → Wi-Fi → PC → Router → ISP → International →
     Server; the failing segment turns `--bad` and its dots slow down/stutter.
  4. Hop view: hops slide in one by one (40 ms stagger) as they resolve.
  5. Restart guide: countdown ring + blinking LED in the ONT illustration.
  6. Cards stagger in 30–40 ms; hover = background to `--bg-3` (no lift bounce).
- Respect `prefers-reduced-motion` and the in-app "Reduce motion" + "Light mode" settings
  (light mode = no continuous animations, charts update at 2 Hz).

## Accessibility
Contrast ≥ 4.5:1 for text; focus ring 2 px `--accent` with 2 px offset; every control
keyboard reachable; hit targets ≥ 28 px tall in dense tables, ≥ 36 px for buttons;
aria-labels on icon buttons; live regions for check progress.
