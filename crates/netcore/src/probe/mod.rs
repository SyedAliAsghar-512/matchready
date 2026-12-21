//! Probing: ICMP echo without admin rights (macOS datagram ICMP socket / Windows IcmpSendEcho2),
//! TCP-connect timing, and a scheduler that sends N probes at a fixed interval while streaming
//! each sample to a callback.

pub mod packet;

#[cfg(unix)]
mod icmp_unix;
#[cfg(windows)]
mod icmp_windows;

use crate::stats::{compute_with_times, StatsMeta};
use futures::stream::{FuturesUnordered, StreamExt};
use mrtypes::{AppError, LatencyStats};
pub use packet::EchoKind;
use std::future::Future;
use std::net::{Ipv4Addr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// Hard limits for any probe series.
pub const MIN_INTERVAL_MS: u64 = 10;
pub const MAX_PROBES: u32 = 10_000;
pub const MAX_INTERVAL_MS: u64 = 60_000;
/// Default ICMP payload (bytes after the 8-byte ICMP header).
pub const DEFAULT_PAYLOAD: usize = 32;

/// One answered probe.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EchoResult {
    pub kind: EchoKind,
    pub from: Ipv4Addr,
    pub rtt_ms: f64,
}

#[cfg(unix)]
type PlatformIcmp = icmp_unix::UnixIcmp;
#[cfg(windows)]
type PlatformIcmp = icmp_windows::WinIcmp;

/// Shared ICMP sender. Cheap to clone. Must be created inside a Tokio runtime.
#[derive(Clone)]
pub struct IcmpPinger {
    inner: Arc<PlatformIcmp>,
}

impl IcmpPinger {
    pub fn new() -> Result<Self, AppError> {
        Ok(Self { inner: Arc::new(PlatformIcmp::new()?) })
    }

    /// False once the receive task has stopped (e.g. its Tokio runtime was shut down).
    pub fn is_alive(&self) -> bool {
        self.inner.is_alive()
    }

    /// Send one echo request. `Ok(None)` means no answer within `timeout`.
    pub async fn echo(&self, dst: Ipv4Addr, ttl: Option<u8>, timeout: Duration) -> Result<Option<EchoResult>, AppError> {
        self.inner.echo(dst, ttl, DEFAULT_PAYLOAD, timeout).await
    }

    /// Echo with a specific payload size.
    pub async fn echo_sized(&self, dst: Ipv4Addr, ttl: Option<u8>, payload_len: usize, timeout: Duration) -> Result<Option<EchoResult>, AppError> {
        self.inner.echo(dst, ttl, payload_len, timeout).await
    }

    /// Echo with the Don't-Fragment flag (Windows only; macOS MTU discovery uses /sbin/ping -D).
    #[cfg(windows)]
    pub async fn echo_df(&self, dst: Ipv4Addr, payload_len: usize, timeout: Duration) -> Result<Option<EchoResult>, AppError> {
        self.inner.echo_opts(dst, None, payload_len, true, timeout).await
    }
}

/// Time a TCP handshake. A refused connection (RST) is still an answer and is timed too.
pub async fn tcp_connect_rtt(addr: SocketAddr, timeout: Duration) -> Option<f64> {
    let start = Instant::now();
    match tokio::time::timeout(timeout, tokio::net::TcpStream::connect(addr)).await {
        Ok(Ok(stream)) => {
            let rtt = start.elapsed().as_secs_f64() * 1000.0;
            drop(stream);
            Some(rtt)
        }
        Ok(Err(e)) if e.kind() == std::io::ErrorKind::ConnectionRefused => Some(start.elapsed().as_secs_f64() * 1000.0),
        _ => None,
    }
}

/// What a probe series talks to.
#[derive(Clone)]
pub enum Probe {
    Icmp { pinger: IcmpPinger, dst: Ipv4Addr, ttl: Option<u8> },
    Tcp { addr: SocketAddr },
}

impl Probe {
    /// One probe; `None` = lost. ICMP only counts echo replies from the destination itself
    /// (or, with a TTL set, the answer from whichever hop the TTL expires at).
    pub async fn once(&self, timeout: Duration) -> Option<f64> {
        match self {
            Probe::Icmp { pinger, dst, ttl } => match pinger.echo(*dst, *ttl, timeout).await {
                Ok(Some(r)) if r.kind == EchoKind::Reply => Some(r.rtt_ms),
                Ok(Some(r)) if ttl.is_some() && r.kind == EchoKind::TtlExceeded => Some(r.rtt_ms),
                _ => None,
            },
            Probe::Tcp { addr } => tcp_connect_rtt(*addr, timeout).await,
        }
    }
}

/// A probe the router answers. Many routers ignore ping to themselves but still answer
/// "time exceeded" for a TTL-1 packet heading to the internet, so that is the fallback.
/// `None` when the router answers neither (it then cannot be measured, which is not packet loss).
pub async fn router_probe(pinger: &IcmpPinger, gateway: Ipv4Addr) -> Option<Probe> {
    for _ in 0..2 {
        if let Ok(Some(r)) = pinger.echo(gateway, None, Duration::from_millis(700)).await {
            if r.kind == EchoKind::Reply {
                return Some(Probe::Icmp { pinger: pinger.clone(), dst: gateway, ttl: None });
            }
        }
    }
    let far = Ipv4Addr::new(1, 1, 1, 1);
    for _ in 0..3 {
        if let Ok(Some(r)) = pinger.echo(far, Some(1), Duration::from_millis(700)).await {
            if r.kind == EchoKind::TtlExceeded && (r.from == gateway || crate::util::is_non_public_v4(r.from)) {
                return Some(Probe::Icmp { pinger: pinger.clone(), dst: far, ttl: Some(1) });
            }
        }
    }
    None
}

/// Count / spacing / timeout of a probe series (clamped to safe limits).
#[derive(Debug, Clone, Copy)]
pub struct ProbePlan {
    pub count: u32,
    pub interval: Duration,
    pub timeout: Duration,
}

impl ProbePlan {
    pub fn new(count: u32, interval_ms: u64, timeout_ms: u64) -> Self {
        Self {
            count: count.clamp(1, MAX_PROBES),
            interval: Duration::from_millis(interval_ms.clamp(MIN_INTERVAL_MS, MAX_INTERVAL_MS)),
            timeout: Duration::from_millis(timeout_ms.clamp(100, 10_000)),
        }
    }

    /// Wall-clock time the series takes (last send + timeout).
    pub fn expected_duration(&self) -> Duration {
        self.interval * self.count.saturating_sub(1) + self.timeout
    }
}

type ProbeFuture<'a> = Pin<Box<dyn Future<Output = (usize, Option<f64>)> + Send + 'a>>;

/// Send `plan.count` probes, one every `plan.interval`, each with its own timeout (probes overlap
/// when the RTT is longer than the interval). `on_sample(index, send_offset_ms, rtt)` is called as
/// each probe completes. On cancellation the series stops within one interval and the stats cover
/// the probes that finished.
pub async fn run_series<F>(probe: &Probe, plan: ProbePlan, mut meta: StatsMeta, cancel: &CancellationToken, mut on_sample: F) -> LatencyStats
where
    F: FnMut(usize, f64, Option<f64>) + Send,
{
    let count = plan.count as usize;
    let start = Instant::now();
    meta.started_at = crate::util::now_iso();
    meta.interval_ms = plan.interval.as_secs_f64() * 1000.0;
    let mut samples: Vec<Option<f64>> = vec![None; count];
    let mut done: Vec<bool> = vec![false; count];
    let mut times: Vec<f64> = vec![0.0; count];
    let mut inflight: FuturesUnordered<ProbeFuture<'_>> = FuturesUnordered::new();
    let mut next = 0usize;
    let mut cancelled = false;
    loop {
        if next >= count && inflight.is_empty() {
            break;
        }
        let next_at = start + plan.interval * next as u32;
        tokio::select! {
            biased;
            _ = cancel.cancelled() => { cancelled = true; break; }
            Some((i, r)) = inflight.next(), if !inflight.is_empty() => {
                samples[i] = r;
                done[i] = true;
                on_sample(i, times[i], r);
            }
            _ = tokio::time::sleep_until(next_at.into()), if next < count => {
                let i = next;
                times[i] = start.elapsed().as_secs_f64() * 1000.0;
                let timeout = plan.timeout;
                inflight.push(Box::pin(async move { (i, probe.once(timeout).await) }));
                next += 1;
            }
        }
    }
    meta.duration_ms = start.elapsed().as_millis() as u64;
    if cancelled {
        let keep: Vec<usize> = (0..count).filter(|&i| done[i]).collect();
        let s: Vec<Option<f64>> = keep.iter().map(|&i| samples[i]).collect();
        let t: Vec<f64> = keep.iter().map(|&i| times[i]).collect();
        return compute_with_times(&s, Some(&t), &meta);
    }
    compute_with_times(&samples, Some(&times), &meta)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mrtypes::ProbeMethod;

    #[test]
    fn plan_is_clamped() {
        let p = ProbePlan::new(0, 1, 5);
        assert_eq!(p.count, 1);
        assert_eq!(p.interval, Duration::from_millis(MIN_INTERVAL_MS));
        assert_eq!(p.timeout, Duration::from_millis(100));
        let p = ProbePlan::new(1_000_000, 30, 60_000);
        assert_eq!(p.count, MAX_PROBES);
        assert_eq!(p.timeout, Duration::from_secs(10));
        assert_eq!(ProbePlan::new(5, u64::MAX, 1000).interval, Duration::from_millis(MAX_INTERVAL_MS));
        let p = ProbePlan::new(10, 100, 1000);
        assert_eq!(p.expected_duration(), Duration::from_millis(1900));
    }

    #[tokio::test]
    async fn tcp_series_against_local_listener() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                if let Ok((s, _)) = listener.accept().await {
                    drop(s);
                }
            }
        });
        let probe = Probe::Tcp { addr };
        let mut seen = 0;
        let stats = run_series(&probe, ProbePlan::new(5, 20, 500), StatsMeta::new("127.0.0.1", "local", ProbeMethod::Tcp, 20.0), &CancellationToken::new(), |_, _, r| {
            assert!(r.is_some());
            seen += 1;
        })
        .await;
        assert_eq!(seen, 5);
        assert_eq!(stats.sent, 5);
        assert_eq!(stats.received, 5);
        assert!(stats.median_ms.unwrap() < 50.0);
        assert!(!stats.started_at.is_empty());
    }

    #[tokio::test]
    async fn refused_connection_counts_as_answer_and_cancel_stops_early() {
        // Bind then drop to get a port that refuses.
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        drop(l);
        // Windows retries SYNs to a closed local port for ~2 s before reporting "refused".
        let limit = Duration::from_millis(if cfg!(windows) { 4000 } else { 500 });
        assert!(tcp_connect_rtt(addr, limit).await.is_some());

        let cancel = CancellationToken::new();
        let c2 = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            c2.cancel();
        });
        let t0 = Instant::now();
        let stats = run_series(&Probe::Tcp { addr }, ProbePlan::new(1000, 20, 500), StatsMeta::new("x", "x", ProbeMethod::Tcp, 20.0), &cancel, |_, _, _| {}).await;
        assert!(t0.elapsed() < Duration::from_millis(1000));
        assert!(stats.sent < 1000);
    }

    #[tokio::test]
    async fn unroutable_tcp_times_out() {
        // TEST-NET-1 is never routed.
        let r = tcp_connect_rtt("192.0.2.1:443".parse().unwrap(), Duration::from_millis(200)).await;
        assert!(r.is_none());
    }
}
