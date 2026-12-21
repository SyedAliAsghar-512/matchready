//! Fixture-report tests for issue building, score, verdict and zones.

use super::*;
use crate::stats::{compute, StatsMeta};
use mrtypes::*;

fn series(target: &str, label: &str, values: Vec<Option<f64>>) -> LatencyStats {
    compute(&values, &StatsMeta::new(target, label, ProbeMethod::Icmp, 30.0))
}

fn steady(ms: f64, n: usize) -> Vec<Option<f64>> {
    (0..n).map(|i| Some(ms + (i % 2) as f64 * 0.4)).collect()
}

fn region(id: RegionId, ms: f64) -> RegionPing {
    let est = compute(&steady(ms, 15), &StatsMeta::new("host", "AWS (estimated)", ProbeMethod::Tcp, 150.0));
    RegionPing {
        region_id: id,
        name: id.display_name().to_string(),
        likely_city: None,
        estimate: Some(est.clone()),
        per_target: vec![est],
        calibrated_ms: None,
        game_ms: None,
        game_ms_at: None,
        community_median_ms: None,
        physics_min_ms: Some(20.0),
        level: crate::regions::level_for_ms(Some(ms)),
    }
}

fn wired_link() -> LinkInfo {
    LinkInfo {
        kind: "ethernet".into(),
        interface_name: "en0".into(),
        display_name: "Ethernet".into(),
        connected: true,
        speed_mbps: Some(1000.0),
        duplex: Some("full".into()),
        local_ip: Some("192.168.1.10".into()),
        gateway: Some("192.168.1.1".into()),
        errors_in: Some(0),
        errors_out: Some(0),
        other_interfaces: vec![],
    }
}

fn bb(grade: Grade, down_added: f64, up_added: f64, where_: &str, down_mbps: f64) -> BufferbloatResult {
    let s = series("1.1.1.1", "Cloudflare", steady(10.0, 50));
    BufferbloatResult {
        idle: s.clone(),
        download: LoadPhase { mbps: Some(down_mbps), loaded: s.clone(), added_ms: Some(down_added), router_added_ms: Some(1.0) },
        upload: LoadPhase { mbps: Some(20.0), loaded: s, added_ms: Some(up_added), router_added_ms: Some(1.0) },
        grade,
        where_: where_.into(),
        bytes_used: 1,
    }
}

/// A healthy wired PC in Lahore playing on Middle East at 55 ms.
fn healthy() -> CheckReport {
    CheckReport {
        id: "c1".into(),
        kind: CheckKind::Full,
        app_version: "1.0.0".into(),
        os: "macos".into(),
        started_at: "2026-12-21T15:00:00.000Z".into(),
        finished_at: "2026-12-21T15:02:00.000Z".into(),
        score: 0.0,
        verdict: Verdict::Ready,
        zones: Default::default(),
        link: wired_link(),
        router: Some(series("192.168.1.1", "Your router", steady(0.8, 100))),
        first_hop: Some(series("10.0.0.1", "First ISP hop", steady(4.0, 100))),
        internet: Some(series("1.1.1.1", "Cloudflare", steady(12.0, 300))),
        regions: vec![region(RegionId::Me, 55.0), region(RegionId::Asia, 75.0), region(RegionId::Eu, 120.0)],
        servers: vec![],
        bufferbloat: Some(bb(Grade::A, 8.0, 12.0, "none", 95.0)),
        route: None,
        wifi: None,
        nat: None,
        isp: None,
        dns: None,
        ipv6: None,
        mtu: None,
        vpn: Some(VpnInfo { active: false, name: None, added_ms_estimate: None }),
        router_info: None,
        busy: None,
        phone: None,
        incident: None,
        issues: vec![],
    }
}

fn extras() -> ScoringExtras {
    ScoringExtras { game_region: RegionId::Me, package_mbps: None, errors_delta: Some(0) }
}

fn ids(e: &Evaluation) -> Vec<&str> {
    e.issues.iter().map(|i| i.id.as_str()).collect()
}

fn find<'a>(e: &'a Evaluation, id: &str) -> &'a Issue {
    e.issues.iter().find(|i| i.id == id).unwrap_or_else(|| panic!("issue {id} missing; got {:?}", ids(e)))
}

#[test]
fn healthy_connection_is_ready() {
    let e = evaluate(&healthy(), &extras());
    assert_eq!(ids(&e), vec!["device-not-network", "all-good"]);
    // jitter 0.4 → no penalty; region 55 ms → no penalty; grade A → 2
    assert_eq!(e.score, 98.0);
    assert_eq!(e.verdict, Verdict::Ready);
    assert_eq!(e.zones["isp"], Level::Good);
    assert_eq!(e.zones["phone"], Level::Info, "phone not tested");
    assert_eq!(e.zones["wifi"], Level::Info);
    assert_eq!(e.zones["international"], Level::Good);
    assert_eq!(find(&e, "all-good").severity, Severity::Good);
}

#[test]
fn packet_loss_example_from_spec() {
    let mut r = healthy();
    // 1.8 % loss: 500 probes, 9 lost, spread out so there are no bursts
    let mut v2 = steady(12.0, 500);
    for k in 0..9 {
        v2[k * 50 + 3] = None;
    }
    r.internet = Some(series("1.1.1.1", "Cloudflare", v2));
    let e = evaluate(&r, &extras());
    let i = find(&e, "loss-high");
    assert_eq!(i.severity, Severity::Critical);
    assert_eq!(i.zone, Zone::Isp);
    assert_eq!(i.fix_id.as_deref(), Some("isp-report"));
    assert_eq!(i.title, "Your internet is dropping packets");
    assert_eq!(i.detail, "1.8% of packets never came back. PTA's limit is 1%. Expect teleporting and shots that don't register.");
    assert_eq!(i.technical["lossPct"], serde_json::json!(1.8));
    // 100 - 12*1.8 - 2 = 76.4 → capped at 49 by the critical issue
    assert_eq!(e.score, 49.0);
    assert_eq!(e.verdict, Verdict::NotRecommended);
    assert_eq!(e.zones["isp"], Level::Bad);
    assert!(!ids(&e).contains(&"all-good"));
    assert_eq!(e.issues[0].severity, Severity::Critical, "critical issues come first");
}

#[test]
fn loss_just_below_limit_is_not_flagged() {
    let mut r = healthy();
    let mut v = steady(12.0, 200);
    v[50] = None; // 0.5 %
    r.internet = Some(series("1.1.1.1", "Cloudflare", v));
    let e = evaluate(&r, &extras());
    assert!(!ids(&e).contains(&"loss-high"));
    assert_eq!(e.score, 92.0, "100 - 6 (loss) - 2 (grade A)");
}

#[test]
fn bursts_and_jitter() {
    let mut r = healthy();
    let mut v: Vec<Option<f64>> = (0..300).map(|i| Some(if i % 2 == 0 { 10.0 } else { 40.0 })).collect();
    v[100] = None;
    v[101] = None;
    v[102] = None;
    r.internet = Some(series("1.1.1.1", "Cloudflare", v));
    let e = evaluate(&r, &extras());
    assert_eq!(find(&e, "loss-bursts").severity, Severity::Warning);
    let j = find(&e, "jitter-high");
    assert_eq!(j.zone, Zone::Isp);
    assert!(j.detail.contains("PTA's limit is 15 ms"));
    // 1 % loss → critical too
    assert_eq!(find(&e, "loss-high").severity, Severity::Critical);
}

#[test]
fn wifi_pc_and_router_thresholds() {
    let mut r = healthy();
    r.link.kind = "wifi".into();
    r.link.speed_mbps = None;
    r.router = Some(series("192.168.1.1", "Your router", steady(9.0, 100)));
    let e = evaluate(&r, &extras());
    assert_eq!(find(&e, "test-on-wifi").zone, Zone::Pc);
    assert!(!ids(&e).contains(&"router-slow"), "9 ms is fine on Wi-Fi (limit 15)");
    assert_eq!(e.score, 79.0, "warning caps at 79");
    assert_eq!(e.verdict, Verdict::Playable);

    let mut w = healthy();
    w.router = Some(series("192.168.1.1", "Your router", steady(9.0, 100)));
    let e = evaluate(&w, &extras());
    assert_eq!(find(&e, "router-slow").fix_id.as_deref(), Some("restart-router"));
    assert_eq!(e.zones["router"], Level::Okay);
}

#[test]
fn router_p95_and_loss_on_cable() {
    let mut r = healthy();
    let mut v = steady(1.0, 100);
    for i in 0..8 {
        v[i * 10] = Some(45.0);
    }
    v[99] = None; // 1 % loss on a cable
    r.router = Some(series("192.168.1.1", "Your router", v));
    let e = evaluate(&r, &extras());
    assert!(ids(&e).contains(&"router-slow"));
    let l = find(&e, "router-loss");
    assert_eq!(l.severity, Severity::Critical);
    assert_eq!(l.zone, Zone::Router);
    assert_eq!(e.zones["router"], Level::Bad);
}

#[test]
fn cable_slow_and_errors() {
    let mut r = healthy();
    r.link.speed_mbps = Some(100.0);
    let e = evaluate(&r, &ScoringExtras { package_mbps: Some(100.0), ..extras() });
    assert_eq!(find(&e, "cable-slow").fix_id.as_deref(), Some("cable-port"));
    // 100 Mbps link on a 50 Mbps plan is fine
    let e = evaluate(&r, &ScoringExtras { package_mbps: Some(50.0), ..extras() });
    assert!(!ids(&e).contains(&"cable-slow"));
    // 10 Mbps always slow, half duplex always slow
    r.link.speed_mbps = Some(10.0);
    assert!(ids(&evaluate(&r, &extras())).contains(&"cable-slow"));
    r.link.speed_mbps = Some(1000.0);
    r.link.duplex = Some("half".into());
    let e = evaluate(&r, &extras());
    assert!(find(&e, "cable-slow").detail.contains("half duplex"));
    let e = evaluate(&healthy(), &ScoringExtras { errors_delta: Some(12), ..extras() });
    assert!(find(&e, "cable-errors").detail.contains("12"));
}

#[test]
fn region_ping_levels_and_better_region() {
    let mut r = healthy();
    r.regions = vec![region(RegionId::Me, 130.0), region(RegionId::Asia, 90.0), region(RegionId::Eu, 140.0)];
    let e = evaluate(&r, &extras());
    let p = find(&e, "ping-high-region");
    assert_eq!(p.severity, Severity::Warning);
    assert_eq!(p.zone, Zone::International);
    assert!(p.title.contains("Middle East"));
    let b = find(&e, "region-better-available");
    assert_eq!(b.severity, Severity::Note);
    assert_eq!(b.technical["regionId"], serde_json::json!("asia"));
    // penalty 0.25 * (130.2 - 60) ≈ 17.55 → 100 - 17.55 - 2 = 80.45 → capped at 79
    assert_eq!(e.score, 79.0);

    r.regions = vec![region(RegionId::Me, 230.0)];
    let e = evaluate(&r, &extras());
    assert_eq!(find(&e, "ping-high-region").severity, Severity::Critical);
    assert_eq!(e.zones["international"], Level::Bad);

    // only 20 ms better → no suggestion
    r.regions = vec![region(RegionId::Me, 80.0), region(RegionId::Asia, 61.0)];
    assert!(!ids(&evaluate(&r, &extras())).contains(&"region-better-available"));
}

#[test]
fn very_low_region_ping_is_good() {
    let mut r = healthy();
    let mut me = region(RegionId::Me, 34.0);
    me.game_ms = Some(14.0);
    me.calibrated_ms = Some(14.0);
    me.level = Level::Good;
    r.regions = vec![me, region(RegionId::Asia, 2.0), region(RegionId::Eu, 120.0)];
    let e = evaluate(&r, &extras());
    assert!(!ids(&e).contains(&"ping-high-region"));
    // Asia at 2 ms is "better" by only 12 ms → no suggestion; no penalty for low pings
    assert!(!ids(&e).contains(&"region-better-available"));
    assert_eq!(e.score, 98.0, "only the grade-A bufferbloat penalty");
    assert_eq!(e.zones["international"], Level::Good);
    assert_eq!(e.verdict, Verdict::Ready);
    let mut one = healthy();
    let mut me1 = region(RegionId::Me, 30.0);
    me1.calibrated_ms = Some(1.0);
    one.regions = vec![me1];
    assert_eq!(evaluate(&one, &extras()).score, 98.0);
}

#[test]
fn calibrated_ms_is_used_for_region() {
    let mut r = healthy();
    let mut me = region(RegionId::Me, 55.0);
    me.calibrated_ms = Some(105.0);
    r.regions = vec![me];
    let e = evaluate(&r, &extras());
    assert!(ids(&e).contains(&"ping-high-region"));
}

#[test]
fn bufferbloat_home_isp_and_penalties() {
    let mut r = healthy();
    r.bufferbloat = Some(bb(Grade::C, 120.0, 40.0, "home", 90.0));
    let e = evaluate(&r, &extras());
    let b = find(&e, "bufferbloat-home");
    assert_eq!(b.zone, Zone::Router);
    assert_eq!(b.fix_id.as_deref(), Some("bufferbloat-fix"));
    assert!(b.detail.contains("120 ms (grade C)"));
    r.bufferbloat = Some(bb(Grade::B, 45.0, 10.0, "isp", 90.0));
    let e = evaluate(&r, &extras());
    let b = find(&e, "bufferbloat-isp");
    assert_eq!(b.zone, Zone::Isp);
    assert_eq!(b.fix_id.as_deref(), Some("isp-report"));
    r.bufferbloat = Some(bb(Grade::A, 20.0, 10.0, "none", 90.0));
    assert!(!ids(&evaluate(&r, &extras())).iter().any(|i| i.starts_with("bufferbloat")));
    // F grade penalty 38 → 100 - 38 = 62 → warning cap irrelevant
    r.bufferbloat = Some(bb(Grade::F, 450.0, 10.0, "unknown", 90.0));
    let e = evaluate(&r, &extras());
    assert!(ids(&e).contains(&"bufferbloat-home"), "unknown location is treated as home");
    assert_eq!(e.score, 62.0);
}

#[test]
fn speed_below_package() {
    let mut r = healthy();
    r.bufferbloat = Some(bb(Grade::A, 8.0, 12.0, "none", 60.0));
    let e = evaluate(&r, &ScoringExtras { package_mbps: Some(100.0), ..extras() });
    assert_eq!(find(&e, "speed-below-package").fix_id.as_deref(), Some("isp-report-speed"));
    let e = evaluate(&r, &ScoringExtras { package_mbps: Some(80.0), ..extras() });
    assert!(!ids(&e).contains(&"speed-below-package"), "60/80 = 75 % ≥ 70 %");
}

#[test]
fn network_info_notes() {
    let mut r = healthy();
    r.nat = Some(NatInfo {
        local_ip: None,
        gateway_ip: None,
        wan_ip: Some("100.70.1.1".into()),
        public_ip: None,
        public_ipv6: None,
        cgnat: "yes".into(),
        double_nat: Some(true),
        upnp: true,
        nat_type: "moderate".into(),
        mapping: "endpoint-independent".into(),
    });
    r.dns = Some(vec![DnsTiming { resolver: "192.168.1.1".into(), label: "Your current DNS".into(), median_ms: Some(120.0), ok: true }, DnsTiming { resolver: "1.1.1.1".into(), label: "Cloudflare".into(), median_ms: Some(20.0), ok: true }]);
    r.ipv6 = Some(Ipv6Status { status: "broken".into(), address: Some("2400::1".into()) });
    r.mtu = Some(crate::netinfo::mtu_result(Some(1360)));
    r.router_info = Some(RouterInfo { reachable: true, manufacturer: None, model: None, friendly_name: None, guide_id: None, admin_url: None, uptime_sec: Some(600), bytes_in: None, bytes_out: None });
    let e = evaluate(&r, &extras());
    for id in ["cgnat", "double-nat", "dns-slow", "ipv6-broken", "mtu-low", "router-restarted-recently"] {
        assert_eq!(find(&e, id).severity, Severity::Note, "{id}");
    }
    assert!(find(&e, "cgnat").detail.contains("does NOT raise"));
    assert!(ids(&e).contains(&"all-good"), "notes alone keep the connection ready");
    assert_eq!(e.verdict, Verdict::Ready);
    assert_eq!(e.zones["router"], Level::Good);
}

#[test]
fn vpn_busy_and_route() {
    let mut r = healthy();
    r.vpn = Some(VpnInfo { active: true, name: Some("utun4".into()), added_ms_estimate: None });
    r.busy = Some(BusyInfo { method: "upnp-counters".into(), down_mbps: Some(40.0), up_mbps: Some(1.0), busy: true, note: "Other devices are using about 40 Mbps.".into() });
    let hop = Hop {
        ttl: 5,
        ip: Some("62.1.1.1".into()),
        host: None,
        asn: Some(5511),
        asn_name: None,
        city: Some("Marseille".into()),
        country: Some("FR".into()),
        zone: Zone::International,
        label: "International link".into(),
        stats: series("62.1.1.1", "International link", steady(120.0, 10)),
        loss_carries_forward: false,
        delay_starts_here: true,
    };
    r.route = Some(RouteTrace { target: "52.1.1.1".into(), target_label: "Middle East".into(), hops: vec![hop], reached: true, problem_hop: Some(5), detour: Some(Detour { via: "Marseille, FR".into(), extra_ms: 70.0 }), started_at: "x".into() });
    let e = evaluate(&r, &extras());
    assert_eq!(find(&e, "vpn-active").fix_id.as_deref(), Some("turn-off-vpn"));
    assert_eq!(find(&e, "network-busy").zone, Zone::Router);
    let p = find(&e, "route-problem-hop");
    assert!(p.detail.contains("hop 5 (International link)"));
    let d = find(&e, "route-detour");
    assert_eq!(d.title, "Your route takes a detour via Marseille, FR");
    assert_eq!(d.fix_id.as_deref(), Some("isp-report-routing"));
}

#[test]
fn incidents() {
    let mut r = healthy();
    let inc = Incident {
        id: "i1".into(),
        kind: "cable".into(),
        status: "active".into(),
        title: "SMW-5 cable fault: slow international internet".into(),
        detail: "Expect +40 ms to Europe.".into(),
        isps: vec![],
        regions: vec![],
        started_at: "x".into(),
        resolved_at: None,
        sources: vec![],
        added_ms_estimate: Some(40.0),
    };
    r.incident = Some(inc.clone());
    let e = evaluate(&r, &extras());
    assert_eq!(find(&e, "incident-active").zone, Zone::International);
    r.incident = Some(Incident { kind: "game".into(), ..inc });
    let e = evaluate(&r, &extras());
    assert_eq!(find(&e, "game-side-problem").fix_id.as_deref(), Some("game-side"));
    assert!(!ids(&e).contains(&"incident-active"));
}

#[test]
fn phone_issues_and_penalty() {
    let mut r = healthy();
    let mut v = steady(8.0, 600);
    for k in 0..6 {
        v[k * 100 + 20] = Some(180.0);
    }
    let to_pc = compute(&v, &StatsMeta::new("phone", "Phone → PC", ProbeMethod::Ws, 100.0));
    assert!(to_pc.periodic_spike.is_some(), "fixture has a 10 s period");
    r.phone = Some(PhoneTestResult { device: Some("Android phone".into()), connection: "wifi".into(), room: None, to_pc, under_load: None, spike_hunter: None, added_by_wifi_ms: Some(14.0), verdict: Level::Bad });
    let e = evaluate(&r, &extras());
    assert_eq!(find(&e, "phone-periodic-spikes").severity, Severity::Critical);
    assert_eq!(find(&e, "phone-wifi-slow").zone, Zone::Phone);
    assert_eq!(e.zones["phone"], Level::Bad);
    assert_eq!(e.score, 49.0);
    // phone on Ethernet skips Wi-Fi advice; 14 ms added → 7 points
    let mut r2 = healthy();
    r2.phone = Some(PhoneTestResult { device: None, connection: "ethernet".into(), room: None, to_pc: series("phone", "Phone", steady(1.0, 100)), under_load: None, spike_hunter: None, added_by_wifi_ms: Some(14.0), verdict: Level::Good });
    let e2 = evaluate(&r2, &extras());
    assert!(!ids(&e2).contains(&"phone-wifi-slow"));
    assert_eq!(e2.score, 91.0, "100 - 2 - 7");
    assert_eq!(e2.zones["phone"], Level::Good);
}

#[test]
fn pc_wifi_periodic_spikes() {
    let mut r = healthy();
    r.link.kind = "wifi".into();
    let mut v = steady(3.0, 1000);
    for k in 0..5 {
        v[k * 200 + 10] = Some(120.0);
    }
    let mut s = compute(&v, &StatsMeta::new("192.168.1.1", "Your router", ProbeMethod::Icmp, 50.0));
    assert!(s.periodic_spike.is_some());
    s.label = "Your router".into();
    r.router = Some(s);
    let e = evaluate(&r, &extras());
    let i = find(&e, "periodic-spikes-pc");
    assert_eq!(i.title, "Your PC's Wi-Fi spikes every 10 seconds");
}

#[test]
fn wifi_scan_issues() {
    let mut r = healthy();
    r.wifi = Some(WifiScan {
        info: Some(WifiInfo {
            location_allowed: true,
            ssid: Some("Home".into()),
            bssid: Some("aa:bb:cc:dd:ee:01".into()),
            rssi_dbm: Some(-78.0),
            noise_dbm: Some(-90.0),
            snr_db: Some(12.0),
            channel: Some(3),
            band: Some(Band::B2_4),
            width_mhz: Some(20),
            tx_rate_mbps: Some(72.0),
            security: Some("WPA-TKIP".into()),
            phy_mode: Some("802.11n".into()),
        }),
        neighbors: vec![WifiNeighbor { ssid: Some("Home".into()), bssid: Some("aa:bb:cc:dd:ee:02".into()), rssi_dbm: -60.0, channel: 44, band: Band::B5, width_mhz: 80, security: None, is_current: false }],
        channel: Some(ChannelReport { band: Some(Band::B2_4), channel: Some(3), same_channel: 4, overlapping: 3, congestion_score: 70.0, level: Level::Bad, best_channels: vec![], dfs: false, weak_security: true, note: String::new() }),
        error: None,
    });
    let e = evaluate(&r, &extras());
    assert_eq!(find(&e, "wifi-weak-signal").severity, Severity::Critical);
    for id in ["wifi-crowded-channel", "wifi-weak-security"] {
        assert_eq!(find(&e, id).severity, Severity::Warning, "{id}");
    }
    for id in ["wifi-interference", "wifi-24ghz"] {
        assert_eq!(find(&e, id).severity, Severity::Note, "{id}");
    }
    assert_eq!(e.zones["wifi"], Level::Bad);
    // DFS
    if let Some(w) = r.wifi.as_mut() {
        if let Some(c) = w.channel.as_mut() {
            c.dfs = true;
        }
    }
    assert!(ids(&evaluate(&r, &extras())).contains(&"wifi-dfs"));
}

#[test]
fn score_math_and_caps() {
    let mut r = healthy();
    // jitter 10 ms → 6 points; no issue (≤ 15)
    let v: Vec<Option<f64>> = (0..300).map(|i| Some(if i % 2 == 0 { 10.0 } else { 20.0 })).collect();
    r.internet = Some(series("1.1.1.1", "Cloudflare", v));
    r.bufferbloat = None;
    let e = evaluate(&r, &extras());
    assert_eq!(e.score, 94.0);
    assert_eq!(verdict(80.0), Verdict::Ready);
    assert_eq!(verdict(79.0), Verdict::Playable);
    assert_eq!(verdict(50.0), Verdict::Playable);
    assert_eq!(verdict(49.0), Verdict::NotRecommended);
    // never negative
    let mut bad = healthy();
    bad.internet = Some(series("1.1.1.1", "x", (0..100).map(|i| if i % 5 == 0 { None } else { Some(10.0) }).collect()));
    bad.regions = vec![region(RegionId::Me, 500.0)];
    bad.bufferbloat = Some(bb(Grade::F, 500.0, 500.0, "isp", 10.0));
    assert_eq!(evaluate(&bad, &extras()).score, 0.0);
}

#[test]
fn untested_zones_are_info() {
    let mut r = healthy();
    r.router = None;
    r.internet = None;
    r.regions = vec![];
    r.bufferbloat = None;
    let e = evaluate(&r, &extras());
    assert_eq!(e.zones["router"], Level::Info);
    assert_eq!(e.zones["isp"], Level::Info);
    assert_eq!(e.zones["server"], Level::Info);
    assert_eq!(e.zones["pc"], Level::Good);
    assert_eq!(e.zones.len(), 7);
}

#[test]
fn every_issue_id_and_fix_id_is_in_the_contract() {
    let contract = include_str!("../../../../shared/contracts/issues.md");
    let mut r = healthy();
    r.link.kind = "wifi".into();
    r.vpn = Some(VpnInfo { active: true, name: None, added_ms_estimate: None });
    let e = evaluate(&r, &extras());
    let e2 = evaluate(&healthy(), &extras());
    for i in e.issues.iter().chain(e2.issues.iter()) {
        assert!(contract.contains(&format!("| {} |", i.id)), "issue id {} not in issues.md", i.id);
        if let Some(f) = &i.fix_id {
            assert!(contract.contains(f.as_str()), "fix id {f} not in issues.md");
        }
    }
}
