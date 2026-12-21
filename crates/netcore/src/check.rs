//! The Pre-Match Check: runs every stage in order with progress events, live samples, a time
//! limit per stage (a failed stage leaves its field `null` and the check goes on) and
//! cancellation that takes effect immediately. Then issues, score, verdict and zones.

use crate::api::{ResultRegion, ResultSummary};
use crate::config::NetConfig;
use crate::probe::{run_series, IcmpPinger, Probe, ProbePlan};
use crate::regions::{build_region_ping, RegionInputs, TargetMeasurement};
use crate::scoring::{evaluate, ScoringExtras};
use crate::stats::StatsMeta;
use crate::trace::{TraceContext, TraceDeps, TraceOptions};
use crate::util::{now_iso, resolve_host};
use crate::{CheckContext, EngineEvent, Shared};
use chrono::{Datelike, Timelike};
use mrtypes::{
    AppError, CheckKind, CheckOptions, CheckProgress, CheckReport, GameServer, Incident, IspInfo, LatencyStats, LiveSample, ProbeMethod, RegionId, RegionPing, ServerPing, StageId, Verdict,
};
use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

/// Aborts a background task when the check ends early (cancel / error).
struct AbortOnDrop<T>(tokio::task::JoinHandle<T>);

impl<T> Drop for AbortOnDrop<T> {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Probe counts per check length. Router probes are kept at 10 per second: some routers police
/// ICMP to themselves and go silent for a while when pinged faster.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CheckPlan {
    pub router_count: u32,
    pub router_interval_ms: u64,
    pub stability_count: u32,
    pub stability_interval_ms: u64,
    pub region_samples: u32,
    pub server_count: u32,
    pub trace_stats_probes: u32,
}

impl CheckPlan {
    pub fn for_kind(kind: CheckKind) -> Self {
        match kind {
            CheckKind::Quick => Self { router_count: 20, router_interval_ms: 100, stability_count: 150, stability_interval_ms: 40, region_samples: 10, server_count: 10, trace_stats_probes: 8 },
            CheckKind::Full => Self { router_count: 50, router_interval_ms: 100, stability_count: 300, stability_interval_ms: 30, region_samples: 15, server_count: 15, trace_stats_probes: 12 },
            CheckKind::Deep => Self { router_count: 100, router_interval_ms: 100, stability_count: 1500, stability_interval_ms: 200, region_samples: 20, server_count: 30, trace_stats_probes: 30 },
        }
    }
}

/// Relative weight of each stage for the overall progress percentage.
fn stage_weight(s: StageId, kind: CheckKind) -> f64 {
    match s {
        StageId::Link => 2.0,
        StageId::Router => 4.0,
        StageId::Stability => match kind {
            CheckKind::Quick => 8.0,
            CheckKind::Full => 12.0,
            CheckKind::Deep => 60.0,
        },
        StageId::Servers => 10.0,
        StageId::Load => 30.0,
        StageId::Route => 15.0,
        StageId::Network => 15.0,
        StageId::Phone => 1.0,
        StageId::Wifi => 5.0,
        StageId::Done => 0.0,
    }
}

fn stage_message(s: StageId, plan: &CheckPlan) -> String {
    match s {
        StageId::Link => "Checking your cable / Wi-Fi link…".into(),
        StageId::Router => "Pinging your router…".into(),
        StageId::Stability => format!("Sending {} test packets…", plan.stability_count),
        StageId::Servers => "Measuring game regions and known servers…".into(),
        StageId::Load => "Testing ping while the internet is busy…".into(),
        StageId::Route => "Tracing the route to the game region…".into(),
        StageId::Network => "Checking NAT, DNS, IPv6, packet size and your ISP…".into(),
        StageId::Phone => "Adding your phone test…".into(),
        StageId::Wifi => "Scanning Wi-Fi…".into(),
        StageId::Done => "Done".into(),
    }
}

/// Stage list for these options.
pub fn stages_for(opts: &CheckOptions, ctx: &CheckContext) -> Vec<StageId> {
    let mut v = vec![StageId::Link, StageId::Router, StageId::Stability, StageId::Servers];
    if opts.include_load {
        v.push(StageId::Load);
    }
    if opts.include_route {
        v.push(StageId::Route);
    }
    v.push(StageId::Network);
    if ctx.phone.is_some() {
        v.push(StageId::Phone);
    }
    if opts.include_wifi && ctx.wifi_provider.is_some() {
        v.push(StageId::Wifi);
    }
    v
}

/// Regions to measure: requested ones, else chosen + me + asia + eu; the chosen region always included.
pub fn regions_to_measure(opts: &CheckOptions, chosen: RegionId) -> Vec<RegionId> {
    let mut v: Vec<RegionId> = if opts.region_ids.is_empty() { vec![chosen, RegionId::Me, RegionId::Asia, RegionId::Eu] } else { opts.region_ids.clone() };
    if !v.contains(&chosen) {
        v.insert(0, chosen);
    }
    let mut out = Vec::new();
    for r in v {
        if !out.contains(&r) {
            out.push(r);
        }
    }
    out
}

/// Does an incident apply to this user?
pub fn incident_matches(inc: &Incident, isp_id: Option<&str>, region: RegionId) -> bool {
    inc.status == "active" && (inc.isps.is_empty() || isp_id.map(|i| inc.isps.iter().any(|x| x == i)).unwrap_or(false)) && (inc.regions.is_empty() || inc.regions.contains(&region))
}

/// Anonymous summary for `/v1/results` (no IPs, no names).
pub fn result_summary(report: &CheckReport, ctx: &CheckContext, app_version: &str) -> ResultSummary {
    let now = chrono::Local::now();
    ResultSummary {
        install_id: ctx.install_id.clone(),
        app_version: app_version.to_string(),
        kind: report.kind,
        isp_asn: report.isp.as_ref().and_then(|i| i.asn),
        isp_id: report.isp.as_ref().and_then(|i| i.id.clone()),
        city: ctx.city.clone(),
        hour: now.hour(),
        weekday: now.weekday().num_days_from_monday(),
        regions: report
            .regions
            .iter()
            .filter_map(|r| {
                let e = r.estimate.as_ref()?;
                Some(ResultRegion { region_id: r.region_id, median_ms: e.median_ms, jitter_ms: e.jitter_ms, loss_pct: Some(e.loss_pct), source: "estimate".into() })
            })
            .collect(),
        bufferbloat_grade: report.bufferbloat.as_ref().map(|b| b.grade.as_str().to_string()),
        score: report.score,
        wired: report.link.kind == "ethernet",
        at: report.finished_at.clone(),
    }
}

struct Progress<'a> {
    tx: &'a UnboundedSender<EngineEvent>,
    check_id: String,
    stages: Vec<StageId>,
    kind: CheckKind,
    plan: CheckPlan,
}

impl Progress<'_> {
    fn emit(&self, stage: StageId) {
        // fold from +0.0: an empty f64 `sum()` is -0.0, which would print as "-0.0 %"
        let total = self.stages.iter().fold(0.0, |a, s| a + stage_weight(*s, self.kind));
        let idx = self.stages.iter().position(|s| *s == stage).unwrap_or(self.stages.len());
        let done = self.stages.iter().take(idx).fold(0.0, |a, s| a + stage_weight(*s, self.kind));
        let pct = if stage == StageId::Done || total <= 0.0 { 100.0 } else { (done / total * 100.0).clamp(0.0, 99.0) };
        let _ = self.tx.send(EngineEvent::Progress(CheckProgress {
            check_id: self.check_id.clone(),
            stage,
            stage_index: idx as u32,
            stage_count: self.stages.len() as u32,
            message: stage_message(stage, &self.plan),
            pct: (pct * 10.0).round() / 10.0,
        }));
    }
}

/// Run one stage under a time limit; `Err` only for cancellation.
async fn stage<T, F: Future<Output = T>>(cancel: &CancellationToken, limit: Duration, fut: F) -> Result<Option<T>, AppError> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(AppError::new("cancelled", "Check cancelled")),
        r = tokio::time::timeout(limit, fut) => Ok(r.ok()),
    }
}

fn sample_sender(tx: &UnboundedSender<EngineEvent>, series: &str, base: Instant) -> impl FnMut(usize, f64, Option<f64>) + Send + 'static {
    let series = series.to_string();
    let tx = tx.clone();
    move |_, _, r| {
        let _ = tx.send(EngineEvent::Sample(LiveSample { series: series.clone(), t: base.elapsed().as_millis() as u64, rtt_ms: r }));
    }
}

/// First answering hop after the router (TTL 2..=6) toward `dst`.
async fn first_isp_hop(pinger: &IcmpPinger, dst: Ipv4Addr, gateway: Option<Ipv4Addr>) -> Option<Ipv4Addr> {
    for _round in 0..2 {
        let futs = (2u8..=6).map(|ttl| {
            let p = pinger.clone();
            async move {
                tokio::time::sleep(Duration::from_millis(ttl as u64 * 5)).await;
                (ttl, p.echo(dst, Some(ttl), Duration::from_millis(1500)).await.ok().flatten())
            }
        });
        let mut res: Vec<_> = futures::future::join_all(futs).await;
        res.sort_by_key(|(t, _)| *t);
        for (_, r) in res {
            if let Some(r) = r {
                if Some(r.from) != gateway && r.from != dst {
                    return Some(r.from);
                }
                if r.from == dst {
                    return None;
                }
            }
        }
    }
    None
}

fn v4(s: Option<&str>) -> Option<Ipv4Addr> {
    s.and_then(|s| s.parse().ok())
}

pub(crate) async fn run_check(shared: Arc<Shared>, opts: CheckOptions, ctx: CheckContext, tx: UnboundedSender<EngineEvent>, cancel: CancellationToken) -> Result<CheckReport, AppError> {
    let started_at = now_iso();
    let base = Instant::now();
    let check_id = uuid::Uuid::new_v4().to_string();
    let plan = CheckPlan::for_kind(opts.kind);
    let stages = stages_for(&opts, &ctx);
    let progress = Progress { tx: &tx, check_id: check_id.clone(), stages: stages.clone(), kind: opts.kind, plan };
    shared.refresh_config_if_stale().await;
    let cfg: Arc<NetConfig> = shared.config();
    let pinger: Option<IcmpPinger> = shared.pinger().ok();
    let chosen = ctx.game_region;

    // ISP detection runs in the background from the start: route labels and the network stage need it.
    let mut isp_task = AbortOnDrop({
        let shared = shared.clone();
        let cfg = cfg.clone();
        let city = ctx.city.clone();
        let ov = ctx.isp_override.clone();
        tokio::spawn(async move { crate::isp::detect(&shared, &cfg, city, ov.as_deref(), None).await })
    });
    let mut isp: Option<IspInfo> = None;

    // ------------------------------------------------------------ link
    progress.emit(StageId::Link);
    let link_snap = stage(&cancel, Duration::from_secs(10), crate::link::snapshot()).await?;
    let (link, start_counters) = match link_snap {
        Some(s) => (s.info, s.counters),
        None => (crate::link::no_link(vec![]), None),
    };
    let gateway = v4(link.gateway.as_deref());

    // ------------------------------------------------------------ router (+ first ISP hop discovery)
    progress.emit(StageId::Router);
    let stab_target = cfg.regions.stability_targets.first().cloned();
    let (stab_host, stab_label) = stab_target.map(|t| (t.host, t.label)).unwrap_or_else(|| ("1.1.1.1".into(), "Cloudflare".into()));
    let stab_ip: Option<Ipv4Addr> = stab_host.parse().ok().or(Some(Ipv4Addr::new(1, 1, 1, 1)));
    let router_fut = async {
        let (Some(p), Some(gw)) = (pinger.clone(), gateway) else { return (None, None, None) };
        let rp = crate::probe::router_probe(&p, gw).await;
        let stats_fut = async {
            let probe = rp.clone()?;
            Some(run_series(&probe, ProbePlan::new(plan.router_count, plan.router_interval_ms, 1000), StatsMeta::new(&gw.to_string(), "Your router", ProbeMethod::Icmp, plan.router_interval_ms as f64), &cancel, sample_sender(&tx, "router", base)).await)
        };
        let hop_fut = async {
            match stab_ip {
                Some(dst) => first_isp_hop(&p, dst, Some(gw)).await,
                None => None,
            }
        };
        let (s, h) = tokio::join!(stats_fut, hop_fut);
        (s, h, rp)
    };
    let limit = ProbePlan::new(plan.router_count, plan.router_interval_ms, 1000).expected_duration() + Duration::from_secs(12);
    let (router, first_hop_ip, router_probe) = stage(&cancel, limit, router_fut).await?.unwrap_or((None, None, None));

    // ------------------------------------------------------------ stability
    progress.emit(StageId::Stability);
    let stab_plan = ProbePlan::new(plan.stability_count, plan.stability_interval_ms, 1000);
    let stability_fut = async {
        let internet = async {
            match (pinger.clone(), stab_ip) {
                (Some(p), Some(dst)) => Some(run_series(&Probe::Icmp { pinger: p, dst, ttl: None }, stab_plan, StatsMeta::new(&dst.to_string(), &stab_label, ProbeMethod::Icmp, plan.stability_interval_ms as f64), &cancel, sample_sender(&tx, "internet", base)).await),
                // No ICMP on this machine: TCP handshakes to the same host instead.
                (None, Some(dst)) => {
                    let addr = SocketAddr::new(IpAddr::V4(dst), 443);
                    let plan_tcp = ProbePlan::new(plan.stability_count / 2, plan.stability_interval_ms * 2, 1500);
                    Some(run_series(&Probe::Tcp { addr }, plan_tcp, StatsMeta::new(&dst.to_string(), &stab_label, ProbeMethod::Tcp, (plan.stability_interval_ms * 2) as f64), &cancel, sample_sender(&tx, "internet", base)).await)
                }
                _ => None,
            }
        };
        let first_hop = async {
            let (Some(p), Some(hop)) = (pinger.clone(), first_hop_ip) else { return None };
            // Gentler rate: ISP routers often rate-limit ping.
            let hp = ProbePlan::new((plan.stability_count / 3).max(20), plan.stability_interval_ms * 3, 1000);
            Some(run_series(&Probe::Icmp { pinger: p, dst: hop, ttl: None }, hp, StatsMeta::new(&hop.to_string(), "First ISP hop", ProbeMethod::Icmp, (plan.stability_interval_ms * 3) as f64), &cancel, |_, _, _| {}).await)
        };
        tokio::join!(internet, first_hop)
    };
    let limit = stab_plan.expected_duration().max(ProbePlan::new((plan.stability_count / 3).max(20), plan.stability_interval_ms * 3, 1000).expected_duration()) + Duration::from_secs(5);
    let (internet, first_hop) = stage(&cancel, limit, stability_fut).await?.unwrap_or((None, None));

    // ------------------------------------------------------------ servers
    progress.emit(StageId::Servers);
    let region_ids = regions_to_measure(&opts, chosen);
    let servers_fut = async {
        let tx2 = tx.clone();
        let on_sample = move |id: RegionId, t: u64, r: Option<f64>| {
            let _ = tx2.send(EngineEvent::Sample(LiveSample { series: id.as_str().to_string(), t, rtt_ms: r }));
        };
        let measured_fut = crate::regions::measure(&cfg, &region_ids, plan.region_samples, 150, base, &cancel, &on_sample);
        let known_fut = known_servers(&shared, pinger.as_ref(), chosen, plan.server_count, &ctx.own_servers, &cancel);
        tokio::join!(measured_fut, known_fut)
    };
    let (measured, servers) = stage(&cancel, Duration::from_secs(60), servers_fut).await?.unwrap_or_default();
    let inputs = RegionInputs { user_city: ctx.city.clone(), calibration: ctx.calibration.clone(), game_readings: ctx.game_readings.clone(), community: ctx.community_medians.clone() };
    let mut best_addr: HashMap<RegionId, (SocketAddr, String, String)> = HashMap::new();
    let mut regions: Vec<RegionPing> = Vec::new();
    for id in &region_ids {
        let Some(rc) = cfg.region(*id) else { continue };
        let ms: Vec<TargetMeasurement> = measured.get(id).cloned().unwrap_or_default();
        let rp = build_region_ping(&cfg, rc, ms.clone(), &inputs);
        if let Some(est) = &rp.estimate {
            if let Some(m) = ms.iter().find(|m| m.target.host == est.target) {
                if let Some(a) = m.addr {
                    best_addr.insert(*id, (a, format!("{} ({} {})", rc.name, m.target.provider, m.target.city), m.target.city.clone()));
                }
            }
        }
        regions.push(rp);
    }
    // the player's own confirmed servers replace cloud estimates where we have them
    apply_own_servers(pinger.as_ref(), &mut regions, &ctx.own_servers, 20, &cancel).await;

    // ------------------------------------------------------------ load
    let mut bufferbloat = None;
    if opts.include_load {
        progress.emit(StageId::Load);
        let targets = crate::load::LoadTargets { pinger: pinger.clone(), router: router_probe.clone(), region: best_addr.get(&chosen).map(|(a, l, _)| (*a, l.clone())) };
        let load_fut = async {
            let server = crate::load::pick_server(&shared.api).await;
            crate::load::bufferbloat(&shared.speed_http, server, targets, opts.data_saver, Some(&tx), &cancel).await
        };
        bufferbloat = stage(&cancel, Duration::from_secs(70), load_fut).await?.and_then(|r| r.ok());
    }

    // ISP (needed for route labels)
    if let Ok(Ok(i)) = tokio::time::timeout(Duration::from_secs(8), &mut isp_task.0).await {
        isp = Some(i);
    }
    let isp_asns: Vec<u32> = {
        let mut v: Vec<u32> = isp.as_ref().and_then(|i| i.asn).into_iter().collect();
        if let Some(c) = isp.as_ref().and_then(|i| i.id.as_deref()).and_then(|id| cfg.isp_by_id(id)) {
            v.extend(c.asns.iter().copied());
        }
        v
    };

    // ------------------------------------------------------------ route
    let mut route = None;
    if opts.include_route {
        progress.emit(StageId::Route);
        let route_fut = async {
            let p = pinger.clone()?;
            // Prefer the real game server the player found for this region.
            let own = ctx.own_servers.iter().find(|s| s.region_id == chosen).and_then(|s| {
                let ip: IpAddr = s.ip.parse().ok()?;
                let place = [s.owner.clone(), s.city.clone().or_else(|| (s.country.as_deref() == Some("PK")).then(|| "Pakistan".to_string()))]
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>()
                    .join(", ");
                Some((SocketAddr::new(ip, 0), format!("{} game server {}{}", chosen.display_name(), s.ip, if place.is_empty() { String::new() } else { format!(" ({place})") }), s.city.clone()))
            });
            let (dst, label, city) = match own.or_else(|| best_addr.get(&chosen).map(|(a, l, c)| (*a, l.clone(), Some(c.clone())))) {
                Some(found) => found,
                None => {
                    let rc = cfg.region(chosen)?;
                    let t = rc.targets.first()?;
                    let ip = resolve_host(&t.host, Duration::from_secs(4)).await.ok()?;
                    (SocketAddr::new(ip, t.port), format!("{} ({} {})", rc.name, t.provider, t.city), Some(t.city.clone()))
                }
            };
            let IpAddr::V4(dst4) = dst.ip() else { return None };
            let tctx = TraceContext { user_city: ctx.city.clone(), isp_asns: isp_asns.clone(), isp_brand: isp.as_ref().map(|i| i.brand.clone()), target_label: label, target_city: city, game_target: true };
            let opts_t = TraceOptions { stats_probes: plan.trace_stats_probes, ..TraceOptions::default() };
            crate::trace::trace(TraceDeps { pinger: p, shared: &shared, config: cfg.clone() }, dst4, &tctx, opts_t, Some(&tx), &cancel).await.ok()
        };
        route = stage(&cancel, Duration::from_secs(60), route_fut).await?.flatten();
    }

    // ------------------------------------------------------------ network
    progress.emit(StageId::Network);
    let network_fut = async {
        let local_ip: Option<IpAddr> = link.local_ip.as_deref().and_then(|s| s.parse().ok());
        let mobile = isp.as_ref().map(|i| i.mobile).unwrap_or(false);
        let stun = cfg.stun_servers();
        let nat_fut = crate::netinfo::nat_info(&shared.http, &stun, local_ip, gateway.map(IpAddr::V4), first_hop_ip, mobile);
        let (nat_pair, dns, ipv6, mtu, vpn) = tokio::join!(nat_fut, crate::netinfo::dns_timings(), crate::netinfo::ipv6_status(), crate::netinfo::path_mtu(pinger.as_ref()), crate::netinfo::vpn());
        let (nat, igd) = nat_pair;
        let router_ok = router.as_ref().map(|r| r.received > 0).unwrap_or(false);
        let iface = if link.interface_name.is_empty() { None } else { Some(link.interface_name.as_str()) };
        let baseline = router.as_ref().and_then(|r| r.median_ms);
        let (router_info, busy) = tokio::join!(
            crate::netinfo::router_info(&shared.http, igd.as_ref(), gateway.map(IpAddr::V4), router_ok),
            crate::netinfo::busy(&shared.http, igd.as_ref(), iface, router_probe.as_ref(), baseline, ctx.package_mbps)
        );
        (nat, dns, ipv6, mtu, vpn, router_info, busy)
    };
    let network = stage(&cancel, Duration::from_secs(45), network_fut).await?;
    if isp.is_none() {
        // Backend whoami timed out earlier: use the STUN public IP from the network stage.
        let public = network.as_ref().and_then(|n| n.0.public_ip.as_deref()).and_then(|s| s.parse().ok());
        isp = stage(&cancel, Duration::from_secs(10), crate::isp::detect(&shared, &cfg, ctx.city.clone(), ctx.isp_override.as_deref(), public)).await?;
    }

    // ------------------------------------------------------------ phone / wifi
    let phone = if ctx.phone.is_some() {
        progress.emit(StageId::Phone);
        ctx.phone.clone()
    } else {
        None
    };
    let mut wifi = None;
    if opts.include_wifi {
        if let Some(provider) = ctx.wifi_provider.clone() {
            progress.emit(StageId::Wifi);
            wifi = stage(&cancel, Duration::from_secs(30), provider.scan()).await?.flatten();
        }
    }

    // ------------------------------------------------------------ community medians (players on your ISP)
    if ctx.community_medians.is_empty() && shared.api.is_configured() {
        let asn = isp.as_ref().and_then(|i| i.asn);
        if let Ok(Ok(stats)) = tokio::time::timeout(Duration::from_secs(4), shared.api.stats(asn, ctx.city.as_deref(), None)).await {
            for r in regions.iter_mut() {
                if let Some(s) = stats.regions.iter().find(|s| s.region_id == r.region_id) {
                    r.community_median_ms = s.last30_min_median_ms.or(s.median_ms);
                }
            }
        }
    }

    // ------------------------------------------------------------ finish
    let errors_delta = match (start_counters, link.interface_name.is_empty()) {
        (Some(a), false) => crate::link::counters(&link.interface_name).await.map(|b| (b.errors_in + b.errors_out).saturating_sub(a.errors_in + a.errors_out)),
        _ => None,
    };
    let incident = ctx.incident.clone().filter(|i| incident_matches(i, isp.as_ref().and_then(|x| x.id.as_deref()), chosen));
    let (nat, dns, ipv6, mtu, vpn, router_info, busy) = match network {
        Some((n, d, i, m, v, r, b)) => (Some(n), Some(d), Some(i), Some(m), Some(v), Some(r), Some(b)),
        None => (None, None, None, None, None, None, None),
    };
    let mut report = CheckReport {
        id: check_id,
        kind: opts.kind,
        app_version: shared.cfg.app_version.clone(),
        os: crate::os_name().to_string(),
        started_at,
        finished_at: now_iso(),
        score: 0.0,
        verdict: Verdict::Ready,
        zones: Default::default(),
        link,
        router,
        first_hop,
        internet,
        regions,
        servers,
        bufferbloat,
        route,
        wifi,
        nat,
        isp,
        dns,
        ipv6,
        mtu,
        vpn,
        router_info,
        busy,
        phone,
        incident,
        issues: vec![],
    };
    let eval = evaluate(&report, &ScoringExtras { game_region: chosen, package_mbps: ctx.package_mbps, errors_delta });
    report.issues = eval.issues;
    report.score = eval.score;
    report.verdict = eval.verdict;
    report.zones = eval.zones;
    progress.emit(StageId::Done);

    if ctx.share_anonymous && shared.api.is_configured() && !ctx.install_id.is_empty() {
        let summary = result_summary(&report, &ctx, &shared.cfg.app_version);
        let api = shared.api.clone();
        tokio::spawn(async move {
            if let Err(e) = api.submit_result(&summary).await {
                log::debug!("result upload skipped: {e}");
            }
        });
    }
    Ok(report)
}

/// Up to 10 community servers for the region, pinged from this PC. Servers that ignore ping are
/// measured through the last hop that answers on the way to them.
/// Use the player's own confirmed game servers for region pings: ping each region's best found
/// server and use it instead of the cloud stand-in. Regions without one keep the estimate.
pub(crate) async fn apply_own_servers(pinger: Option<&IcmpPinger>, regions: &mut [RegionPing], own: &[GameServer], probes: u32, cancel: &CancellationToken) {
    let Some(pinger) = pinger else { return };
    let jobs: Vec<(usize, GameServer, Ipv4Addr)> = regions
        .iter()
        .enumerate()
        .filter_map(|(i, rp)| {
            let s = own.iter().find(|s| s.region_id == rp.region_id)?.clone();
            let ip: Ipv4Addr = s.ip.parse().ok()?;
            Some((i, s, ip))
        })
        .collect();
    let futs = jobs.into_iter().map(|(i, s, ip)| {
        let p = pinger.clone();
        async move {
            let place = s.city.clone().or_else(|| (s.country.as_deref() == Some("PK")).then(|| "Pakistan".to_string()));
            let label = format!("Game server {}{}", s.ip, place.as_ref().map(|c| format!(" ({c})")).unwrap_or_default());
            let stats = run_series(&Probe::Icmp { pinger: p, dst: ip, ttl: None }, ProbePlan::new(probes, 100, 1500), StatsMeta::new(&s.ip, &label, ProbeMethod::Icmp, 100.0), cancel, |_, _, _| {}).await;
            (i, place, stats)
        }
    });
    for (i, place, stats) in futures::future::join_all(futs).await {
        if stats.received == 0 {
            continue;
        }
        let rp = &mut regions[i];
        rp.per_target.insert(0, stats.clone());
        rp.level = crate::regions::level_for_ms(stats.median_ms);
        rp.estimate = Some(stats);
        rp.calibrated_ms = None; // a real game server needs no calibration
        if let Some(p) = place {
            rp.likely_city = Some(p);
        }
    }
}

async fn known_servers(shared: &Shared, pinger: Option<&IcmpPinger>, region: RegionId, count: u32, own: &[GameServer], cancel: &CancellationToken) -> Vec<ServerPing> {
    let Some(pinger) = pinger else { return vec![] };
    // the player's own finds for this region first, then the community list
    let mut list: Vec<GameServer> = own.iter().filter(|s| s.region_id == region).cloned().collect();
    if let Ok(Ok(v)) = tokio::time::timeout(Duration::from_secs(6), shared.api.servers(Some(region))).await {
        for s in v {
            if !list.iter().any(|o| o.ip == s.ip) {
                list.push(s);
            }
        }
    }
    if list.is_empty() {
        return vec![];
    }
    let futs = list.into_iter().filter(|s| s.status != "stale").take(10).map(|server| async move {
        let Ok(IpAddr::V4(ip)) = server.ip.parse::<IpAddr>() else {
            return ServerPing { server, stats: None, answers_ping: false, via_hop_ip: None, community_median_ms: None };
        };
        let plan = ProbePlan::new(count, 100, 1500);
        let label = format!("{} {}", server.owner.clone().unwrap_or_else(|| "Game server".into()), server.city.clone().unwrap_or_default()).trim().to_string();
        let stats = run_series(&Probe::Icmp { pinger: pinger.clone(), dst: ip, ttl: None }, plan, StatsMeta::new(&server.ip, &label, ProbeMethod::Icmp, 100.0), cancel, |_, _, _| {}).await;
        if stats.received > 0 {
            return ServerPing { server, stats: Some(stats), answers_ping: true, via_hop_ip: None, community_median_ms: None };
        }
        // Fall back to the last hop that answers on the way.
        let via = last_answering_hop(pinger, ip).await;
        let via_stats: Option<LatencyStats> = match via {
            Some(h) => Some(run_series(&Probe::Icmp { pinger: pinger.clone(), dst: h, ttl: None }, plan, StatsMeta::new(&h.to_string(), &format!("{label} (via last hop)"), ProbeMethod::Icmp, 100.0), cancel, |_, _, _| {}).await),
            None => None,
        };
        ServerPing { server, stats: via_stats, answers_ping: false, via_hop_ip: via.map(|v| v.to_string()), community_median_ms: None }
    });
    futures::future::join_all(futs).await
}

async fn last_answering_hop(pinger: &IcmpPinger, dst: Ipv4Addr) -> Option<Ipv4Addr> {
    let futs = (1u8..=30).map(|ttl| {
        let p = pinger.clone();
        async move {
            tokio::time::sleep(Duration::from_millis(ttl as u64 * 4)).await;
            (ttl, p.echo(dst, Some(ttl), Duration::from_millis(1500)).await.ok().flatten())
        }
    });
    let mut res: Vec<_> = futures::future::join_all(futs).await.into_iter().filter_map(|(t, r)| r.map(|r| (t, r.from))).collect();
    res.sort_by_key(|(t, _)| *t);
    res.into_iter().rev().map(|(_, ip)| ip).find(|ip| *ip != dst)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mrtypes::CheckOptions;

    fn opts(kind: CheckKind, load: bool, route: bool, wifi: bool) -> CheckOptions {
        CheckOptions { kind, region_ids: vec![], include_load: load, include_route: route, include_wifi: wifi, data_saver: false }
    }

    #[test]
    fn stage_lists() {
        let ctx = CheckContext::default();
        assert_eq!(stages_for(&opts(CheckKind::Full, true, true, true), &ctx), vec![StageId::Link, StageId::Router, StageId::Stability, StageId::Servers, StageId::Load, StageId::Route, StageId::Network]);
        assert_eq!(stages_for(&opts(CheckKind::Quick, false, false, false), &ctx), vec![StageId::Link, StageId::Router, StageId::Stability, StageId::Servers, StageId::Network]);
    }

    #[test]
    fn plans_match_spec() {
        let f = CheckPlan::for_kind(CheckKind::Full);
        assert_eq!((f.stability_count, f.stability_interval_ms), (300, 30));
        let q = CheckPlan::for_kind(CheckKind::Quick);
        assert_eq!((q.stability_count, q.stability_interval_ms), (150, 40));
        assert_eq!(CheckPlan::for_kind(CheckKind::Deep).stability_count, 1500);
        for k in [CheckKind::Quick, CheckKind::Full, CheckKind::Deep] {
            let p = CheckPlan::for_kind(k);
            assert!((10..=20).contains(&p.region_samples));
        }
    }

    #[test]
    fn default_regions() {
        assert_eq!(regions_to_measure(&opts(CheckKind::Full, false, false, false), RegionId::Me), vec![RegionId::Me, RegionId::Asia, RegionId::Eu]);
        assert_eq!(regions_to_measure(&opts(CheckKind::Full, false, false, false), RegionId::Na), vec![RegionId::Na, RegionId::Me, RegionId::Asia, RegionId::Eu]);
        let mut o = opts(CheckKind::Full, false, false, false);
        o.region_ids = vec![RegionId::Eu, RegionId::Eu];
        assert_eq!(regions_to_measure(&o, RegionId::Krjp), vec![RegionId::Krjp, RegionId::Eu]);
    }

    #[test]
    fn incident_matching() {
        let inc = Incident {
            id: "1".into(),
            kind: "isp".into(),
            status: "active".into(),
            title: "t".into(),
            detail: "d".into(),
            isps: vec!["ptcl".into()],
            regions: vec![RegionId::Me],
            started_at: "x".into(),
            resolved_at: None,
            sources: vec![],
            added_ms_estimate: None,
        };
        assert!(incident_matches(&inc, Some("ptcl"), RegionId::Me));
        assert!(!incident_matches(&inc, Some("nayatel"), RegionId::Me));
        assert!(!incident_matches(&inc, Some("ptcl"), RegionId::Eu));
        assert!(!incident_matches(&inc, None, RegionId::Me));
        let all = Incident { isps: vec![], regions: vec![], ..inc.clone() };
        assert!(incident_matches(&all, None, RegionId::Na));
        let resolved = Incident { status: "resolved".into(), ..all };
        assert!(!incident_matches(&resolved, None, RegionId::Na));
    }

    #[test]
    fn progress_percentages() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let o = opts(CheckKind::Full, true, true, false);
        let stages = stages_for(&o, &CheckContext::default());
        let p = Progress { tx: &tx, check_id: "c".into(), stages: stages.clone(), kind: CheckKind::Full, plan: CheckPlan::for_kind(CheckKind::Full) };
        let mut last = -1.0;
        for s in &stages {
            p.emit(*s);
            match rx.try_recv() {
                Ok(EngineEvent::Progress(cp)) => {
                    assert!(cp.pct > last);
                    assert!(cp.pct.is_sign_positive(), "no negative zero");
                    assert_eq!(cp.stage, *s);
                    assert_eq!(cp.stage_count, stages.len() as u32);
                    last = cp.pct;
                }
                other => panic!("unexpected {other:?}"),
            }
        }
        p.emit(StageId::Done);
        match rx.try_recv() {
            Ok(EngineEvent::Progress(cp)) => assert_eq!(cp.pct, 100.0),
            other => panic!("unexpected {other:?}"),
        }
    }
}
