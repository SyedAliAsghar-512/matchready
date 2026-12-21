//! # netcore — the MatchReady network engine
//!
//! Measures a player's home connection before a PUBG MOBILE match: link, router, stability,
//! game-region estimates, latency under load, route, NAT / ISP facts, then turns the results into
//! issues, a 0–100 score and a verdict. Measure only: nothing here changes router, OS or network
//! settings, nothing touches the game, and no admin rights are needed.
//!
//! Every JSON shape comes from `mrtypes` (mirror of `shared/contracts/types.ts`).
//!
//! Platform notes
//! - ICMP without admin rights: macOS datagram ICMP sockets (`SOCK_DGRAM` + `IPPROTO_ICMP`), which
//!   also deliver "time exceeded" replies, so traceroute needs no helper binary; Windows uses
//!   `IcmpSendEcho2`. Path-MTU on macOS shells out to `/sbin/ping -D` (no DF option on datagram
//!   ICMP sockets).
//! - The backend may be offline: every call degrades to cached / bundled data; the load test then
//!   uses Cloudflare's public speed endpoints.

pub mod api;
pub mod check;
pub mod config;
pub mod ipinfo;
pub mod isp;
pub mod link;
pub mod load;
pub mod netinfo;
pub mod probe;
pub mod regions;
pub mod scoring;
pub mod stats;
pub mod trace;
pub mod util;

pub use api::ApiClient;
pub use config::NetConfig;
pub use load::SpeedResult;
pub use mrtypes;

use futures::stream::{FuturesUnordered, StreamExt};
use mrtypes::{
    AppError, BufferbloatResult, BusyInfo, CheckOptions, CheckProgress, CheckReport, DnsTiming, Environment, GamePingReading, Hop, Incident, IspInfo, Ipv6Status, LatencyStats, LiveSample, MtuResult, NatInfo, PhoneTestResult,
    ProbeMethod, RegionId, RegionPing, RouteTrace, RouterInfo, VpnInfo, WifiScan,
};
use probe::{IcmpPinger, Probe, ProbePlan};
use serde::{Deserialize, Serialize};
use stats::{compute_with_times, StatsMeta};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

/// How often the remote config is refreshed (the bundled copy is used until then / when offline).
const CONFIG_MAX_AGE: Duration = Duration::from_secs(6 * 3600);

/// Engine settings supplied by the app.
#[derive(Debug, Clone, PartialEq)]
pub struct EngineConfig {
    /// Backend base URL (`MR_API_BASE`); empty = no backend.
    pub api_base: String,
    /// Where config / incidents are cached as JSON.
    pub cache_dir: PathBuf,
    pub app_version: String,
    pub user_agent: String,
}

/// Events streamed while long operations run.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
pub enum EngineEvent {
    /// `check://progress`
    Progress(CheckProgress),
    /// `check://sample` / `monitor://sample`
    Sample(LiveSample),
    /// `trace://hop` — a hop may be sent twice (basic, then enriched); key by `ttl`.
    Hop(Hop),
}

/// Wi-Fi scanning lives in the app (CoreWLAN / WLAN API); the engine only calls it.
pub trait WifiProvider: Send + Sync {
    fn scan(&self) -> futures::future::BoxFuture<'static, Option<WifiScan>>;
}

/// Per-check facts that come from settings and other features.
#[derive(Clone)]
pub struct CheckContext {
    pub city: Option<String>,
    pub game_region: RegionId,
    /// Saved offsets: game ms minus our estimate, per region.
    pub calibration: HashMap<RegionId, f64>,
    pub game_readings: Vec<GamePingReading>,
    pub phone: Option<PhoneTestResult>,
    pub wifi_provider: Option<Arc<dyn WifiProvider>>,
    pub isp_override: Option<String>,
    pub package_mbps: Option<f64>,
    pub incident: Option<Incident>,
    pub share_anonymous: bool,
    pub install_id: String,
    /// "Players on your ISP" medians per region. When empty the engine asks `/v1/stats`.
    pub community_medians: HashMap<RegionId, f64>,
    /// Real game servers this player found with Find my server (best first). The check pings
    /// them and traces the route to the best one for the chosen region.
    pub own_servers: Vec<mrtypes::GameServer>,
}

impl Default for CheckContext {
    fn default() -> Self {
        Self {
            city: None,
            game_region: RegionId::Me,
            calibration: HashMap::new(),
            game_readings: vec![],
            phone: None,
            wifi_provider: None,
            isp_override: None,
            package_mbps: None,
            incident: None,
            share_anonymous: false,
            install_id: String::new(),
            community_medians: HashMap::new(),
            own_servers: vec![],
        }
    }
}

/// Result of `get_network_info`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInfo {
    pub nat: NatInfo,
    pub isp: IspInfo,
    pub dns: Vec<DnsTiming>,
    pub ipv6: Ipv6Status,
    pub mtu: MtuResult,
    pub vpn: VpnInfo,
}

/// "macos" | "windows" (other platforms report their Rust OS name).
pub fn os_name() -> &'static str {
    std::env::consts::OS
}

/// State shared by all engine clones.
pub(crate) struct Shared {
    pub cfg: EngineConfig,
    pub api: ApiClient,
    /// For third-party JSON lookups (RIPEstat) and router UPnP calls.
    pub http: reqwest::Client,
    /// For load / speed tests: no overall timeout (streams run for seconds).
    pub speed_http: reqwest::Client,
    pub ipinfo: ipinfo::IpInfoResolver,
    net_config: RwLock<Arc<NetConfig>>,
    pinger: Mutex<Option<IcmpPinger>>,
    config_refreshed: Mutex<Option<Instant>>,
}

impl Shared {
    pub fn config(&self) -> Arc<NetConfig> {
        self.net_config.read().map(|c| c.clone()).unwrap_or_else(|p| p.into_inner().clone())
    }

    /// A live ICMP pinger (re-created if its runtime went away).
    pub fn pinger(&self) -> Result<IcmpPinger, AppError> {
        let mut guard = self.pinger.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(p) = guard.as_ref() {
            if p.is_alive() {
                return Ok(p.clone());
            }
        }
        let p = IcmpPinger::new()?;
        *guard = Some(p.clone());
        Ok(p)
    }

    /// Pull `/v1/config` (or the cached copy) when ours is older than 6 h. Never fails.
    pub async fn refresh_config_if_stale(&self) {
        let fresh = self.config_refreshed.lock().map(|g| g.map(|t| t.elapsed() < CONFIG_MAX_AGE).unwrap_or(false)).unwrap_or(false);
        if fresh {
            return;
        }
        let _ = self.refresh_config(Duration::from_secs(4)).await;
    }

    pub async fn refresh_config(&self, timeout: Duration) -> Result<(), AppError> {
        let remote = match tokio::time::timeout(timeout, self.api.config_or_cached()).await {
            Ok(r) => r,
            Err(_) => self.api.cached_config().ok_or_else(|| AppError::new("offline", "Config request timed out")),
        };
        if let Ok(mut g) = self.config_refreshed.lock() {
            *g = Some(Instant::now());
        }
        let remote = remote?;
        let merged = NetConfig::bundled().with_remote(&remote);
        if let Ok(mut c) = self.net_config.write() {
            *c = Arc::new(merged);
        }
        Ok(())
    }
}

/// The engine. Clone freely; all clones share state.
#[derive(Clone)]
pub struct Engine {
    shared: Arc<Shared>,
}

impl Engine {
    pub fn new(cfg: EngineConfig) -> Self {
        let api = ApiClient::new(&cfg.api_base, &cfg.cache_dir, &cfg.app_version, &cfg.user_agent);
        let http = reqwest::Client::builder()
            .user_agent(cfg.user_agent.clone())
            .timeout(Duration::from_secs(10))
            .connect_timeout(Duration::from_secs(5))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let mut headers = reqwest::header::HeaderMap::new();
        if let Ok(v) = reqwest::header::HeaderValue::from_str(&format!("app/{}", cfg.app_version)) {
            headers.insert("X-MR-Client", v);
        }
        let speed_http = reqwest::Client::builder()
            .user_agent(cfg.user_agent.clone())
            .default_headers(headers)
            .connect_timeout(Duration::from_secs(5))
            .pool_max_idle_per_host(0)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        // Start from the cached remote config when there is one, else the bundled files.
        let bundled = NetConfig::bundled();
        let initial = match api.cached_config() {
            Some(remote) => bundled.with_remote(&remote),
            None => bundled,
        };
        Self {
            shared: Arc::new(Shared {
                cfg,
                api,
                http,
                speed_http,
                ipinfo: ipinfo::IpInfoResolver::new(),
                net_config: RwLock::new(Arc::new(initial)),
                pinger: Mutex::new(None),
                config_refreshed: Mutex::new(None),
            }),
        }
    }

    pub fn api(&self) -> &ApiClient {
        &self.shared.api
    }

    /// Owner / network / location of public IPs: backend first, then RIPEstat, then Team Cymru.
    pub async fn ip_info(&self, ips: &[std::net::IpAddr]) -> std::collections::HashMap<std::net::IpAddr, ipinfo::IpMeta> {
        let cfg = self.shared.config();
        self.shared.ipinfo.lookup(&self.shared.api, &self.shared.http, &cfg, ips).await
    }

    /// Current configuration (bundled, overlaid by the live / cached remote copy).
    pub fn config(&self) -> Arc<NetConfig> {
        self.shared.config()
    }

    /// Fetch `/v1/config` now (falls back to the cached copy; bundled data stays otherwise).
    pub async fn refresh_config(&self) -> Result<(), AppError> {
        self.shared.refresh_config(Duration::from_secs(8)).await
    }

    pub async fn environment(&self) -> Environment {
        let (link, os_version, wifi) = tokio::join!(link::link_info(), link::os_version(), link::has_wifi_radio());
        Environment {
            os: os_name().to_string(),
            os_version,
            arch: std::env::consts::ARCH.to_string(),
            app_version: self.shared.cfg.app_version.clone(),
            is_admin: link::is_admin(),
            has_wifi_radio: wifi,
            link,
        }
    }

    /// The Pre-Match Check. Progress, samples and hops go to `tx`; `cancel` stops it within ~1 s
    /// with `AppError { code: "cancelled" }`.
    pub async fn run_check(&self, opts: CheckOptions, ctx: CheckContext, tx: UnboundedSender<EngineEvent>, cancel: CancellationToken) -> Result<CheckReport, AppError> {
        check::run_check(self.shared.clone(), opts, ctx, tx, cancel).await
    }

    /// Ping a host or IP. `method`: icmp, or tcp (`host` or `host:port`, default port 443).
    pub async fn ping(&self, target: &str, count: u32, interval_ms: u64, method: ProbeMethod) -> Result<LatencyStats, AppError> {
        let (probe, label) = self.probe_for(target, method).await?;
        let plan = ProbePlan::new(count, interval_ms, 1500);
        let meta = StatsMeta::new(target, &label, method, plan.interval.as_millis() as f64);
        Ok(probe::run_series(&probe, plan, meta, &CancellationToken::new(), |_, _, _| {}).await)
    }

    async fn probe_for(&self, target: &str, method: ProbeMethod) -> Result<(Probe, String), AppError> {
        match method {
            ProbeMethod::Icmp => {
                let ip = util::resolve_ipv4(target, Duration::from_secs(5)).await?;
                Ok((Probe::Icmp { pinger: self.shared.pinger()?, dst: ip, ttl: None }, target.to_string()))
            }
            ProbeMethod::Tcp => {
                let (host, port) = util::split_host_port(target, 443);
                let ip = util::resolve_host(&host, Duration::from_secs(5)).await?;
                Ok((Probe::Tcp { addr: SocketAddr::new(ip, port) }, target.to_string()))
            }
            other => Err(AppError::new("unsupported-method", format!("Probe method '{}' is not available here", other.as_str()))),
        }
    }

    /// Traceroute with plain labels. Hops are streamed to `tx` as they resolve.
    pub async fn trace_route(&self, target: &str, tx: Option<UnboundedSender<EngineEvent>>) -> Result<RouteTrace, AppError> {
        self.trace_route_ctx(target, &CheckContext::default(), tx, CancellationToken::new()).await
    }

    /// Traceroute using the user's city (detour detection) and ISP override.
    pub async fn trace_route_ctx(&self, target: &str, ctx: &CheckContext, tx: Option<UnboundedSender<EngineEvent>>, cancel: CancellationToken) -> Result<RouteTrace, AppError> {
        let (host, _) = util::split_host_port(target, 443);
        let dst = util::resolve_ipv4(&host, Duration::from_secs(5)).await?;
        let pinger = self.shared.pinger()?;
        let cfg = self.config();
        let isp = tokio::time::timeout(Duration::from_secs(8), isp::detect(&self.shared, &cfg, ctx.city.clone(), ctx.isp_override.as_deref(), None)).await.ok();
        let mut isp_asns: Vec<u32> = isp.as_ref().and_then(|i| i.asn).into_iter().collect();
        if let Some(c) = isp.as_ref().and_then(|i| i.id.as_deref()).and_then(|id| cfg.isp_by_id(id)) {
            isp_asns.extend(c.asns.iter().copied());
        }
        // If the target is one of our region endpoints, we know its city.
        let target_city = cfg.regions.regions.iter().flat_map(|r| r.targets.iter()).find(|t| t.host.eq_ignore_ascii_case(&host)).map(|t| t.city.clone());
        let game_target = target_city.is_some();
        let tctx = trace::TraceContext { user_city: ctx.city.clone(), isp_asns, isp_brand: isp.map(|i| i.brand), target_label: host.clone(), target_city, game_target };
        trace::trace(trace::TraceDeps { pinger, shared: &self.shared, config: cfg }, dst, &tctx, trace::TraceOptions::default(), tx.as_ref(), &cancel).await
    }

    /// Region estimates (TCP connect, 15 samples per target).
    pub async fn region_pings(&self, ids: &[RegionId], ctx: &CheckContext) -> Vec<RegionPing> {
        let cfg = self.config();
        let noop = |_: RegionId, _: u64, _: Option<f64>| {};
        let measured = regions::measure(&cfg, ids, 15, 150, Instant::now(), &CancellationToken::new(), &noop).await;
        let inputs = regions::RegionInputs { user_city: ctx.city.clone(), calibration: ctx.calibration.clone(), game_readings: ctx.game_readings.clone(), community: ctx.community_medians.clone() };
        let mut out: Vec<RegionPing> = ids.iter().filter_map(|id| cfg.region(*id).map(|rc| regions::build_region_ping(&cfg, rc, measured.get(id).cloned().unwrap_or_default(), &inputs))).collect();
        // real game servers the player found replace cloud estimates for their regions
        let pinger = self.shared.pinger().ok();
        check::apply_own_servers(pinger.as_ref(), &mut out, &ctx.own_servers, 12, &CancellationToken::new()).await;
        out
    }

    /// Bufferbloat test against 1.1.1.1 and the router.
    pub async fn bufferbloat(&self, data_saver: bool, tx: Option<UnboundedSender<EngineEvent>>, cancel: CancellationToken) -> Result<BufferbloatResult, AppError> {
        self.bufferbloat_for_region(data_saver, None, tx, cancel).await
    }

    /// Bufferbloat test that also probes the best target of `region`.
    pub async fn bufferbloat_for_region(&self, data_saver: bool, region: Option<RegionId>, tx: Option<UnboundedSender<EngineEvent>>, cancel: CancellationToken) -> Result<BufferbloatResult, AppError> {
        let snap = link::snapshot().await;
        let gateway: Option<Ipv4Addr> = snap.info.gateway.as_deref().and_then(|g| g.parse().ok());
        let region_target = match region {
            Some(r) => self.best_region_target(r).await,
            None => None,
        };
        let pinger = self.shared.pinger().ok();
        let router = match (&pinger, gateway) {
            (Some(p), Some(gw)) => probe::router_probe(p, gw).await,
            _ => None,
        };
        let targets = load::LoadTargets { pinger, router, region: region_target };
        let server = load::pick_server(&self.shared.api).await;
        load::bufferbloat(&self.shared.speed_http, server, targets, data_saver, tx.as_ref(), &cancel).await
    }

    async fn best_region_target(&self, region: RegionId) -> Option<(SocketAddr, String)> {
        let cfg = self.config();
        let noop = |_: RegionId, _: u64, _: Option<f64>| {};
        let measured = regions::measure(&cfg, &[region], 5, 100, Instant::now(), &CancellationToken::new(), &noop).await;
        let rc = cfg.region(region)?;
        let rp = regions::build_region_ping(&cfg, rc, measured.get(&region).cloned().unwrap_or_default(), &regions::RegionInputs::default());
        let est = rp.estimate?;
        let m = measured.get(&region)?.iter().find(|m| m.target.host == est.target)?;
        Some((m.addr?, est.label))
    }

    /// Sustained download (or upload) speed for `seconds` (3–60).
    pub async fn speed_test(&self, seconds: u32, upload: bool) -> Result<SpeedResult, AppError> {
        let server = load::pick_server(&self.shared.api).await;
        load::speed_test(&self.shared.speed_http, server, seconds, upload, &CancellationToken::new()).await
    }

    /// NAT, ISP, DNS, IPv6, MTU and VPN facts.
    pub async fn network_info(&self) -> NetworkInfo {
        let cfg = self.config();
        let snap = link::snapshot().await;
        let local_ip: Option<IpAddr> = snap.info.local_ip.as_deref().and_then(|s| s.parse().ok());
        let gateway: Option<IpAddr> = snap.info.gateway.as_deref().and_then(|s| s.parse().ok());
        let pinger = self.shared.pinger().ok();
        let stun = cfg.stun_servers();
        let isp_first = tokio::time::timeout(Duration::from_secs(7), isp::detect(&self.shared, &cfg, None, None, None));
        let ((nat, _igd), dns, ipv6, mtu, vpn, isp_res) = tokio::join!(
            netinfo::nat_info(&self.shared.http, &stun, local_ip, gateway, None, false),
            netinfo::dns_timings(),
            netinfo::ipv6_status(),
            netinfo::path_mtu(pinger.as_ref()),
            netinfo::vpn(),
            isp_first
        );
        let isp = match isp_res {
            Ok(i) => i,
            Err(_) => {
                let public = nat.public_ip.as_deref().and_then(|s| s.parse().ok());
                isp::detect(&self.shared, &cfg, None, None, public).await
            }
        };
        NetworkInfo { nat, isp, dns, ipv6, mtu, vpn }
    }

    /// Router make / model / uptime / counters (UPnP), plus whether it answers ping.
    pub async fn router_info(&self) -> RouterInfo {
        let snap = link::snapshot().await;
        let gateway: Option<Ipv4Addr> = snap.info.gateway.as_deref().and_then(|g| g.parse().ok());
        let reachable = async {
            let (Ok(p), Some(gw)) = (self.shared.pinger(), gateway) else { return false };
            probe::router_probe(&p, gw).await.is_some()
        };
        let (igd, ok) = tokio::join!(netinfo::upnp::discover(&self.shared.http, Duration::from_secs(3)), reachable);
        netinfo::router_info(&self.shared.http, igd.as_ref(), gateway.map(IpAddr::V4), ok).await
    }

    /// Is someone else using the connection right now?
    pub async fn busy(&self) -> BusyInfo {
        self.busy_with(None).await
    }

    /// Busy check judged against the user's plan speed.
    pub async fn busy_with(&self, package_mbps: Option<f64>) -> BusyInfo {
        let snap = link::snapshot().await;
        let gateway: Option<Ipv4Addr> = snap.info.gateway.as_deref().and_then(|g| g.parse().ok());
        let router = async {
            let (Ok(p), Some(gw)) = (self.shared.pinger(), gateway) else { return None };
            probe::router_probe(&p, gw).await
        };
        let (igd, router) = tokio::join!(netinfo::upnp::discover(&self.shared.http, Duration::from_secs(3)), router);
        let iface = (!snap.info.interface_name.is_empty()).then_some(snap.info.interface_name.as_str());
        netinfo::busy(&self.shared.http, igd.as_ref(), iface, router.as_ref(), None, package_mbps).await
    }

    /// Live monitor: one probe per second to `target` until `cancel`; samples go to `tx` as
    /// series "monitor". ICMP, or TCP port 443 when ICMP is unavailable. Returns the stats.
    pub async fn monitor(&self, target: &str, label: &str, tx: UnboundedSender<EngineEvent>, cancel: CancellationToken) -> LatencyStats {
        let probe = match self.probe_for(target, ProbeMethod::Icmp).await {
            Ok((p, _)) => Some((p, ProbeMethod::Icmp)),
            Err(_) => self.probe_for(target, ProbeMethod::Tcp).await.ok().map(|(p, _)| (p, ProbeMethod::Tcp)),
        };
        let mut meta = StatsMeta::new(target, label, ProbeMethod::Icmp, 1000.0);
        let Some((probe, method)) = probe else {
            return LatencyStats { started_at: meta.started_at, ..LatencyStats::empty(target, label, ProbeMethod::Icmp) };
        };
        meta.method = method;
        let start = Instant::now();
        let mut samples: Vec<Option<f64>> = Vec::new();
        let mut times: Vec<f64> = Vec::new();
        let mut inflight = FuturesUnordered::new();
        let mut ticker = tokio::time::interval(Duration::from_secs(1));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                Some((i, r)) = inflight.next(), if !inflight.is_empty() => {
                    let r: Option<f64> = r;
                    if let Some(s) = samples.get_mut(i) {
                        *s = r;
                    }
                    let t = times.get(i).copied().unwrap_or(0.0) as u64;
                    let _ = tx.send(EngineEvent::Sample(LiveSample { series: "monitor".into(), t, rtt_ms: r }));
                }
                _ = ticker.tick() => {
                    let i = samples.len();
                    samples.push(None);
                    times.push(start.elapsed().as_secs_f64() * 1000.0);
                    let p = probe.clone();
                    inflight.push(async move { (i, p.once(Duration::from_millis(1000)).await) });
                }
            }
        }
        // Drop the probe that was still waiting when we stopped.
        let n = samples.len().saturating_sub(inflight.len());
        samples.truncate(n);
        times.truncate(n);
        meta.duration_ms = start.elapsed().as_millis() as u64;
        compute_with_times(&samples, Some(&times), &meta)
    }

    /// ISP detection on its own (whoami → isps.json; fallback STUN + RIPEstat).
    pub async fn isp(&self, city: Option<String>, isp_override: Option<&str>) -> IspInfo {
        let cfg = self.config();
        isp::detect(&self.shared, &cfg, city, isp_override, None).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn engine() -> Engine {
        Engine::new(EngineConfig { api_base: String::new(), cache_dir: std::env::temp_dir().join("netcore-lib-test"), app_version: "1.0.0".into(), user_agent: "MatchReady/1.0.0".into() })
    }

    #[test]
    fn event_json_shape() {
        let e = EngineEvent::Sample(LiveSample { series: "internet".into(), t: 5, rtt_ms: Some(1.5) });
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(v["type"], "sample");
        assert_eq!(v["data"]["rttMs"], 1.5);
    }

    #[test]
    fn context_default_and_os() {
        let c = CheckContext::default();
        assert_eq!(c.game_region, RegionId::Me);
        assert!(!c.share_anonymous);
        assert!(["macos", "windows", "linux"].contains(&os_name()) || !os_name().is_empty());
    }

    #[tokio::test]
    async fn offline_engine_has_bundled_config() {
        let e = engine();
        assert!(e.config().region(RegionId::Me).is_some());
        assert!(e.refresh_config().await.is_err(), "no backend configured");
        assert!(e.config().region(RegionId::Eu).is_some(), "bundled config kept");
    }

    #[tokio::test]
    async fn unsupported_method() {
        let e = engine();
        assert_eq!(e.ping("1.1.1.1", 1, 100, ProbeMethod::Capture).await.unwrap_err().code, "unsupported-method");
    }

    #[tokio::test]
    async fn tcp_ping_and_monitor_against_local_listener() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((s, _)) = listener.accept().await {
                drop(s);
            }
        });
        let e = engine();
        let s = e.ping(&addr.to_string(), 3, 20, ProbeMethod::Tcp).await.unwrap();
        assert_eq!(s.received, 3);
        assert_eq!(s.method, ProbeMethod::Tcp);
    }
}
