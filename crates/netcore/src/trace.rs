//! TTL traceroute with per-hop statistics, plain-language zones, problem-hop and detour detection.
//!
//! 1. Discovery: `probes_per_ttl` rounds; each round sends one ICMP echo per TTL (1..=max_hops),
//!    3 ms apart, rounds 300 ms apart (keeps routers' ICMP rate limits from faking loss).
//! 2. Hops are emitted as soon as discovery ends (basic labels), then enriched with ASN / owner /
//!    city (backend → RIPEstat) and PTR names, and measured with `stats_probes` more TTL-limited
//!    probes each (MTR style), then emitted again with final data. The UI keys hops by `ttl`.
//! 3. Pure analysis: zones/labels, loss that carries forward, where delay starts, the problem hop
//!    and detours (hop locations checked against physics so wrong geolocation is ignored).

use crate::config::NetConfig;
use crate::ipinfo::IpMeta;
use crate::probe::{run_series, EchoKind, IcmpPinger, Probe, ProbePlan};
use crate::stats::{compute, StatsMeta};
use crate::util::{haversine_km, is_cgnat_range, is_non_public_v4, is_rfc1918, now_iso, round1};
use crate::EngineEvent;
use mrtypes::{AppError, Detour, Hop, LatencyStats, ProbeMethod, RouteTrace, Zone};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

/// Trace tuning.
#[derive(Debug, Clone, Copy)]
pub struct TraceOptions {
    pub max_hops: u8,
    pub probes_per_ttl: u8,
    pub timeout: Duration,
    /// Extra TTL-limited probes per hop for its statistics.
    pub stats_probes: u32,
    pub stats_interval_ms: u64,
}

impl Default for TraceOptions {
    fn default() -> Self {
        Self { max_hops: 30, probes_per_ttl: 3, timeout: Duration::from_millis(2000), stats_probes: 12, stats_interval_ms: 100 }
    }
}

/// Facts the analysis needs about the user and the target.
#[derive(Debug, Clone, Default)]
pub struct TraceContext {
    pub user_city: Option<String>,
    pub isp_asns: Vec<u32>,
    pub isp_brand: Option<String>,
    pub target_label: String,
    /// City of the target when known from config (e.g. "Riyadh").
    pub target_city: Option<String>,
    /// The target is a game region / server (labels say "Game data center"), not any host.
    pub game_target: bool,
}

/// One TTL's discovery answers.
#[derive(Debug, Clone, Default)]
struct TtlResult {
    answers: Vec<Option<(EchoKind, Ipv4Addr, f64)>>,
}

impl TtlResult {
    fn main_ip(&self) -> Option<Ipv4Addr> {
        let mut counts: HashMap<Ipv4Addr, usize> = HashMap::new();
        for (_, ip, _) in self.answers.iter().flatten() {
            *counts.entry(*ip).or_default() += 1;
        }
        counts.into_iter().max_by_key(|(_, c)| *c).map(|(ip, _)| ip)
    }
    fn reached(&self) -> bool {
        self.answers.iter().flatten().any(|(k, _, _)| *k == EchoKind::Reply)
    }
    fn samples(&self) -> Vec<Option<f64>> {
        self.answers.iter().map(|a| a.map(|(_, _, rtt)| rtt)).collect()
    }
}

/// Everything trace needs from the engine.
pub(crate) struct TraceDeps<'a> {
    pub pinger: IcmpPinger,
    pub shared: &'a crate::Shared,
    pub config: Arc<NetConfig>,
}

pub(crate) async fn trace(
    deps: TraceDeps<'_>,
    dst: Ipv4Addr,
    ctx: &TraceContext,
    opts: TraceOptions,
    tx: Option<&UnboundedSender<EngineEvent>>,
    cancel: &CancellationToken,
) -> Result<RouteTrace, AppError> {
    let started_at = now_iso();
    let ttls = discover(&deps.pinger, dst, opts, cancel).await;
    if cancel.is_cancelled() {
        return Err(AppError::new("cancelled", "Route check cancelled"));
    }
    // Keep hops up to the destination, or up to the last answering TTL.
    let reached_ttl = ttls.iter().position(|t| t.reached()).map(|i| i + 1);
    let last = reached_ttl.unwrap_or_else(|| ttls.iter().rposition(|t| t.main_ip().is_some()).map(|i| i + 1).unwrap_or(0));
    let ttls: Vec<TtlResult> = ttls.into_iter().take(last).collect();

    let basic: Vec<BasicHop> = ttls
        .iter()
        .enumerate()
        .map(|(i, t)| {
            let samples = t.samples();
            BasicHop { ttl: i as u32 + 1, ip: t.main_ip(), meta: None, host: None, samples }
        })
        .collect();
    let target_ip = IpAddr::V4(dst);
    // First emission: positional labels only.
    if let Some(tx) = tx {
        for h in build_hops(&basic, ctx, &deps.config, target_ip, None).0 {
            let _ = tx.send(EngineEvent::Hop(h));
        }
    }

    // Enrichment and per-hop statistics in parallel.
    let ips: Vec<IpAddr> = basic.iter().filter_map(|h| h.ip.map(IpAddr::V4)).chain(std::iter::once(target_ip)).collect();
    let lookup = deps.shared.ipinfo.lookup(&deps.shared.api, &deps.shared.http, &deps.config, &ips);
    let ptr = reverse_names(&basic);
    let hop_stats = hop_series(&deps.pinger, dst, basic.len(), opts, cancel);
    let (meta, names, extra) = tokio::join!(lookup, ptr, hop_stats);
    if cancel.is_cancelled() {
        return Err(AppError::new("cancelled", "Route check cancelled"));
    }
    let mut enriched = basic;
    for (i, h) in enriched.iter_mut().enumerate() {
        if let Some(ip) = h.ip {
            h.meta = meta.get(&IpAddr::V4(ip)).cloned();
            h.host = names.get(&ip).cloned();
        }
        if let Some(more) = extra.get(i) {
            h.samples.extend_from_slice(more);
        }
    }
    let target_meta = meta.get(&target_ip).cloned();
    let (hops, _) = build_hops(&enriched, ctx, &deps.config, target_ip, target_meta.as_ref());
    let hops = analyse(hops, ctx, &deps.config, target_meta.as_ref());
    if let Some(tx) = tx {
        for h in &hops {
            let _ = tx.send(EngineEvent::Hop(h.clone()));
        }
    }
    let problem_hop = problem_hop(&hops, ctx, &deps.config, target_meta.as_ref());
    let detour = detect_detour(&hops, ctx, &deps.config, target_meta.as_ref());
    Ok(RouteTrace {
        target: dst.to_string(),
        target_label: ctx.target_label.clone(),
        hops,
        reached: reached_ttl.is_some(),
        problem_hop,
        detour,
        started_at,
    })
}

async fn discover(pinger: &IcmpPinger, dst: Ipv4Addr, opts: TraceOptions, cancel: &CancellationToken) -> Vec<TtlResult> {
    let max = opts.max_hops.clamp(1, 64);
    let rounds = opts.probes_per_ttl.clamp(1, 5);
    let reached = Arc::new(AtomicU8::new(u8::MAX));
    let mut futs = Vec::new();
    for round in 0..rounds {
        for ttl in 1..=max {
            let pinger = pinger.clone();
            let reached = reached.clone();
            let delay = Duration::from_millis(round as u64 * 300 + (ttl as u64 - 1) * 3);
            let timeout = opts.timeout;
            futs.push(async move {
                tokio::time::sleep(delay).await;
                if ttl > reached.load(Ordering::Relaxed) {
                    return (ttl, round, None, true);
                }
                let r = pinger.echo(dst, Some(ttl), timeout).await.ok().flatten();
                if let Some(e) = &r {
                    if e.kind == EchoKind::Reply {
                        reached.fetch_min(ttl, Ordering::Relaxed);
                    }
                }
                (ttl, round, r.map(|e| (e.kind, e.from, e.rtt_ms)), false)
            });
        }
    }
    let all = tokio::select! {
        r = futures::future::join_all(futs) => r,
        _ = cancel.cancelled() => return vec![],
    };
    let mut out: Vec<TtlResult> = (0..max).map(|_| TtlResult::default()).collect();
    for (ttl, _round, ans, skipped) in all {
        if !skipped {
            out[ttl as usize - 1].answers.push(ans);
        }
    }
    out
}

/// More TTL-limited probes for each hop (index = ttl - 1).
async fn hop_series(pinger: &IcmpPinger, dst: Ipv4Addr, hops: usize, opts: TraceOptions, cancel: &CancellationToken) -> Vec<Vec<Option<f64>>> {
    if opts.stats_probes == 0 || hops == 0 {
        return vec![vec![]; hops];
    }
    let plan = ProbePlan::new(opts.stats_probes, opts.stats_interval_ms, opts.timeout.as_millis() as u64);
    let futs = (0..hops).map(|i| {
        let probe = Probe::Icmp { pinger: pinger.clone(), dst, ttl: Some(i as u8 + 1) };
        async move {
            tokio::time::sleep(Duration::from_millis(i as u64 * 4)).await;
            let mut samples = vec![None; plan.count as usize];
            let meta = StatsMeta::new(&dst.to_string(), "", ProbeMethod::Icmp, plan.interval.as_millis() as f64);
            let _ = run_series(&probe, plan, meta, cancel, |idx, _, r| {
                if let Some(s) = samples.get_mut(idx) {
                    *s = r;
                }
            })
            .await;
            samples
        }
    });
    futures::future::join_all(futs).await
}

async fn reverse_names(hops: &[BasicHop]) -> HashMap<Ipv4Addr, String> {
    let servers = crate::link::dns_servers().await;
    let Some(server) = servers.into_iter().find(|s| s.is_ipv4()) else { return HashMap::new() };
    let futs = hops.iter().filter_map(|h| h.ip).map(|ip| async move { (ip, crate::netinfo::dns::reverse_lookup(server, IpAddr::V4(ip), Duration::from_millis(1500)).await) });
    futures::future::join_all(futs).await.into_iter().filter_map(|(ip, n)| n.map(|n| (ip, n))).collect()
}

/// Hop before zone analysis.
#[derive(Debug, Clone, Default)]
pub struct BasicHop {
    pub ttl: u32,
    pub ip: Option<Ipv4Addr>,
    pub meta: Option<IpMeta>,
    pub host: Option<String>,
    pub samples: Vec<Option<f64>>,
}

/// Zones and labels (pure). Returns hops plus the index of the first hop inside the target network.
pub fn build_hops(basic: &[BasicHop], ctx: &TraceContext, cfg: &NetConfig, target: IpAddr, target_meta: Option<&IpMeta>) -> (Vec<Hop>, Option<usize>) {
    let isp_label = ctx.isp_brand.as_ref().map(|b| format!("{b} network")).unwrap_or_else(|| "Your ISP's network".to_string());
    let target_asn = target_meta.and_then(|m| m.asn);
    let mut hops = Vec::with_capacity(basic.len());
    let mut prev_zone = Zone::Router;
    let mut first_target_hop = None;
    for (i, b) in basic.iter().enumerate() {
        let (zone, label) = match b.ip {
            None => (if i == 0 { Zone::Router } else if prev_zone == Zone::Router { Zone::Isp } else { prev_zone }, "No reply (normal)".to_string()),
            Some(ip) => {
                let meta = b.meta.as_ref();
                let asn = meta.and_then(|m| m.asn);
                if IpAddr::V4(ip) == target {
                    (Zone::Server, ctx.target_label_or_default())
                } else if b.ttl == 1 && is_non_public_v4(ip) {
                    (Zone::Router, "Your router".to_string())
                } else if is_rfc1918(ip) || is_cgnat_range(ip) || is_non_public_v4(ip) {
                    (Zone::Isp, "Your ISP's local network".to_string())
                } else if asn.is_some() && ctx.isp_asns.contains(&asn.unwrap_or(0)) {
                    (Zone::Isp, isp_label.clone())
                } else if asn.is_some() && asn == target_asn {
                    (Zone::Server, ctx.target_network_label())
                } else if let Some(a) = asn {
                    if cfg.isp_by_asn(a).is_some() || meta.and_then(|m| m.country.as_deref()) == Some("PK") {
                        (Zone::Isp, "ISP backbone".to_string())
                    } else {
                        (Zone::International, "International link".to_string())
                    }
                } else if b.ttl == 1 {
                    // A public address at hop 1: the PC talks straight to the ISP.
                    (Zone::Isp, isp_label.clone())
                } else {
                    // Unknown owner (offline): stay in the zone we were in.
                    let z = if prev_zone == Zone::Router { Zone::Isp } else { prev_zone };
                    let l = match z {
                        Zone::Isp => isp_label.clone(),
                        Zone::Server => ctx.target_network_label(),
                        _ => "International link".to_string(),
                    };
                    (z, l)
                }
            }
        };
        if zone == Zone::Server && first_target_hop.is_none() {
            first_target_hop = Some(i);
        }
        prev_zone = zone;
        let ip_s = b.ip.map(|i| i.to_string());
        let meta = StatsMeta {
            target: ip_s.clone().unwrap_or_default(),
            label: label.clone(),
            method: ProbeMethod::Icmp,
            started_at: now_iso(),
            duration_ms: 0,
            interval_ms: 100.0,
        };
        let stats: LatencyStats = compute(&b.samples, &meta);
        hops.push(Hop {
            ttl: b.ttl,
            ip: ip_s,
            host: b.host.clone(),
            asn: b.meta.as_ref().and_then(|m| m.asn),
            asn_name: b.meta.as_ref().and_then(|m| m.owner.clone().or_else(|| m.as_name.clone())),
            city: b.meta.as_ref().and_then(|m| m.city.clone()),
            country: b.meta.as_ref().and_then(|m| m.country.clone()),
            zone,
            label,
            stats,
            loss_carries_forward: false,
            delay_starts_here: false,
        });
    }
    (hops, first_target_hop)
}

impl TraceContext {
    fn target_network_label(&self) -> String {
        if self.game_target { "Game data center" } else { "Destination network" }.to_string()
    }

    fn target_label_or_default(&self) -> String {
        let base = if self.game_target { "Game data center" } else { "Destination" };
        if self.target_label.is_empty() {
            base.into()
        } else {
            format!("{base} ({})", self.target_label)
        }
    }
}

/// Minimum loss (%) for a hop to count as losing packets.
const LOSS_MIN_PCT: f64 = 1.0;
/// Minimum jump (ms) between consecutive hops to call it "delay starts here".
const DELAY_JUMP_MIN_MS: f64 = 10.0;
/// Unexplained extra delay (ms) beyond physics before a hop is the problem hop.
const PROBLEM_EXCESS_MS: f64 = 25.0;

fn responding(h: &Hop) -> bool {
    h.ip.is_some() && h.stats.received > 0
}

/// Fill `loss_carries_forward` and `delay_starts_here` (pure).
pub fn analyse(mut hops: Vec<Hop>, _ctx: &TraceContext, _cfg: &NetConfig, _target_meta: Option<&IpMeta>) -> Vec<Hop> {
    let n = hops.len();
    for i in 0..n {
        if !responding(&hops[i]) {
            continue;
        }
        let loss = hops[i].stats.loss_pct;
        // (loss %, median) of every later hop that answers
        let later: Vec<(f64, Option<f64>)> = hops[i + 1..].iter().filter(|h| responding(h)).map(|h| (h.stats.loss_pct, h.stats.median_ms)).collect();
        hops[i].loss_carries_forward = loss >= LOSS_MIN_PCT && later.iter().all(|(l, _)| *l >= loss * 0.5) && later.last().map(|(l, _)| *l >= LOSS_MIN_PCT).unwrap_or(true);
        let Some(med) = hops[i].stats.median_ms else { continue };
        let prev = hops[..i].iter().rev().find(|h| responding(h)).and_then(|h| h.stats.median_ms).unwrap_or(0.0);
        let jump = med - prev;
        let significant = jump >= DELAY_JUMP_MIN_MS.max(prev * 0.25);
        let tolerance = (jump * 0.25).max(3.0);
        let persists = later.iter().filter_map(|(_, m)| *m).all(|m| m >= med - tolerance);
        hops[i].delay_starts_here = significant && persists;
    }
    hops
}

fn hop_coords(h: &Hop, cfg: &NetConfig, meta_coords: Option<(f64, f64)>) -> Option<(f64, f64)> {
    meta_coords.or_else(|| h.city.as_deref().and_then(|c| cfg.city_coords(c)))
}

fn target_coords(ctx: &TraceContext, cfg: &NetConfig, target_meta: Option<&IpMeta>) -> Option<(f64, f64)> {
    ctx.target_city
        .as_deref()
        .and_then(|c| cfg.city_coords(c))
        .or_else(|| target_meta.and_then(|m| match (m.lat, m.lon) {
            (Some(a), Some(b)) => Some((a, b)),
            _ => m.city.as_deref().and_then(|c| cfg.city_coords(c)),
        }))
}

/// First TTL where real trouble starts: loss that carries to the end, or a delay jump that
/// persists and is ≥ 25 ms more than the distance explains.
pub fn problem_hop(hops: &[Hop], ctx: &TraceContext, cfg: &NetConfig, target_meta: Option<&IpMeta>) -> Option<u32> {
    let user = ctx.user_city.as_deref().and_then(|c| cfg.city_coords(c));
    let target = target_coords(ctx, cfg, target_meta);
    let total_physics = match (user, target) {
        (Some(u), Some(t)) => Some(haversine_km(u.0, u.1, t.0, t.1) / 100.0),
        _ => None,
    };
    let mut prev_coords = user;
    let mut prev_median = 0.0;
    for h in hops {
        if !responding(h) {
            continue;
        }
        let coords = hop_coords(h, cfg, None);
        if h.loss_carries_forward && h.stats.loss_pct >= LOSS_MIN_PCT {
            return Some(h.ttl);
        }
        if h.delay_starts_here {
            let med = h.stats.median_ms.unwrap_or(0.0);
            let jump = med - prev_median;
            let expected = match (prev_coords, coords) {
                (Some(p), Some(c)) => haversine_km(p.0, p.1, c.0, c.1) / 100.0 * 1.5 + 5.0,
                _ => match h.zone {
                    Zone::Router | Zone::Isp | Zone::Phone | Zone::Wifi | Zone::Pc => 10.0,
                    Zone::International | Zone::Server => match total_physics {
                        Some(p) => (p * 1.6 + 10.0 - prev_median).max(10.0),
                        None => f64::INFINITY,
                    },
                },
            };
            if jump - expected >= PROBLEM_EXCESS_MS {
                return Some(h.ttl);
            }
        }
        if let Some(m) = h.stats.median_ms {
            prev_median = m;
        }
        if coords.is_some() {
            prev_coords = coords;
        }
    }
    None
}

/// A hop far off the straight line between the user and the target (≥ 25 ms of extra physics
/// distance), whose location is believable from its own RTT.
pub fn detect_detour(hops: &[Hop], ctx: &TraceContext, cfg: &NetConfig, target_meta: Option<&IpMeta>) -> Option<Detour> {
    let user = ctx.user_city.as_deref().and_then(|c| cfg.city_coords(c))?;
    let target = target_coords(ctx, cfg, target_meta)?;
    let direct = haversine_km(user.0, user.1, target.0, target.1);
    let mut best: Option<(String, f64)> = None;
    for h in hops {
        if !responding(h) || h.zone == Zone::Router {
            continue;
        }
        let Some(c) = hop_coords(h, cfg, None) else { continue };
        let to_hop = haversine_km(user.0, user.1, c.0, c.1);
        // Physics check: a hop cannot answer faster than light allows from where it claims to be.
        let min_rtt = h.stats.min_ms.unwrap_or(0.0);
        if min_rtt + 2.0 < to_hop / 100.0 * 0.9 {
            continue;
        }
        let extra_km = to_hop + haversine_km(c.0, c.1, target.0, target.1) - direct;
        let extra_ms = extra_km / 100.0;
        if extra_ms >= 25.0 && best.as_ref().map(|(_, e)| extra_ms > *e).unwrap_or(true) {
            let via = match (&h.city, &h.country) {
                (Some(city), Some(cc)) => format!("{city}, {cc}"),
                (Some(city), None) => city.clone(),
                _ => continue,
            };
            best = Some((via, extra_ms));
        }
    }
    best.map(|(via, extra)| Detour { via, extra_ms: round1(extra) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hop(ttl: u32, ip: Option<&str>, samples: Vec<Option<f64>>, city: Option<&str>, country: Option<&str>, asn: Option<u32>) -> BasicHop {
        BasicHop {
            ttl,
            ip: ip.map(|s| s.parse().unwrap()),
            meta: asn.map(|a| IpMeta { asn: Some(a), as_name: Some(format!("AS{a}")), owner: None, city: city.map(String::from), country: country.map(String::from), lat: None, lon: None }),
            host: None,
            samples,
        }
    }

    fn flat(ms: f64, n: usize) -> Vec<Option<f64>> {
        (0..n).map(|i| Some(ms + (i % 3) as f64 * 0.3)).collect()
    }

    fn with_loss(ms: f64, n: usize, lost: usize) -> Vec<Option<f64>> {
        (0..n).map(|i| if i < lost { None } else { Some(ms) }).collect()
    }

    fn ctx() -> TraceContext {
        TraceContext { user_city: Some("Karachi".into()), isp_asns: vec![17557], isp_brand: Some("PTCL".into()), target_label: "Riyadh".into(), target_city: Some("Riyadh".into()), game_target: true }
    }

    fn sample_route() -> Vec<BasicHop> {
        vec![
            hop(1, Some("192.168.1.1"), flat(1.0, 15), None, None, None),
            hop(2, Some("10.10.0.1"), flat(6.0, 15), None, None, None),
            hop(3, Some("203.99.1.1"), flat(8.0, 15), Some("Karachi"), Some("PK"), Some(17557)),
            hop(4, None, vec![None; 15], None, None, None),
            hop(5, Some("80.1.1.1"), flat(40.0, 15), Some("Fujairah"), Some("AE"), Some(6762)),
            hop(6, Some("52.1.1.1"), flat(42.0, 15), Some("Riyadh"), Some("SA"), Some(16509)),
            hop(7, Some("52.1.1.2"), flat(43.0, 15), Some("Riyadh"), Some("SA"), Some(16509)),
        ]
    }

    #[test]
    fn zones_and_labels() {
        let cfg = NetConfig::bundled();
        let target_meta = IpMeta { asn: Some(16509), ..Default::default() };
        let (hops, first_target) = build_hops(&sample_route(), &ctx(), &cfg, "52.1.1.2".parse().unwrap(), Some(&target_meta));
        let z: Vec<Zone> = hops.iter().map(|h| h.zone).collect();
        assert_eq!(z, vec![Zone::Router, Zone::Isp, Zone::Isp, Zone::Isp, Zone::International, Zone::Server, Zone::Server]);
        assert_eq!(hops[0].label, "Your router");
        assert_eq!(hops[1].label, "Your ISP's local network");
        assert_eq!(hops[2].label, "PTCL network");
        assert_eq!(hops[3].label, "No reply (normal)");
        assert_eq!(hops[3].zone, Zone::Isp);
        assert_eq!(hops[4].label, "International link");
        assert_eq!(hops[5].label, "Game data center");
        assert_eq!(hops[6].label, "Game data center (Riyadh)");
        assert_eq!(first_target, Some(5));
        assert_eq!(hops[2].asn, Some(17557));
    }

    #[test]
    fn other_pakistani_asn_is_isp_backbone_and_unknown_inherits() {
        let cfg = NetConfig::bundled();
        let route = vec![
            hop(1, Some("192.168.1.1"), flat(1.0, 10), None, None, None),
            hop(2, Some("39.1.1.1"), flat(5.0, 10), Some("Lahore"), Some("PK"), Some(9541)), // StormFiber as transit
            hop(3, Some("39.1.1.2"), flat(6.0, 10), None, None, None),                       // unknown owner
            hop(4, Some("62.1.1.1"), flat(60.0, 10), None, Some("FR"), Some(5511)),
            hop(5, Some("62.1.1.2"), flat(61.0, 10), None, None, None),
        ];
        let (hops, _) = build_hops(&route, &ctx(), &cfg, "8.8.8.8".parse().unwrap(), None);
        assert_eq!(hops[1].zone, Zone::Isp);
        assert_eq!(hops[1].label, "ISP backbone");
        assert_eq!(hops[2].zone, Zone::Isp);
        assert_eq!(hops[3].zone, Zone::International);
        assert_eq!(hops[4].zone, Zone::International, "unknown owner inherits the previous zone");
    }

    #[test]
    fn public_first_hop_means_no_home_router() {
        let cfg = NetConfig::bundled();
        let route = vec![hop(1, Some("119.1.1.1"), flat(3.0, 10), None, None, None)];
        let (hops, _) = build_hops(&route, &ctx(), &cfg, "1.1.1.1".parse().unwrap(), None);
        assert_eq!(hops[0].zone, Zone::Isp);
    }

    #[test]
    fn rate_limited_middle_hop_is_harmless() {
        let cfg = NetConfig::bundled();
        let mut route = sample_route();
        route[2].samples = with_loss(8.0, 15, 9); // 60 % loss at one hop only
        let (hops, _) = build_hops(&route, &ctx(), &cfg, "52.1.1.2".parse().unwrap(), None);
        let hops = analyse(hops, &ctx(), &cfg, None);
        assert!(!hops[2].loss_carries_forward);
        assert_eq!(problem_hop(&hops, &ctx(), &cfg, None), None);
    }

    #[test]
    fn loss_that_carries_forward_is_the_problem() {
        let cfg = NetConfig::bundled();
        let mut route = sample_route();
        route[4].samples = with_loss(40.0, 15, 3);
        route[5].samples = with_loss(42.0, 15, 3);
        route[6].samples = with_loss(43.0, 15, 2);
        let (hops, _) = build_hops(&route, &ctx(), &cfg, "52.1.1.2".parse().unwrap(), None);
        let hops = analyse(hops, &ctx(), &cfg, None);
        assert!(hops[4].loss_carries_forward);
        assert!(hops[6].loss_carries_forward, "last hop with loss carries to the end");
        assert_eq!(problem_hop(&hops, &ctx(), &cfg, None), Some(5));
    }

    #[test]
    fn delay_jump_explained_by_distance_is_not_a_problem() {
        let cfg = NetConfig::bundled();
        let (hops, _) = build_hops(&sample_route(), &ctx(), &cfg, "52.1.1.2".parse().unwrap(), None);
        let hops = analyse(hops, &ctx(), &cfg, None);
        // 8 -> 40 ms between Karachi and Fujairah (~1,000 km, 10 ms physics x1.5 + 5 = 20 ms expected)
        assert!(hops[4].delay_starts_here);
        assert!(!hops[5].delay_starts_here);
        assert_eq!(problem_hop(&hops, &ctx(), &cfg, None), None, "32 ms jump - 20 ms expected < 25 ms");
    }

    #[test]
    fn unexplained_delay_is_the_problem_hop() {
        let cfg = NetConfig::bundled();
        let mut route = sample_route();
        route[2].samples = flat(70.0, 15); // ISP hop in Karachi suddenly +62 ms
        route[4].samples = flat(100.0, 15);
        route[5].samples = flat(102.0, 15);
        route[6].samples = flat(103.0, 15);
        let (hops, _) = build_hops(&route, &ctx(), &cfg, "52.1.1.2".parse().unwrap(), None);
        let hops = analyse(hops, &ctx(), &cfg, None);
        assert!(hops[2].delay_starts_here);
        assert_eq!(problem_hop(&hops, &ctx(), &cfg, None), Some(3));
    }

    #[test]
    fn temporary_spike_at_one_hop_does_not_start_delay() {
        let cfg = NetConfig::bundled();
        let mut route = sample_route();
        route[2].samples = flat(60.0, 15); // slow ICMP generation on one router only
        let (hops, _) = build_hops(&route, &ctx(), &cfg, "52.1.1.2".parse().unwrap(), None);
        let hops = analyse(hops, &ctx(), &cfg, None);
        assert!(!hops[2].delay_starts_here, "later hops are faster, so the delay did not persist");
    }

    #[test]
    fn detour_via_marseille() {
        let cfg = NetConfig::bundled();
        let route = vec![
            hop(1, Some("192.168.1.1"), flat(1.0, 10), None, None, None),
            hop(2, Some("203.99.1.1"), flat(8.0, 10), Some("Karachi"), Some("PK"), Some(17557)),
            hop(3, Some("62.1.1.1"), flat(120.0, 10), Some("Marseille"), Some("FR"), Some(5511)),
            hop(4, Some("52.1.1.2"), flat(170.0, 10), Some("Riyadh"), Some("SA"), Some(16509)),
        ];
        let (hops, _) = build_hops(&route, &ctx(), &cfg, "52.1.1.2".parse().unwrap(), None);
        let d = detect_detour(&hops, &ctx(), &cfg, None).expect("detour");
        assert_eq!(d.via, "Marseille, FR");
        assert!(d.extra_ms > 50.0, "{d:?}");
    }

    #[test]
    fn impossible_geolocation_is_ignored() {
        let cfg = NetConfig::bundled();
        let route = vec![
            hop(1, Some("192.168.1.1"), flat(1.0, 10), None, None, None),
            // claims Virginia but answers in 9 ms from Karachi: physically impossible
            hop(2, Some("20.1.1.1"), flat(9.0, 10), Some("Virginia"), Some("US"), Some(8075)),
            hop(3, Some("52.1.1.2"), flat(30.0, 10), Some("Riyadh"), Some("SA"), Some(16509)),
        ];
        let (hops, _) = build_hops(&route, &ctx(), &cfg, "52.1.1.2".parse().unwrap(), None);
        assert!(detect_detour(&hops, &ctx(), &cfg, None).is_none());
    }

    #[test]
    fn no_detour_without_cities() {
        let cfg = NetConfig::bundled();
        let (hops, _) = build_hops(&sample_route(), &TraceContext::default(), &cfg, "52.1.1.2".parse().unwrap(), None);
        assert!(detect_detour(&hops, &TraceContext::default(), &cfg, None).is_none());
    }

    #[test]
    fn ttl_result_helpers() {
        let t = TtlResult {
            answers: vec![
                Some((EchoKind::TtlExceeded, "10.0.0.1".parse().unwrap(), 5.0)),
                None,
                Some((EchoKind::TtlExceeded, "10.0.0.1".parse().unwrap(), 6.0)),
                Some((EchoKind::TtlExceeded, "10.0.0.2".parse().unwrap(), 6.0)),
            ],
        };
        assert_eq!(t.main_ip(), Some("10.0.0.1".parse().unwrap()));
        assert!(!t.reached());
        assert_eq!(t.samples(), vec![Some(5.0), None, Some(6.0), Some(6.0)]);
    }
}
