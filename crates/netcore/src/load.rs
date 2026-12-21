//! Bufferbloat (latency under load) and speed tests.
//!
//! Phases: idle → download → upload. In every phase we ping the router (ICMP), 1.1.1.1 (ICMP) and
//! the chosen region's best target (TCP connect). The download phase runs 4–8 parallel GETs of
//! `{apiBase}/v1/speed/down?bytes=N`, the upload phase POSTs to `{apiBase}/v1/speed/up`.
//! If the backend is unreachable the test uses Cloudflare's public speed endpoints
//! (`https://speed.cloudflare.com/__down?bytes=N` and `__up`) instead.
//! Grading uses the worse phase's added latency (A+ < 5, A < 30, B < 60, C < 200, D < 400, F).
//! Data saver halves the phase length and the byte budget.

use crate::probe::{run_series, IcmpPinger, Probe, ProbePlan};
use crate::stats::StatsMeta;
use crate::util::{median, round1};
use crate::EngineEvent;
use bytes::Bytes;
use futures::StreamExt;
use mrtypes::{AppError, BufferbloatResult, Grade, LatencyStats, LiveSample, LoadPhase, ProbeMethod};
use rand::RngCore;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

const CLOUDFLARE_DOWN: &str = "https://speed.cloudflare.com/__down";
const CLOUDFLARE_UP: &str = "https://speed.cloudflare.com/__up";
const WARMUP: Duration = Duration::from_millis(1000);

/// Where load is generated.
#[derive(Debug, Clone, PartialEq)]
pub enum SpeedServer {
    Backend(String),
    Cloudflare,
}

impl SpeedServer {
    pub fn down_url(&self, bytes: u64) -> String {
        match self {
            SpeedServer::Backend(b) => format!("{b}/v1/speed/down?bytes={bytes}"),
            SpeedServer::Cloudflare => format!("{CLOUDFLARE_DOWN}?bytes={bytes}"),
        }
    }
    pub fn up_url(&self) -> String {
        match self {
            SpeedServer::Backend(b) => format!("{b}/v1/speed/up"),
            SpeedServer::Cloudflare => CLOUDFLARE_UP.to_string(),
        }
    }
}

/// Use the backend when it answers its health check quickly, else Cloudflare.
pub async fn pick_server(api: &crate::api::ApiClient) -> SpeedServer {
    if api.reachable(Duration::from_secs(3)).await {
        SpeedServer::Backend(api.base().to_string())
    } else {
        SpeedServer::Cloudflare
    }
}

/// Test sizes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LoadPlan {
    pub idle: Duration,
    pub phase: Duration,
    pub streams: usize,
    pub request_bytes: u64,
    pub down_budget: u64,
    pub up_budget: u64,
    pub probe_interval_ms: u64,
}

impl LoadPlan {
    pub fn new(data_saver: bool) -> Self {
        if data_saver {
            Self { idle: Duration::from_secs(3), phase: Duration::from_secs(5), streams: 4, request_bytes: 10_000_000, down_budget: 100_000_000, up_budget: 40_000_000, probe_interval_ms: 100 }
        } else {
            Self { idle: Duration::from_secs(5), phase: Duration::from_secs(10), streams: 6, request_bytes: 25_000_000, down_budget: 200_000_000, up_budget: 80_000_000, probe_interval_ms: 100 }
        }
    }
}

/// Grade from added latency.
pub fn grade_for(added_ms: Option<f64>) -> Grade {
    match added_ms {
        Some(a) if a < 5.0 => Grade::APlus,
        Some(a) if a < 30.0 => Grade::A,
        Some(a) if a < 60.0 => Grade::B,
        Some(a) if a < 200.0 => Grade::C,
        Some(a) if a < 400.0 => Grade::D,
        Some(_) => Grade::F,
        None => Grade::APlus,
    }
}

/// Where the queue builds up: home if the router's own ping rises ≥ 50 % of the total rise.
pub fn where_for(grade: Grade, added_ms: Option<f64>, router_added_ms: Option<f64>) -> &'static str {
    if matches!(grade, Grade::APlus | Grade::A) {
        return "none";
    }
    match (added_ms, router_added_ms) {
        (Some(total), Some(router)) if total > 0.0 => {
            if router >= total * 0.5 {
                "home"
            } else {
                "isp"
            }
        }
        _ => "unknown",
    }
}

/// Added latency of a loaded series over the idle one (median difference, ≥ 0).
pub fn added(idle: &LatencyStats, loaded: &LatencyStats) -> Option<f64> {
    match (idle.median_ms, loaded.median_ms) {
        (Some(i), Some(l)) => Some(round1((l - i).max(0.0))),
        _ => None,
    }
}

/// Throughput in Mbps from bytes over a duration.
pub fn mbps(bytes: u64, secs: f64) -> Option<f64> {
    (secs > 0.05 && bytes > 0).then(|| round1(bytes as f64 * 8.0 / secs / 1e6))
}

/// Shared load generator state.
struct LoadCounter {
    bytes: AtomicU64,
    stop: AtomicBool,
}

/// Stops and aborts the load streams when dropped (also when the caller is cancelled mid-way).
struct LoadGuard {
    counter: Arc<LoadCounter>,
    handles: Vec<tokio::task::JoinHandle<()>>,
}

impl Drop for LoadGuard {
    fn drop(&mut self) {
        self.counter.stop.store(true, Ordering::Relaxed);
        for h in &self.handles {
            h.abort();
        }
    }
}

async fn download_stream(http: reqwest::Client, server: SpeedServer, req_bytes: u64, counter: Arc<LoadCounter>, budget: u64) {
    while !counter.stop.load(Ordering::Relaxed) && counter.bytes.load(Ordering::Relaxed) < budget {
        let Ok(resp) = http.get(server.down_url(req_bytes)).send().await else {
            tokio::time::sleep(Duration::from_millis(200)).await;
            continue;
        };
        if !resp.status().is_success() {
            tokio::time::sleep(Duration::from_millis(300)).await;
            continue;
        }
        let mut body = resp.bytes_stream();
        while let Some(chunk) = body.next().await {
            let Ok(chunk) = chunk else { break };
            counter.bytes.fetch_add(chunk.len() as u64, Ordering::Relaxed);
            if counter.stop.load(Ordering::Relaxed) || counter.bytes.load(Ordering::Relaxed) >= budget {
                return;
            }
        }
    }
}

async fn upload_stream(http: reqwest::Client, server: SpeedServer, req_bytes: u64, counter: Arc<LoadCounter>, budget: u64, chunk: Bytes) {
    while !counter.stop.load(Ordering::Relaxed) && counter.bytes.load(Ordering::Relaxed) < budget {
        let c2 = counter.clone();
        let piece = chunk.clone();
        let n_chunks = req_bytes.div_ceil(piece.len() as u64);
        let stream = futures::stream::iter(0..n_chunks).map(move |_| {
            if c2.stop.load(Ordering::Relaxed) || c2.bytes.load(Ordering::Relaxed) >= budget {
                return Err(std::io::Error::other("stop"));
            }
            c2.bytes.fetch_add(piece.len() as u64, Ordering::Relaxed);
            Ok::<Bytes, std::io::Error>(piece.clone())
        });
        let body = reqwest::Body::wrap_stream(stream);
        let res = http.post(server.up_url()).header("Content-Type", "application/octet-stream").body(body).send().await;
        if res.is_err() && !counter.stop.load(Ordering::Relaxed) {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }
}

/// Run load in one direction until `deadline` / budget / cancel; returns (bytes, measured Mbps).
async fn run_load(http: &reqwest::Client, server: &SpeedServer, upload: bool, plan: &LoadPlan, duration: Duration, cancel: &CancellationToken) -> (u64, Option<f64>, Vec<f64>) {
    let counter = Arc::new(LoadCounter { bytes: AtomicU64::new(0), stop: AtomicBool::new(false) });
    let budget = if upload { plan.up_budget } else { plan.down_budget };
    let mut chunk = vec![0u8; 256 * 1024];
    rand::thread_rng().fill_bytes(&mut chunk);
    let chunk = Bytes::from(chunk);
    let mut guard = LoadGuard { counter: counter.clone(), handles: Vec::new() };
    for _ in 0..plan.streams {
        let h = if upload {
            tokio::spawn(upload_stream(http.clone(), server.clone(), plan.request_bytes, counter.clone(), budget, chunk.clone()))
        } else {
            tokio::spawn(download_stream(http.clone(), server.clone(), plan.request_bytes, counter.clone(), budget))
        };
        guard.handles.push(h);
    }
    let start = Instant::now();
    let mut warm_bytes: Option<(u64, Instant)> = None;
    let mut last = (0u64, start);
    let mut per_window: Vec<f64> = Vec::new();
    let tick = Duration::from_millis(250);
    loop {
        tokio::select! {
            _ = cancel.cancelled() => break,
            _ = tokio::time::sleep(tick) => {}
        }
        let now = Instant::now();
        let b = counter.bytes.load(Ordering::Relaxed);
        if warm_bytes.is_none() && now.duration_since(start) >= WARMUP {
            warm_bytes = Some((b, now));
            last = (b, now);
        } else if warm_bytes.is_some() && now.duration_since(last.1) >= Duration::from_millis(500) {
            if let Some(m) = mbps(b - last.0, now.duration_since(last.1).as_secs_f64()) {
                per_window.push(m);
            } else {
                per_window.push(0.0);
            }
            last = (b, now);
        }
        if now.duration_since(start) >= duration || b >= budget || guard.handles.iter().all(|h| h.is_finished()) {
            break;
        }
    }
    counter.stop.store(true, Ordering::Relaxed);
    let end = Instant::now();
    let total = counter.bytes.load(Ordering::Relaxed);
    drop(guard);
    let measured = match warm_bytes {
        Some((wb, wt)) => mbps(total.saturating_sub(wb), end.duration_since(wt).as_secs_f64()),
        None => mbps(total, end.duration_since(start).as_secs_f64()),
    };
    (total, measured, per_window)
}

/// Latency targets probed during the test.
#[derive(Clone)]
pub struct LoadTargets {
    pub pinger: Option<IcmpPinger>,
    /// Router probe from `probe::router_probe` (direct ping or TTL-1).
    pub router: Option<Probe>,
    pub region: Option<(SocketAddr, String)>,
}

struct PhaseStats {
    primary: Option<LatencyStats>,
    router: Option<LatencyStats>,
    region: Option<LatencyStats>,
}

const PRIMARY: Ipv4Addr = Ipv4Addr::new(1, 1, 1, 1);

async fn probe_phase(targets: &LoadTargets, duration: Duration, interval_ms: u64, series: &str, base: Instant, tx: Option<&UnboundedSender<EngineEvent>>, cancel: &CancellationToken) -> PhaseStats {
    let count = (duration.as_millis() as u64 / interval_ms.max(10)).max(1) as u32;
    let plan = ProbePlan::new(count, interval_ms, 1500);
    let region_plan = ProbePlan::new((count / 3).max(1), interval_ms * 3, 2000);
    let primary = async {
        let p = targets.pinger.clone()?;
        let probe = Probe::Icmp { pinger: p, dst: PRIMARY, ttl: None };
        Some(
            run_series(&probe, plan, StatsMeta::new("1.1.1.1", "Cloudflare", ProbeMethod::Icmp, interval_ms as f64), cancel, |_, _, r| {
                if let Some(tx) = tx {
                    let _ = tx.send(EngineEvent::Sample(LiveSample { series: series.to_string(), t: base.elapsed().as_millis() as u64, rtt_ms: r }));
                }
            })
            .await,
        )
    };
    let router = async {
        let probe = targets.router.clone()?;
        Some(run_series(&probe, plan, StatsMeta::new("router", "Your router", ProbeMethod::Icmp, interval_ms as f64), cancel, |_, _, _| {}).await)
    };
    let region = async {
        let (addr, label) = targets.region.clone()?;
        Some(run_series(&Probe::Tcp { addr }, region_plan, StatsMeta::new(&addr.ip().to_string(), &label, ProbeMethod::Tcp, (interval_ms * 3) as f64), cancel, |_, _, _| {}).await)
    };
    let (primary, router, region) = tokio::join!(primary, router, region);
    PhaseStats { primary, router, region }
}

fn usable(s: &Option<LatencyStats>) -> bool {
    s.as_ref().map(|s| s.received * 2 >= s.sent && s.received > 0).unwrap_or(false)
}

/// Run the full bufferbloat test.
pub async fn bufferbloat(http: &reqwest::Client, server: SpeedServer, targets: LoadTargets, data_saver: bool, tx: Option<&UnboundedSender<EngineEvent>>, cancel: &CancellationToken) -> Result<BufferbloatResult, AppError> {
    let plan = LoadPlan::new(data_saver);
    let base = Instant::now();
    let idle = probe_phase(&targets, plan.idle, plan.probe_interval_ms, "load-idle", base, tx, cancel).await;
    if cancel.is_cancelled() {
        return Err(AppError::new("cancelled", "Load test cancelled"));
    }
    // Primary series: 1.1.1.1 when it answers, otherwise the region target.
    let use_region_primary = !usable(&idle.primary) && usable(&idle.region);
    if !usable(&idle.primary) && !usable(&idle.region) {
        return Err(AppError::new("no-latency-target", "Nothing answered our latency probes, so the load test cannot run."));
    }

    let mut bytes_used = 0u64;
    let mut phases: Vec<(LoadPhase, PhaseStats)> = Vec::new();
    for (upload, series) in [(false, "load-down"), (true, "load-up")] {
        let probe_cancel = cancel.child_token();
        let load = run_load(http, &server, upload, &plan, plan.phase, cancel);
        let probes = probe_phase(&targets, plan.phase, plan.probe_interval_ms, series, base, tx, &probe_cancel);
        let ((bytes, measured, _), stats) = tokio::join!(
            async {
                let r = load.await;
                probe_cancel.cancel();
                r
            },
            probes
        );
        bytes_used += bytes;
        if cancel.is_cancelled() {
            return Err(AppError::new("cancelled", "Load test cancelled"));
        }
        let (idle_main, loaded_main) = if use_region_primary { (&idle.region, &stats.region) } else { (&idle.primary, &stats.primary) };
        let main_added = match (idle_main, loaded_main) {
            (Some(i), Some(l)) => added(i, l),
            _ => None,
        };
        // The region target is what the game feels: take the larger rise when it is measurable.
        let region_added = match (&idle.region, &stats.region) {
            (Some(i), Some(l)) if usable(&idle.region) && usable(&stats.region) => added(i, l),
            _ => None,
        };
        let added_ms = match (main_added, region_added) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        let router_added = match (&idle.router, &stats.router) {
            (Some(i), Some(l)) if usable(&idle.router) => added(i, l),
            _ => None,
        };
        let loaded = loaded_main.clone().unwrap_or_else(|| LatencyStats::empty("1.1.1.1", "Cloudflare", ProbeMethod::Icmp));
        phases.push((LoadPhase { mbps: measured, loaded, added_ms, router_added_ms: router_added }, stats));
    }
    let (upload_phase, _) = phases.pop().ok_or_else(|| AppError::new("internal", "missing upload phase"))?;
    let (download_phase, _) = phases.pop().ok_or_else(|| AppError::new("internal", "missing download phase"))?;
    let worse = if download_phase.added_ms.unwrap_or(0.0) >= upload_phase.added_ms.unwrap_or(0.0) { &download_phase } else { &upload_phase };
    let worst_added = match (download_phase.added_ms, upload_phase.added_ms) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };
    let grade = grade_for(worst_added);
    let where_ = where_for(grade, worse.added_ms, worse.router_added_ms);
    let idle_main = if use_region_primary { idle.region } else { idle.primary };
    Ok(BufferbloatResult {
        idle: idle_main.unwrap_or_else(|| LatencyStats::empty("1.1.1.1", "Cloudflare", ProbeMethod::Icmp)),
        download: download_phase,
        upload: upload_phase,
        grade,
        where_: where_.to_string(),
        bytes_used,
    })
}

/// Speed test result for the `speed_test` command.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeedResult {
    pub mbps: f64,
    pub min_mbps: f64,
    pub median_mbps: f64,
}

/// Sustained throughput test (3–60 s).
pub async fn speed_test(http: &reqwest::Client, server: SpeedServer, seconds: u32, upload: bool, cancel: &CancellationToken) -> Result<SpeedResult, AppError> {
    let secs = seconds.clamp(3, 60);
    let mut plan = LoadPlan::new(false);
    plan.streams = 6;
    // Budget scales with time but stays bounded (≈ 1 Gbps for the whole test at most).
    let budget = secs as u64 * 125_000_000;
    plan.down_budget = budget;
    plan.up_budget = budget;
    let (bytes, measured, windows) = run_load(http, &server, upload, &plan, Duration::from_secs(secs as u64), cancel).await;
    if cancel.is_cancelled() {
        return Err(AppError::new("cancelled", "Speed test cancelled"));
    }
    let Some(m) = measured else {
        return Err(AppError::new("speed-failed", if bytes == 0 { "Could not reach any speed-test server." } else { "The speed test did not run long enough to measure." }));
    };
    let windows: Vec<f64> = if windows.is_empty() { vec![m] } else { windows };
    Ok(SpeedResult {
        mbps: m,
        min_mbps: round1(windows.iter().copied().fold(f64::INFINITY, f64::min)),
        median_mbps: round1(median(&windows).unwrap_or(m)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stats::compute;

    fn s(ms: f64) -> LatencyStats {
        compute(&vec![Some(ms); 20], &StatsMeta::new("x", "x", ProbeMethod::Icmp, 100.0))
    }

    #[test]
    fn grades() {
        assert_eq!(grade_for(Some(0.0)), Grade::APlus);
        assert_eq!(grade_for(Some(4.9)), Grade::APlus);
        assert_eq!(grade_for(Some(5.0)), Grade::A);
        assert_eq!(grade_for(Some(29.9)), Grade::A);
        assert_eq!(grade_for(Some(30.0)), Grade::B);
        assert_eq!(grade_for(Some(59.0)), Grade::B);
        assert_eq!(grade_for(Some(60.0)), Grade::C);
        assert_eq!(grade_for(Some(199.0)), Grade::C);
        assert_eq!(grade_for(Some(200.0)), Grade::D);
        assert_eq!(grade_for(Some(399.0)), Grade::D);
        assert_eq!(grade_for(Some(400.0)), Grade::F);
    }

    #[test]
    fn where_the_queue_is() {
        assert_eq!(where_for(Grade::A, Some(20.0), Some(20.0)), "none");
        assert_eq!(where_for(Grade::APlus, Some(1.0), None), "none");
        assert_eq!(where_for(Grade::C, Some(100.0), Some(80.0)), "home");
        assert_eq!(where_for(Grade::C, Some(100.0), Some(50.0)), "home");
        assert_eq!(where_for(Grade::C, Some(100.0), Some(10.0)), "isp");
        assert_eq!(where_for(Grade::D, Some(250.0), None), "unknown");
    }

    #[test]
    fn added_latency() {
        assert_eq!(added(&s(10.0), &s(45.0)), Some(35.0));
        assert_eq!(added(&s(10.0), &s(8.0)), Some(0.0), "never negative");
        assert_eq!(added(&LatencyStats::empty("x", "x", ProbeMethod::Icmp), &s(8.0)), None);
    }

    #[test]
    fn throughput() {
        assert_eq!(mbps(12_500_000, 1.0), Some(100.0));
        assert_eq!(mbps(0, 1.0), None);
        assert_eq!(mbps(10, 0.0), None);
    }

    #[test]
    fn plans_and_urls() {
        let full = LoadPlan::new(false);
        let saver = LoadPlan::new(true);
        assert_eq!(saver.phase * 2, full.phase);
        assert_eq!(saver.down_budget * 2, full.down_budget);
        assert!(saver.streams >= 4 && full.streams <= 8);
        assert_eq!(SpeedServer::Backend("https://x.dev".into()).down_url(5), "https://x.dev/v1/speed/down?bytes=5");
        assert_eq!(SpeedServer::Cloudflare.down_url(5), "https://speed.cloudflare.com/__down?bytes=5");
        assert_eq!(SpeedServer::Cloudflare.up_url(), "https://speed.cloudflare.com/__up");
    }

    #[tokio::test]
    async fn backend_offline_falls_back_to_cloudflare() {
        let api = crate::api::ApiClient::new("http://127.0.0.1:9", &std::env::temp_dir(), "1", "t");
        assert_eq!(pick_server(&api).await, SpeedServer::Cloudflare);
    }
}
