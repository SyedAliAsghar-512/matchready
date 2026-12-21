//! Game-region estimates: TCP-connect timing (port 443) to cloud endpoints in each region.
//! PUBG MOBILE does not publish its servers, so these are *estimates*; calibration offsets (game ms
//! minus our estimate), the user's game readings and community medians are layered on top.
//! Anycast guard: a target answering faster than light allows from the user's city is not really
//! where the config says, so it is excluded from the estimate and labelled.

use crate::config::{NetConfig, RegionConfig};
use crate::probe::{run_series, Probe, ProbePlan};
use crate::stats::StatsMeta;
use crate::util::{haversine_km, physics_min_rtt_ms, resolve_host, round1};
use mrtypes::{GamePingReading, LatencyStats, Level, ProbeMethod, RegionId, RegionPing, RegionTarget};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// Physics margin: coordinates are city centres, so allow 10 % below the theoretical minimum.
const PHYSICS_MARGIN: f64 = 0.9;
/// Marker appended to the label of targets excluded by the anycast guard.
pub const ANYCAST_NOTE: &str = "ignored: answered faster than physics allows, so it is not really there (anycast)";

/// One measured target.
#[derive(Debug, Clone)]
pub struct TargetMeasurement {
    pub target: RegionTarget,
    pub addr: Option<SocketAddr>,
    pub stats: LatencyStats,
}

/// Everything besides measurements that shapes a RegionPing.
#[derive(Debug, Clone, Default)]
pub struct RegionInputs {
    pub user_city: Option<String>,
    pub calibration: HashMap<RegionId, f64>,
    pub game_readings: Vec<GamePingReading>,
    pub community: HashMap<RegionId, f64>,
}

fn target_label(t: &RegionTarget) -> String {
    if is_reference_only(t) {
        format!("{} {} (reference only)", t.provider, t.city)
    } else {
        format!("{} {} (estimated)", t.provider, t.city)
    }
}

/// Targets the config marks as a reference point (e.g. Mumbai in the Asia list: "extra
/// reference, not a game region city") are shown but never become the region estimate.
pub fn is_reference_only(t: &RegionTarget) -> bool {
    t.note.as_deref().map(|n| {
        let n = n.to_ascii_lowercase();
        n.contains("reference") || n.contains("not a game region")
    }).unwrap_or(false)
}

/// Measure every target of the given regions in parallel (TCP connect, `samples` each).
/// `on_sample(region, t_ms, rtt)` streams samples; `base` is the time origin for `t_ms`.
pub async fn measure(cfg: &NetConfig, ids: &[RegionId], samples: u32, interval_ms: u64, base: Instant, cancel: &CancellationToken, on_sample: &(dyn Fn(RegionId, u64, Option<f64>) + Send + Sync)) -> HashMap<RegionId, Vec<TargetMeasurement>> {
    let mut jobs = Vec::new();
    for id in ids {
        let Some(region) = cfg.region(*id) else { continue };
        for t in &region.targets {
            jobs.push((*id, t.clone()));
        }
    }
    let plan = ProbePlan::new(samples.clamp(1, 50), interval_ms, 2000);
    let futs = jobs.into_iter().enumerate().map(|(i, (id, t))| async move {
        // small stagger so all handshakes do not leave in the same millisecond
        tokio::time::sleep(Duration::from_millis(i as u64 * 7)).await;
        let label = target_label(&t);
        let addr = match resolve_host(&t.host, Duration::from_secs(4)).await {
            Ok(ip) => Some(SocketAddr::new(ip, t.port)),
            Err(_) => None,
        };
        let stats = match addr {
            Some(a) => {
                let meta = StatsMeta::new(&t.host, &label, ProbeMethod::Tcp, plan.interval.as_millis() as f64);
                run_series(&Probe::Tcp { addr: a }, plan, meta, cancel, |_, _, r| {
                    on_sample(id, base.elapsed().as_millis() as u64, r);
                })
                .await
            }
            None => {
                let mut s = LatencyStats::empty(&t.host, &format!("{label} — could not look up this server"), ProbeMethod::Tcp);
                s.started_at = crate::util::now_iso();
                s
            }
        };
        (id, TargetMeasurement { target: t, addr, stats })
    });
    let mut out: HashMap<RegionId, Vec<TargetMeasurement>> = HashMap::new();
    for (id, m) in futures::future::join_all(futs).await {
        out.entry(id).or_default().push(m);
    }
    out
}

/// Physics minimum RTT from the user's city to a target city (None when either is unknown).
/// With no city chosen, the closest Pakistani city is used for the anycast guard only.
fn physics_for(cfg: &NetConfig, user_city: Option<&str>, lat: f64, lon: f64) -> (Option<f64>, Option<f64>) {
    let shown = cfg.physics_min_from(user_city, lat, lon);
    let guard = shown.or_else(|| if user_city.is_none() { cfg.physics_min_from_pakistan(lat, lon) } else { None });
    (shown, guard)
}

/// Smallest calibrated value we report.
pub const MIN_CALIBRATED_MS: f64 = 1.0;

/// "Within about 1,400 km" with a thousands separator, rounded to 100 km.
fn km_text(km: f64) -> String {
    let r = ((km / 100.0).round() * 100.0).max(100.0) as u64;
    let s = r.to_string();
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

/// A game ping of `game_ms` means the server is at most `game_ms × 100` km away (physics).
/// Returns a plain note naming the countries of known data centers inside that radius (nearest
/// first, Pakistan last) and the physics minimum to the nearest of them. `None` when the user's
/// location is unknown ("Other country").
pub fn closer_than_assumed(cfg: &NetConfig, user_city: Option<&str>, game_ms: f64) -> Option<(String, Option<f64>)> {
    let max_km = game_ms.max(0.0) * 100.0;
    if let Some(c) = user_city {
        cfg.city_coords(c)?;
    }
    let near = cfg.data_centers_within(user_city, max_km);
    let mut countries: Vec<String> = Vec::new();
    for (_, country, _) in &near {
        if !countries.contains(country) && country != "Pakistan" {
            countries.push(country.clone());
        }
    }
    let in_pakistan = user_city.map(|c| cfg.is_pakistani_city(c)).unwrap_or(true);
    let places = match (countries.is_empty(), in_pakistan) {
        (true, true) => "Pakistan".to_string(),
        (true, false) => "close to you".to_string(),
        (false, true) => format!("{} or Pakistan", countries.join("/")),
        (false, false) => countries.join("/"),
    };
    let note = format!("Within about {} km ({places})", km_text(max_km));
    let physics = near.first().map(|(_, _, km)| round1(physics_min_rtt_ms(*km)));
    Some((note, physics))
}

/// Level for a region ms (good < 60, playable 60–100, bad > 100). Very low pings (1–20 ms) are good.
pub fn level_for_ms(ms: Option<f64>) -> Level {
    match ms {
        None => Level::Info,
        Some(v) if v < 60.0 => Level::Good,
        Some(v) if v <= 100.0 => Level::Okay,
        Some(_) => Level::Bad,
    }
}

/// The latest game reading for a region: (ms, at).
pub fn latest_game_reading(readings: &[GamePingReading], id: RegionId) -> Option<(f64, String)> {
    readings
        .iter()
        .filter_map(|r| r.regions.iter().find(|g| g.region_id == id).and_then(|g| g.ms).map(|ms| (ms, r.at.clone())))
        .max_by(|a, b| a.1.cmp(&b.1))
}

/// Build the RegionPing for one region from its measurements (pure).
pub fn build_region_ping(cfg: &NetConfig, region: &RegionConfig, measurements: Vec<TargetMeasurement>, inputs: &RegionInputs) -> RegionPing {
    let user_city = inputs.user_city.as_deref();
    let mut per_target: Vec<LatencyStats> = Vec::new();
    let mut best: Option<(LatencyStats, Option<f64>)> = None;
    for m in measurements {
        let mut stats = m.stats;
        let coords = cfg.city_coords(&m.target.city);
        let (shown, guard) = match coords {
            Some((la, lo)) => physics_for(cfg, user_city, la, lo),
            None => (None, None),
        };
        let invalid = match (stats.min_ms, guard) {
            (Some(min), Some(g)) => min < g * PHYSICS_MARGIN,
            _ => false,
        };
        if invalid {
            stats.label = format!("{} — {ANYCAST_NOTE}", stats.label);
        } else if stats.received > 0 && !is_reference_only(&m.target) {
            let better = match &best {
                None => true,
                Some((b, _)) => stats.median_ms.unwrap_or(f64::INFINITY) < b.median_ms.unwrap_or(f64::INFINITY),
            };
            if better {
                best = Some((stats.clone(), shown));
            }
        }
        per_target.push(stats);
    }
    let region_physics = physics_for(cfg, user_city, region.lat, region.lon).0;
    let (estimate, physics_min_ms) = match best {
        Some((s, p)) => (Some(s), p.or(region_physics)),
        None => (None, region_physics),
    };
    let mut physics_min_ms = physics_min_ms;
    let est_ms = estimate.as_ref().and_then(|e| e.median_ms);
    // Offsets may be negative (the game shows less than our TCP estimate); never below 1 ms.
    let calibrated_ms = match (est_ms, inputs.calibration.get(&region.id)) {
        (Some(e), Some(off)) if off.is_finite() => Some(round1((e + off).max(MIN_CALIBRATED_MS))),
        _ => None,
    };
    let game = latest_game_reading(&inputs.game_readings, region.id);
    let mut likely_city = region.likely_city.clone();
    // The game's own number is real. If it is below the physics minimum for the city we assumed
    // (e.g. 14 ms "Middle East" from Karachi vs ≈ 21 ms to Riyadh), the servers are closer.
    if let Some((gms, _)) = &game {
        let assumed_min = physics_for(cfg, user_city, region.lat, region.lon).1;
        if let Some(min) = assumed_min {
            if *gms < min {
                if let Some((note, phys)) = closer_than_assumed(cfg, user_city, *gms) {
                    likely_city = Some(note);
                    physics_min_ms = phys;
                }
            }
        }
    }
    let effective = calibrated_ms.or(est_ms).or(game.as_ref().map(|g| g.0));
    RegionPing {
        region_id: region.id,
        name: region.name.clone(),
        likely_city,
        estimate,
        per_target,
        calibrated_ms,
        game_ms: game.as_ref().map(|g| g.0),
        game_ms_at: game.map(|g| g.1),
        community_median_ms: inputs.community.get(&region.id).copied(),
        physics_min_ms,
        level: level_for_ms(effective),
    }
}

/// The number the rest of the app judges a region by: calibrated estimate, else raw estimate,
/// else the last game reading.
pub fn effective_ms(r: &RegionPing) -> Option<f64> {
    r.calibrated_ms.or_else(|| r.estimate.as_ref().and_then(|e| e.median_ms)).or(r.game_ms)
}

/// Physics minimum between two named places (used for reports).
pub fn physics_between(cfg: &NetConfig, a: &str, b: &str) -> Option<f64> {
    let (la, lo) = cfg.city_coords(a)?;
    let (lb, lob) = cfg.city_coords(b)?;
    Some(round1(physics_min_rtt_ms(haversine_km(la, lo, lb, lob))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stats::compute;
    use mrtypes::GameRegionReading;

    fn stats(host: &str, ms: f64) -> LatencyStats {
        let s: Vec<Option<f64>> = (0..15).map(|i| Some(ms + (i % 3) as f64)).collect();
        compute(&s, &StatsMeta::new(host, host, ProbeMethod::Tcp, 150.0))
    }

    fn target(provider: &str, host: &str, city: &str) -> RegionTarget {
        RegionTarget { provider: provider.into(), host: host.into(), port: 443, city: city.into(), note: None, verify: false }
    }

    fn me_region(cfg: &NetConfig) -> RegionConfig {
        cfg.region(RegionId::Me).unwrap().clone()
    }

    #[test]
    fn best_valid_target_is_the_estimate() {
        let cfg = NetConfig::bundled();
        let ms = vec![
            TargetMeasurement { target: target("AWS", "a", "UAE"), addr: None, stats: stats("a", 45.0) },
            TargetMeasurement { target: target("AWS", "b", "UAE"), addr: None, stats: stats("b", 38.0) },
        ];
        let inputs = RegionInputs { user_city: Some("Karachi".into()), ..Default::default() };
        let r = build_region_ping(&cfg, &me_region(&cfg), ms, &inputs);
        assert_eq!(r.estimate.as_ref().unwrap().target, "b");
        assert_eq!(r.per_target.len(), 2);
        assert_eq!(r.level, Level::Good);
        let p = r.physics_min_ms.unwrap();
        assert!((10.0..16.0).contains(&p), "Karachi→Abu Dhabi ≈ 12.5 ms, got {p}");
        assert_eq!(r.name, "Middle East");
    }

    #[test]
    fn anycast_target_is_excluded() {
        let cfg = NetConfig::bundled();
        let ms = vec![
            // "Riyadh" answering in 4 ms from Lahore (physics ≈ 28 ms) is anycast
            TargetMeasurement { target: target("Tencent Cloud", "fast", "Riyadh"), addr: None, stats: stats("fast", 4.0) },
            TargetMeasurement { target: target("AWS", "real", "UAE"), addr: None, stats: stats("real", 70.0) },
        ];
        let inputs = RegionInputs { user_city: Some("Lahore".into()), ..Default::default() };
        let r = build_region_ping(&cfg, &me_region(&cfg), ms, &inputs);
        assert_eq!(r.estimate.as_ref().unwrap().target, "real");
        assert!(r.per_target[0].label.contains(ANYCAST_NOTE));
        assert_eq!(r.level, Level::Okay);
    }

    #[test]
    fn anycast_guard_without_city_uses_closest_pakistani_city() {
        let cfg = NetConfig::bundled();
        let ms = vec![TargetMeasurement { target: target("X", "fast", "Frankfurt"), addr: None, stats: stats("fast", 3.0) }];
        let r = build_region_ping(&cfg, cfg.region(RegionId::Eu).unwrap(), ms, &RegionInputs::default());
        assert!(r.estimate.is_none());
        assert!(r.physics_min_ms.is_none(), "no city chosen → no physics number shown");
        assert_eq!(r.level, Level::Info);
    }

    #[test]
    fn calibration_game_and_community() {
        let cfg = NetConfig::bundled();
        let ms = vec![TargetMeasurement { target: target("AWS", "a", "UAE"), addr: None, stats: stats("a", 50.0) }];
        let mut inputs = RegionInputs { user_city: Some("Karachi".into()), ..Default::default() };
        inputs.calibration.insert(RegionId::Me, 25.0);
        inputs.community.insert(RegionId::Me, 88.0);
        inputs.game_readings = vec![
            GamePingReading { source: "manual".into(), at: "2026-12-20T10:00:00Z".into(), regions: vec![GameRegionReading { region_id: RegionId::Me, ms: Some(90.0), raw_label: "Middle East".into() }], raw_text: None },
            GamePingReading { source: "manual".into(), at: "2026-12-21T10:00:00Z".into(), regions: vec![GameRegionReading { region_id: RegionId::Me, ms: Some(78.0), raw_label: "Middle East".into() }], raw_text: None },
        ];
        let r = build_region_ping(&cfg, &me_region(&cfg), ms, &inputs);
        assert_eq!(r.calibrated_ms, Some(76.0));
        assert_eq!(r.game_ms, Some(78.0));
        assert_eq!(r.game_ms_at.as_deref(), Some("2026-12-21T10:00:00Z"));
        assert_eq!(r.community_median_ms, Some(88.0));
        assert_eq!(r.level, Level::Okay, "judged on the calibrated 76 ms");
        assert_eq!(effective_ms(&r), Some(76.0));
    }

    #[test]
    fn unreachable_targets_give_info_level() {
        let cfg = NetConfig::bundled();
        let mut dead = LatencyStats::empty("x", "x", ProbeMethod::Tcp);
        dead.sent = 10;
        dead.loss_pct = 100.0;
        let ms = vec![TargetMeasurement { target: target("AWS", "x", "UAE"), addr: None, stats: dead }];
        let r = build_region_ping(&cfg, &me_region(&cfg), ms, &RegionInputs::default());
        assert!(r.estimate.is_none());
        assert_eq!(r.level, Level::Info);
    }

    #[test]
    fn reference_targets_never_become_the_estimate() {
        let cfg = NetConfig::bundled();
        let mut mumbai = target("AWS", "mumbai", "Mumbai");
        mumbai.note = Some("extra reference, not a game region city".into());
        assert!(is_reference_only(&mumbai));
        let ms = vec![
            TargetMeasurement { target: target("AWS", "sg", "Singapore"), addr: None, stats: stats("sg", 100.0) },
            TargetMeasurement { target: mumbai, addr: None, stats: stats("mumbai", 55.0) },
        ];
        let r = build_region_ping(&cfg, cfg.region(RegionId::Asia).unwrap(), ms, &RegionInputs { user_city: Some("Islamabad".into()), ..Default::default() });
        assert_eq!(r.estimate.as_ref().unwrap().target, "sg");
        assert_eq!(r.per_target.len(), 2);
        assert_eq!(r.level, Level::Bad);
        assert!(!is_reference_only(&target("AWS", "x", "UAE")));
    }

    #[test]
    fn game_reading_below_physics_moves_the_likely_city() {
        let cfg = NetConfig::bundled();
        let ms = vec![TargetMeasurement { target: target("AWS", "a", "UAE"), addr: None, stats: stats("a", 34.0) }];
        let mut inputs = RegionInputs { user_city: Some("Karachi".into()), ..Default::default() };
        inputs.game_readings = vec![GamePingReading {
            source: "ocr-file".into(),
            at: "2026-12-21T10:00:00Z".into(),
            regions: vec![GameRegionReading { region_id: RegionId::Me, ms: Some(14.0), raw_label: "Middle East".into() }],
            raw_text: None,
        }];
        // calibration from that reading is negative: 14 - 35 = -21
        inputs.calibration.insert(RegionId::Me, -21.0);
        let r = build_region_ping(&cfg, &me_region(&cfg), ms, &inputs);
        let note = r.likely_city.clone().unwrap();
        assert!(note.starts_with("Within about 1,400 km ("), "{note}");
        assert!(note.contains("UAE") && note.contains("Oman") && note.ends_with("or Pakistan)"), "{note}");
        assert!(!note.contains("Saudi"), "{note}");
        // physics now from the nearest data center inside 1,400 km (Muscat ≈ 8.8 ms), not Riyadh (≈ 20.5)
        let p = r.physics_min_ms.unwrap();
        assert!(p < 14.0, "{p}");
        assert_eq!(r.game_ms, Some(14.0));
        assert_eq!(r.calibrated_ms, Some(14.0));
        assert_eq!(r.level, Level::Good, "14 ms is good, not an error");
        assert_eq!(effective_ms(&r), Some(14.0));
    }

    #[test]
    fn game_reading_above_physics_keeps_the_config_city() {
        let cfg = NetConfig::bundled();
        let ms = vec![TargetMeasurement { target: target("AWS", "a", "UAE"), addr: None, stats: stats("a", 34.0) }];
        let mut inputs = RegionInputs { user_city: Some("Karachi".into()), ..Default::default() };
        inputs.game_readings = vec![GamePingReading { source: "manual".into(), at: "x".into(), regions: vec![GameRegionReading { region_id: RegionId::Me, ms: Some(45.0), raw_label: "ME".into() }], raw_text: None }];
        let r = build_region_ping(&cfg, &me_region(&cfg), ms, &inputs);
        assert_eq!(r.likely_city, me_region(&cfg).likely_city);
    }

    #[test]
    fn closer_than_assumed_notes() {
        let cfg = NetConfig::bundled();
        let (note, phys) = closer_than_assumed(&cfg, Some("Karachi"), 4.0).unwrap();
        assert_eq!(note, "Within about 400 km (Pakistan)");
        // a data center listed in the user's own city gives 0 ms; none within reach gives None
        assert!(phys.map(|p| p <= 4.0).unwrap_or(true), "{phys:?}");
        let (note, phys) = closer_than_assumed(&cfg, Some("Gilgit"), 2.0).unwrap();
        assert_eq!(note, "Within about 200 km (Pakistan)");
        assert_eq!(phys, None, "no known data center within 200 km of Gilgit");
        let (note, _) = closer_than_assumed(&cfg, None, 14.0).unwrap();
        assert!(note.starts_with("Within about 1,400 km"), "{note}");
        assert!(closer_than_assumed(&cfg, Some("Other country"), 14.0).is_none());
        assert_eq!(km_text(1385.0), "1,400");
        assert_eq!(km_text(12.0), "100");
        assert_eq!(km_text(23456.0), "23,500");
    }

    #[test]
    fn negative_calibration_is_clamped_at_one_ms() {
        let cfg = NetConfig::bundled();
        let ms = vec![TargetMeasurement { target: target("AWS", "a", "UAE"), addr: None, stats: stats("a", 30.0) }];
        let mut inputs = RegionInputs { user_city: Some("Karachi".into()), ..Default::default() };
        inputs.calibration.insert(RegionId::Me, -80.0);
        let r = build_region_ping(&cfg, &me_region(&cfg), ms.clone(), &inputs);
        assert_eq!(r.calibrated_ms, Some(MIN_CALIBRATED_MS));
        assert_eq!(r.level, Level::Good);
        inputs.calibration.insert(RegionId::Me, f64::NAN);
        assert_eq!(build_region_ping(&cfg, &me_region(&cfg), ms, &inputs).calibrated_ms, None, "a broken offset is ignored");
    }

    #[test]
    fn levels() {
        assert_eq!(level_for_ms(Some(1.0)), Level::Good);
        assert_eq!(level_for_ms(Some(14.0)), Level::Good);
        assert_eq!(level_for_ms(Some(20.0)), Level::Good);
        assert_eq!(level_for_ms(Some(59.9)), Level::Good);
        assert_eq!(level_for_ms(Some(60.0)), Level::Okay);
        assert_eq!(level_for_ms(Some(100.0)), Level::Okay);
        assert_eq!(level_for_ms(Some(100.1)), Level::Bad);
        assert_eq!(level_for_ms(None), Level::Info);
    }

    #[test]
    fn physics_between_cities() {
        let cfg = NetConfig::bundled();
        let p = physics_between(&cfg, "Karachi", "Singapore").unwrap();
        assert!((45.0..50.0).contains(&p), "{p}");
        assert!(physics_between(&cfg, "Karachi", "Nowhere").is_none());
    }
}
