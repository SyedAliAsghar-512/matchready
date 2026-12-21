//! Unprivileged ICMP echo on macOS (and Linux) using `SOCK_DGRAM` + `IPPROTO_ICMP`.
//!
//! macOS delivers echo replies *and* ICMP errors (time exceeded, unreachable) to datagram ICMP
//! sockets, with the IPv4 header included, so TTL-limited probes work for traceroute without
//! admin rights (verified on macOS 15: `/sbin/ping -m <ttl>` uses the same socket type and is not
//! setuid). Every ICMP socket sees every ICMP packet, so replies are matched on our identifier,
//! sequence number and destination. One reader task per pinger dispatches replies to waiters.

use super::packet::{build_echo_request, parse_icmp, EchoKind};
use super::EchoResult;
use mrtypes::AppError;
use socket2::{Domain, Protocol, Socket, Type};
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;
use tokio::sync::oneshot;

struct Pending {
    dst: Ipv4Addr,
    tx: oneshot::Sender<(Instant, EchoKind, Ipv4Addr)>,
}

struct Inner {
    sock: UdpSocket,
    ident: u16,
    seq: AtomicU16,
    pending: Mutex<HashMap<u16, Pending>>,
    /// Serialises "set TTL + send" so concurrent probes never use each other's TTL.
    send_lock: tokio::sync::Mutex<u32>,
}

pub struct UnixIcmp {
    inner: Arc<Inner>,
    reader: tokio::task::JoinHandle<()>,
}

impl Drop for UnixIcmp {
    fn drop(&mut self) {
        self.reader.abort();
    }
}

impl UnixIcmp {
    /// Must be called inside a Tokio runtime.
    pub fn new() -> Result<Self, AppError> {
        let sock = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::ICMPV4)).map_err(|e| {
            AppError::new("icmp-unavailable", format!("This computer does not allow ping without admin rights: {e}"))
        })?;
        sock.set_nonblocking(true).map_err(|e| AppError::new("icmp-unavailable", e.to_string()))?;
        // Busy hosts deliver every ICMP packet to every ICMP socket; give ourselves headroom.
        let _ = sock.set_recv_buffer_size(512 * 1024);
        let std_sock: std::net::UdpSocket = sock.into();
        let udp = UdpSocket::from_std(std_sock).map_err(|e| AppError::new("icmp-unavailable", e.to_string()))?;
        let ident: u16 = rand::random::<u16>() | 0x0100;
        let inner = Arc::new(Inner {
            sock: udp,
            ident,
            seq: AtomicU16::new(rand::random::<u16>()),
            pending: Mutex::new(HashMap::new()),
            send_lock: tokio::sync::Mutex::new(0),
        });
        let reader = tokio::spawn(read_loop(inner.clone()));
        Ok(Self { inner, reader })
    }

    pub fn is_alive(&self) -> bool {
        !self.reader.is_finished()
    }

    pub async fn echo(&self, dst: Ipv4Addr, ttl: Option<u8>, payload_len: usize, timeout: Duration) -> Result<Option<EchoResult>, AppError> {
        let inner = &self.inner;
        let seq = inner.seq.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        if let Ok(mut p) = inner.pending.lock() {
            p.insert(seq, Pending { dst, tx });
        }
        let pkt = build_echo_request(inner.ident, seq, payload_len);
        let ttl = ttl.unwrap_or(64).max(1) as u32;
        let sent_at;
        let send_res = {
            let mut cur_ttl = inner.send_lock.lock().await;
            if *cur_ttl != ttl {
                if let Err(e) = inner.sock.set_ttl(ttl) {
                    self.forget(seq);
                    return Err(AppError::new("icmp-failed", format!("Could not set TTL: {e}")));
                }
                *cur_ttl = ttl;
            }
            sent_at = Instant::now();
            inner.sock.send_to(&pkt, SocketAddr::new(dst.into(), 0)).await
        };
        if let Err(e) = send_res {
            self.forget(seq);
            return match e.raw_os_error() {
                // No route / network down / host unreachable / no buffer: the probe is lost.
                Some(code) if is_transient_send_error(code) => Ok(None),
                _ if e.kind() == std::io::ErrorKind::WouldBlock => Ok(None),
                _ => Err(AppError::new("icmp-failed", format!("Could not send ping: {e}"))),
            };
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok((at, kind, from))) => {
                let rtt = at.saturating_duration_since(sent_at).as_secs_f64() * 1000.0;
                Ok(Some(EchoResult { kind, from, rtt_ms: rtt }))
            }
            Ok(Err(_)) => Ok(None),
            Err(_) => {
                self.forget(seq);
                Ok(None)
            }
        }
    }

    fn forget(&self, seq: u16) {
        if let Ok(mut p) = self.inner.pending.lock() {
            p.remove(&seq);
        }
    }
}

fn is_transient_send_error(code: i32) -> bool {
    code == libc::ENETUNREACH
        || code == libc::EHOSTUNREACH
        || code == libc::ENETDOWN
        || code == libc::EHOSTDOWN
        || code == libc::ENOBUFS
        || code == libc::EADDRNOTAVAIL
}

async fn read_loop(inner: Arc<Inner>) {
    let mut buf = vec![0u8; 2048];
    loop {
        let (n, from) = match inner.sock.recv_from(&mut buf).await {
            Ok(v) => v,
            Err(e) => {
                log::debug!("icmp recv error: {e}");
                tokio::time::sleep(Duration::from_millis(5)).await;
                continue;
            }
        };
        let at = Instant::now();
        let Some(parsed) = parse_icmp(&buf[..n]) else { continue };
        // Linux rewrites the identifier with the socket's own id and filters for us.
        if !cfg!(target_os = "linux") && parsed.ident != inner.ident {
            continue;
        }
        let src = parsed.src.or(match from.ip() {
            std::net::IpAddr::V4(v4) => Some(v4),
            _ => None,
        });
        let Some(src) = src else { continue };
        let Ok(mut pending) = inner.pending.lock() else { continue };
        let matches = match pending.get(&parsed.seq) {
            Some(p) => match parsed.kind {
                EchoKind::Reply => src == p.dst,
                _ => parsed.original_dst.map(|d| d == p.dst).unwrap_or(false),
            },
            None => false,
        };
        if matches {
            if let Some(p) = pending.remove(&parsed.seq) {
                let _ = p.tx.send((at, parsed.kind, src));
            }
        }
    }
}
