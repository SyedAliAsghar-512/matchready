# Issue IDs and fix IDs (shared by netcore scoring, content/fixes.json and the UI)

Every `Issue.id` produced by the engine and every `fixId` must come from this table.
`content/fixes.json` must contain one entry per fix ID. Severity guide: critical = will
clearly hurt matches now; warning = noticeable; note = information; good = positive result.

| issue id | zone | default severity | fixId | when |
|---|---|---|---|---|
| all-good | server | good | – | nothing worse than "okay" found |
| test-on-wifi | pc | warning | use-ethernet | PC test running over Wi-Fi |
| cable-slow | pc | warning | cable-port | wired link < 1000 Mbps on a ≥ 100 Mbps plan, or 10 Mbps, or half duplex |
| cable-errors | pc | warning | cable-port | interface error counters rising |
| router-slow | router | warning | restart-router | router median > 5 ms wired / > 15 ms Wi-Fi, or p95 > 30 ms |
| router-loss | router | critical | restart-router | loss to router > 0.5% on a wired link |
| loss-high | isp | critical | isp-report | internet loss ≥ 1% (PTA limit) |
| loss-bursts | isp | warning | isp-report | longest loss burst ≥ 3 |
| jitter-high | isp | warning | isp-report | internet jitter > 15 ms (PTA limit) |
| ping-high-region | international | warning | choose-region | chosen region > 100 ms (critical > 200) |
| region-better-available | server | note | choose-region | another region is ≥ 25 ms lower than the chosen one |
| bufferbloat-home | router | warning | bufferbloat-fix | grade ≤ B and router's own ping rises under load |
| bufferbloat-isp | isp | warning | isp-report | grade ≤ B, router stable, rise after the router |
| network-busy | router | warning | pause-downloads | other devices using > 30% of capacity right now |
| periodic-spikes-pc | pc | warning | wifi-scan-spikes-pc | periodic spikes on the PC's own Wi-Fi link |
| phone-wifi-slow | phone | warning | phone-wifi | phone→PC adds > 10 ms median or > 30 ms p95 |
| phone-periodic-spikes | phone | critical | phone-scanning | periodic spikes in the phone test |
| wifi-weak-signal | wifi | warning | move-closer | RSSI < −67 dBm (critical < −75) or SNR < 20 dB |
| wifi-crowded-channel | wifi | warning | change-channel | ≥ 3 strong same-channel neighbours or congestion ≥ 60 |
| wifi-interference | wifi | note | change-channel | overlapping neighbours on 2.4 GHz (non 1/6/11 layout) |
| wifi-24ghz | wifi | note | use-5ghz | connected on 2.4 GHz while 5 GHz is available |
| wifi-dfs | wifi | note | change-channel | current channel 52–144 |
| wifi-weak-security | wifi | warning | wifi-security | WEP / WPA-TKIP / open network |
| unknown-devices | wifi | note | change-wifi-password | unknown devices on the network |
| route-detour | international | warning | isp-report-routing | path to a region passes a far city (extra ≥ 25 ms vs physics) |
| route-problem-hop | isp | warning | isp-report | delay or loss starts at a hop and carries to the end |
| cgnat | isp | note | cgnat-info | CGNAT detected (does NOT raise PUBG ping) |
| double-nat | router | note | double-nat | two routers doing NAT |
| dns-slow | isp | note | dns-myth | resolver median > 80 ms (affects login only) |
| ipv6-broken | isp | note | ipv6 | IPv6 address present but not working |
| mtu-low | isp | note | mtu | path MTU < 1400 |
| vpn-active | pc | warning | turn-off-vpn | a VPN tunnel is the default route |
| pc-apps-downloading | pc | warning | pause-pc-apps | heavy network apps running on this PC |
| router-restarted-recently | router | note | ups-power | router uptime < 30 min (possible power cut) |
| incident-active | international | warning | incident | an active incident matches the user's ISP/region |
| game-side-problem | server | warning | game-side | all ISPs worse to a region at once |
| device-not-network | phone | note | device-performance | network fine — stutter is FPS/heat, not internet (shown as a tip) |
| speed-below-package | isp | warning | isp-report-speed | measured download < 70% of the package speed |
| fibre-signal-weak | isp | critical | fibre-signal | ONT Rx power < −27 dBm (warning < −25) |
| dsl-line-bad | isp | warning | dsl-line | SNR margin < 6 dB or many CRC errors |
| stream-upload-low | isp | warning | streaming | sustained upload too low for the chosen stream quality |
| stream-bufferbloat | router | warning | streaming-qos | streaming upload adds > 30 ms to ping |

Extra fix IDs without a direct issue (linked from Fix Center): `restart-router` (guided restart),
`phone-brand-setup`, `router-guide`, `gear`, `booster-test`, `more-mbps`.

## Score
score = 100 minus penalties, then capped by the worst zone:
- any critical issue → score ≤ 49; any warning → score ≤ 79.
- penalties: loss 12 per 1%, jitter 1.2 per ms above 5, ping over 60 ms to chosen region
  0.25 per ms, bufferbloat grade (A+ 0, A 2, B 8, C 18, D 28, F 38), phone added ms 0.5 per ms.
Verdict: ≥ 80 ready, 50–79 playable, < 50 not-recommended.
Zones: each zone's level = worst severity of its issues (critical→bad, warning→okay, else good;
`info` when the zone was not tested).
