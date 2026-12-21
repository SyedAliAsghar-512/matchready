//! Real-network integration tests. Ignored by default; run with
//! `cargo test -p netcore --test live -- --ignored --nocapture --test-threads=1`.
//! They print what they measure so results can be reviewed by hand.

use netcore::mrtypes::{ProbeMethod, RegionId};
use netcore::probe::{run_series, Probe, ProbePlan};
use netcore::stats::StatsMeta;
use netcore::{CheckContext, Engine, EngineConfig, EngineEvent};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

fn engine() -> Engine {
    Engine::new(EngineConfig {
        api_base: std::env::var("MR_API_BASE").unwrap_or_default(),
        cache_dir: std::env::temp_dir().join("netcore-live-test"),
        app_version: env!("CARGO_PKG_VERSION").into(),
        user_agent: format!("MatchReady/{} (netcore live test)", env!("CARGO_PKG_VERSION")),
    })
}

#[tokio::test]
#[ignore]
async fn icmp_to_cloudflare() {
    let s = engine().ping("1.1.1.1", 30, 50, ProbeMethod::Icmp).await.expect("ping");
    println!("1.1.1.1 ICMP: sent {} recv {} loss {}% min {:?} median {:?} p95 {:?} jitter {:?}", s.sent, s.received, s.loss_pct, s.min_ms, s.median_ms, s.p95_ms, s.jitter_ms);
    assert_eq!(s.sent, 30);
    assert!(s.received > 20);
}

#[tokio::test]
#[ignore]
async fn link_and_gateway_ping() {
    let e = engine();
    let env = e.environment().await;
    println!("{}", serde_json::to_string_pretty(&env).unwrap());
    assert_ne!(env.link.kind, "none");
    let gw = env.link.gateway.clone().expect("default gateway");
    let direct = e.ping(&gw, 10, 50, ProbeMethod::Icmp).await.expect("router ping");
    println!("router {gw} direct echo: recv {}/{} median {:?}", direct.received, direct.sent, direct.median_ms);
    // Routers that ignore ping still answer TTL-1 probes; that is what the check uses then.
    let pinger = netcore::probe::IcmpPinger::new().expect("icmp");
    let Some(probe) = netcore::probe::router_probe(&pinger, gw.parse().expect("ipv4 gateway")).await else {
        // Some (mostly enterprise) routers police ICMP and go silent for a while. The check then
        // reports the router as not measurable instead of as packet loss.
        println!("router {gw} is not answering ICMP right now (policed); skipping the series");
        return;
    };
    let via_ttl = matches!(probe, Probe::Icmp { ttl: Some(1), .. });
    let s = run_series(&probe, ProbePlan::new(20, 50, 1000), StatsMeta::new(&gw, "Your router", ProbeMethod::Icmp, 50.0), &CancellationToken::new(), |_, _, _| {}).await;
    println!("router {gw} ({}): recv {}/{} median {:?} p95 {:?}", if via_ttl { "via TTL-1" } else { "direct" }, s.received, s.sent, s.median_ms, s.p95_ms);
    assert!(s.received > 10);
}

#[tokio::test]
#[ignore]
async fn trace_to_cloudflare() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let ctx = CheckContext { city: std::env::var("MR_CITY").ok(), ..Default::default() };
    let t = engine().trace_route_ctx("1.1.1.1", &ctx, Some(tx), CancellationToken::new()).await.expect("trace");
    let mut events = 0;
    while let Ok(ev) = rx.try_recv() {
        if matches!(ev, EngineEvent::Hop(_)) {
            events += 1;
        }
    }
    for h in &t.hops {
        println!(
            "{:>2} {:<16} {:<14} {:<34} AS{:<7} {:<22} {:>8} loss {:>5}%{}{}",
            h.ttl,
            h.ip.clone().unwrap_or_else(|| "*".into()),
            h.zone.as_str(),
            h.label,
            h.asn.map(|a| a.to_string()).unwrap_or_else(|| "-".into()),
            h.city.clone().unwrap_or_default(),
            h.stats.median_ms.map(|m| format!("{m:.1}ms")).unwrap_or_else(|| "-".into()),
            h.stats.loss_pct,
            if h.delay_starts_here { "  delay starts" } else { "" },
            if h.loss_carries_forward { "  loss carries" } else { "" },
        );
    }
    println!("reached {} problem_hop {:?} detour {:?} hop events {events}", t.reached, t.problem_hop, t.detour);
    assert!(t.reached);
    assert!(!t.hops.is_empty());
    assert!(events >= t.hops.len());
}

#[tokio::test]
#[ignore]
async fn every_region_target_tcp() {
    let e = engine();
    let cfg = e.config();
    println!("{:<6} {:<14} {:<42} {:<10} {:>8} {:>8} {:>8} {:>9}  verdict", "region", "provider", "host", "city", "min", "median", "loss%", "phys(PK)");
    for r in &cfg.regions.regions {
        for t in &r.targets {
            let ip = match netcore::util::resolve_host(&t.host, Duration::from_secs(5)).await {
                Ok(ip) => ip,
                Err(err) => {
                    println!("{:<6} {:<14} {:<42} {:<10} DNS failed: {err}", r.id.as_str(), t.provider, t.host, t.city);
                    continue;
                }
            };
            let probe = Probe::Tcp { addr: std::net::SocketAddr::new(ip, t.port) };
            let s = run_series(&probe, ProbePlan::new(15, 150, 2500), StatsMeta::new(&t.host, &t.city, ProbeMethod::Tcp, 150.0), &CancellationToken::new(), |_, _, _| {}).await;
            let phys = cfg.city_coords(&t.city).and_then(|(la, lo)| cfg.physics_min_from_pakistan(la, lo));
            let verdict = match (s.min_ms, phys) {
                (Some(m), Some(p)) if m < p * 0.9 => "ANYCAST? faster than physics from anywhere in Pakistan",
                (None, _) => "no answer",
                _ => "plausible",
            };
            println!(
                "{:<6} {:<14} {:<42} {:<10} {:>8} {:>8} {:>8} {:>9}  {verdict} ({ip})",
                r.id.as_str(),
                t.provider,
                t.host,
                t.city,
                s.min_ms.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                s.median_ms.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                s.loss_pct,
                phys.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
            );
        }
    }
}

#[tokio::test]
#[ignore]
async fn region_pings_with_city() {
    let ctx = CheckContext { city: Some(std::env::var("MR_CITY").unwrap_or_else(|_| "Karachi".into())), ..Default::default() };
    let rp = engine().region_pings(&RegionId::ALL, &ctx).await;
    for r in &rp {
        println!(
            "{:<14} estimate {:>8} ({}) physics {:?} level {:?}",
            r.name,
            r.estimate.as_ref().and_then(|e| e.median_ms).map(|m| format!("{m:.1}")).unwrap_or_else(|| "-".into()),
            r.estimate.as_ref().map(|e| e.label.as_str()).unwrap_or("-"),
            r.physics_min_ms,
            r.level
        );
        for t in &r.per_target {
            println!("    {:<60} median {:?}", t.label, t.median_ms);
        }
    }
    assert_eq!(rp.len(), 7);
}

#[tokio::test]
#[ignore]
async fn network_info_router_busy() {
    let e = engine();
    let n = e.network_info().await;
    println!("{}", serde_json::to_string_pretty(&n).unwrap());
    assert!(!n.dns.is_empty());
    let r = e.router_info().await;
    println!("{}", serde_json::to_string_pretty(&r).unwrap());
    let b = e.busy().await;
    println!("{}", serde_json::to_string_pretty(&b).unwrap());
}

#[tokio::test]
#[ignore]
async fn speed_and_bufferbloat_data_saver() {
    let e = engine();
    let s = e.speed_test(4, false).await.expect("speed test");
    println!("download {s:?}");
    assert!(s.mbps > 0.0);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let bb = e.bufferbloat(true, Some(tx), CancellationToken::new()).await.expect("bufferbloat");
    let mut samples = 0;
    while let Ok(ev) = rx.try_recv() {
        if matches!(ev, EngineEvent::Sample(_)) {
            samples += 1;
        }
    }
    println!(
        "grade {} where {} idle {:?} down {:?} Mbps +{:?} ms (router +{:?}) up {:?} Mbps +{:?} ms (router +{:?}) bytes {} samples {samples}",
        bb.grade.as_str(),
        bb.where_,
        bb.idle.median_ms,
        bb.download.mbps,
        bb.download.added_ms,
        bb.download.router_added_ms,
        bb.upload.mbps,
        bb.upload.added_ms,
        bb.upload.router_added_ms,
        bb.bytes_used
    );
    assert!(bb.bytes_used > 0);
}

#[tokio::test]
#[ignore]
async fn monitor_and_cancel() {
    let e = engine();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let cancel = CancellationToken::new();
    let c2 = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(3500)).await;
        c2.cancel();
    });
    let s = e.monitor("1.1.1.1", "Cloudflare", tx, cancel).await;
    let mut n = 0;
    while rx.try_recv().is_ok() {
        n += 1;
    }
    println!("monitor: sent {} received {} median {:?} events {n}", s.sent, s.received, s.median_ms);
    assert!(s.sent >= 3);
}

#[tokio::test]
#[ignore]
async fn quick_check_cancels_fast() {
    let e = engine();
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let cancel = CancellationToken::new();
    let c2 = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(4)).await;
        c2.cancel();
    });
    let opts = netcore::mrtypes::CheckOptions { kind: netcore::mrtypes::CheckKind::Full, region_ids: vec![], include_load: true, include_route: true, include_wifi: false, data_saver: true };
    let t0 = std::time::Instant::now();
    let r = e.run_check(opts, CheckContext::default(), tx, cancel).await;
    let waited = t0.elapsed();
    println!("cancelled after {waited:?}: {:?}", r.as_ref().err());
    assert_eq!(r.unwrap_err().code, "cancelled");
    assert!(waited < Duration::from_secs(6));
}
