//! Network facts: NAT type and mapping (STUN), CGNAT / double NAT (UPnP WAN IP vs public IP),
//! router model and uptime (UPnP), "someone is downloading" (UPnP counters or router ping),
//! DNS timing, IPv6, path MTU and VPN detection. All informational and read-only.

pub mod dns;
pub mod stun;
pub mod upnp;

use crate::probe::{EchoKind, IcmpPinger};
use crate::util::{is_cgnat_range, is_rfc1918, median, round1};
use mrtypes::{BusyInfo, DnsTiming, Ipv6Status, MtuResult, NatInfo, RouterInfo, VpnInfo};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::{Duration, Instant};

// ------------------------------------------------------------------ NAT / CGNAT (pure logic)

/// Mapping behaviour and NAT type from STUN answers. Honest: `unknown` when we cannot tell.
/// Returns (mapping, natType, publicIp).
pub fn classify_nat(local: Option<SocketAddr>, local_ip: Option<IpAddr>, answers: &[stun::StunAnswer], upnp: bool) -> (String, String, Option<IpAddr>) {
    let Some(first) = answers.first() else {
        return ("unknown".into(), "unknown".into(), None);
    };
    let public = first.mapped.ip();
    // No NAT at all: the address the world sees is our own.
    if local_ip == Some(public) && local.map(|l| l.port() == first.mapped.port()).unwrap_or(true) {
        return ("endpoint-independent".into(), "open".into(), Some(public));
    }
    if answers.len() < 2 {
        return ("unknown".into(), "unknown".into(), Some(public));
    }
    let same_mapping = answers.iter().all(|a| a.mapped == first.mapped);
    if same_mapping {
        let nat = if upnp { "open" } else { "moderate" };
        return ("endpoint-independent".into(), nat.into(), Some(public));
    }
    // Mapping changes with the destination. With a same-IP / different-port pair we can tell
    // address-dependent from address-port-dependent.
    let mut mapping = "unknown";
    for (i, a) in answers.iter().enumerate() {
        for b in &answers[i + 1..] {
            if a.server.ip() == b.server.ip() && a.server.port() != b.server.port() {
                mapping = if a.mapped == b.mapped { "address-dependent" } else { "address-port-dependent" };
            }
        }
    }
    (mapping.into(), "strict".into(), Some(public))
}

/// CGNAT / double-NAT verdict. Returns (cgnat, doubleNat).
pub fn classify_cgnat(local_ip: Option<IpAddr>, wan: Option<IpAddr>, public: Option<IpAddr>, upnp: bool, second_hop: Option<Ipv4Addr>, mobile_isp: bool) -> (String, Option<bool>) {
    if let (Some(l), Some(p)) = (local_ip, public) {
        if l == p {
            return ("no".into(), Some(false));
        }
    }
    if upnp {
        if let Some(IpAddr::V4(w)) = wan {
            if is_cgnat_range(w) {
                return ("yes".into(), Some(false));
            }
            if is_rfc1918(w) {
                // Our router sits behind another NAT: a second home router or the ISP's.
                return ("unknown".into(), Some(true));
            }
            return match public {
                Some(IpAddr::V4(p)) if p == w => ("no".into(), Some(false)),
                Some(_) => ("likely".into(), Some(false)),
                None => ("unknown".into(), Some(false)),
            };
        }
    }
    if second_hop.map(is_cgnat_range).unwrap_or(false) || mobile_isp {
        return ("likely".into(), None);
    }
    ("unknown".into(), None)
}

/// STUN + UPnP → NatInfo.
pub async fn nat_info(http: &reqwest::Client, stun_servers: &[String], local_ip: Option<IpAddr>, gateway: Option<IpAddr>, second_hop: Option<Ipv4Addr>, mobile_isp: bool) -> (NatInfo, Option<upnp::Igd>) {
    let (stun_res, igd) = tokio::join!(stun::query_all(stun_servers, Duration::from_millis(1500)), upnp::discover(http, Duration::from_secs(3)));
    let (local, answers) = stun_res;
    let has_upnp = igd.is_some();
    let (mapping, nat_type, public) = classify_nat(local, local_ip, &answers, has_upnp);
    let wan = igd.as_ref().and_then(|g| g.wan_ip);
    let (cgnat, double_nat) = classify_cgnat(local_ip, wan, public, has_upnp, second_hop, mobile_isp);
    let v6 = crate::link::global_ipv6().await;
    let info = NatInfo {
        local_ip: local_ip.map(|i| i.to_string()),
        gateway_ip: gateway.map(|g| g.to_string()),
        wan_ip: wan.map(|w| w.to_string()),
        public_ip: public.map(|p| p.to_string()),
        public_ipv6: v6.first().map(|a| a.to_string()),
        cgnat,
        double_nat,
        upnp: has_upnp,
        nat_type,
        mapping,
    };
    (info, igd)
}

// ------------------------------------------------------------------ router info / busy

pub async fn router_info(http: &reqwest::Client, igd: Option<&upnp::Igd>, gateway: Option<IpAddr>, router_reachable: bool) -> RouterInfo {
    let mut info = RouterInfo {
        reachable: router_reachable || igd.is_some(),
        manufacturer: None,
        model: None,
        friendly_name: None,
        guide_id: None,
        admin_url: gateway.map(|g| format!("http://{g}")),
        uptime_sec: None,
        bytes_in: None,
        bytes_out: None,
    };
    let Some(igd) = igd else { return info };
    let d = &igd.description;
    info.manufacturer = d.manufacturer.clone();
    info.model = d.model_name.clone();
    info.friendly_name = d.friendly_name.clone();
    info.guide_id = upnp::guide_id(d.manufacturer.as_deref(), d.model_name.as_deref());
    if let Some(p) = d.presentation_url.as_deref() {
        if p.starts_with("http://") || p.starts_with("https://") {
            info.admin_url = Some(p.trim_end_matches('/').to_string());
        } else if let Some(g) = gateway {
            let path = if p.starts_with('/') { p.to_string() } else { format!("/{p}") };
            info.admin_url = Some(format!("http://{g}{path}").trim_end_matches('/').to_string());
        }
    }
    let (up, bytes) = tokio::join!(igd.uptime(http), igd.wan_bytes(http));
    info.uptime_sec = up;
    if let Some((rx, tx)) = bytes {
        info.bytes_in = Some(rx);
        info.bytes_out = Some(tx);
    }
    info
}

/// Counter delta that tolerates 32-bit wrap-around (many routers use 32-bit counters).
pub fn counter_delta(before: u64, after: u64) -> u64 {
    if after >= before {
        after - before
    } else if before <= u32::MAX as u64 {
        (u32::MAX as u64 - before) + after + 1
    } else {
        0
    }
}

/// Inputs for the "someone is downloading" verdict.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BusyCounters {
    pub seconds: f64,
    pub router_rx: u64,
    pub router_tx: u64,
    pub pc_rx: u64,
    pub pc_tx: u64,
}

/// Pure verdict from counter deltas. `capacity_mbps` = what the user pays for, when known.
pub fn busy_from_counters(c: BusyCounters, capacity_mbps: Option<f64>) -> BusyInfo {
    let secs = c.seconds.max(0.1);
    let down = (c.router_rx.saturating_sub(c.pc_rx)) as f64 * 8.0 / secs / 1e6;
    let up = (c.router_tx.saturating_sub(c.pc_tx)) as f64 * 8.0 / secs / 1e6;
    let (busy, note) = match capacity_mbps {
        Some(cap) if cap > 0.0 => {
            let pct = down / cap * 100.0;
            (pct > 30.0, format!("Other devices are using about {:.0} Mbps ({:.0}% of your {:.0} Mbps plan) right now.", down, pct, cap))
        }
        _ => (down >= 10.0 || up >= 3.0, format!("Other devices are using about {down:.1} Mbps down and {up:.1} Mbps up right now.")),
    };
    BusyInfo { method: "upnp-counters".into(), down_mbps: Some(round1(down)), up_mbps: Some(round1(up)), busy, note }
}

/// Pure verdict from router pings against its idle baseline.
pub fn busy_from_router_ping(samples: &[Option<f64>], baseline_ms: Option<f64>) -> Option<BusyInfo> {
    let got: Vec<f64> = samples.iter().flatten().copied().collect();
    if got.len() < 5 {
        return None;
    }
    let med = median(&got)?;
    let base = baseline_ms.unwrap_or_else(|| got.iter().copied().fold(f64::INFINITY, f64::min));
    let rise = med - base;
    let busy = rise >= base.max(5.0);
    let note = if busy {
        format!("Your router answers {rise:.0} ms slower than normal — something on your network may be busy (estimated from router ping).")
    } else {
        "Your router answers at its normal speed (estimated from router ping).".to_string()
    };
    Some(BusyInfo { method: "router-ping".into(), down_mbps: None, up_mbps: None, busy, note })
}

/// Measure busy-ness: UPnP counters sampled ~2 s apart minus this PC's own traffic; falls back to
/// router ping; else "unavailable".
pub async fn busy(http: &reqwest::Client, igd: Option<&upnp::Igd>, pc_interface: Option<&str>, router: Option<&crate::probe::Probe>, baseline_ms: Option<f64>, capacity_mbps: Option<f64>) -> BusyInfo {
    if let Some(igd) = igd {
        let pc_before = match pc_interface {
            Some(i) => crate::link::counters(i).await,
            None => None,
        };
        let t0 = Instant::now();
        if let Some((rx0, tx0)) = igd.wan_bytes(http).await {
            tokio::time::sleep(Duration::from_secs(2)).await;
            if let Some((rx1, tx1)) = igd.wan_bytes(http).await {
                let secs = t0.elapsed().as_secs_f64();
                let pc_after = match pc_interface {
                    Some(i) => crate::link::counters(i).await,
                    None => None,
                };
                let (pc_rx, pc_tx) = match (pc_before, pc_after) {
                    (Some(a), Some(b)) => (b.bytes_in.saturating_sub(a.bytes_in), b.bytes_out.saturating_sub(a.bytes_out)),
                    _ => (0, 0),
                };
                let (drx, dtx) = (counter_delta(rx0, rx1), counter_delta(tx0, tx1));
                // Counters that never move are not real counters.
                if drx > 0 || dtx > 0 {
                    return busy_from_counters(BusyCounters { seconds: secs, router_rx: drx, router_tx: dtx, pc_rx, pc_tx }, capacity_mbps);
                }
            }
        }
    }
    if let Some(probe) = router {
        let mut samples = Vec::new();
        for _ in 0..20 {
            samples.push(probe.once(Duration::from_millis(500)).await);
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if let Some(b) = busy_from_router_ping(&samples, baseline_ms) {
            return b;
        }
    }
    BusyInfo { method: "unavailable".into(), down_mbps: None, up_mbps: None, busy: false, note: "Your router does not share traffic numbers, so we could not check.".into() }
}

// ------------------------------------------------------------------ DNS / IPv6 / MTU / VPN

/// Time the system resolver and three public resolvers, 5 lookups each.
pub async fn dns_timings() -> Vec<DnsTiming> {
    let system = crate::link::dns_servers().await.into_iter().find(|s| s.is_ipv4());
    let mut list: Vec<(IpAddr, &str)> = Vec::new();
    if let Some(s) = system {
        list.push((s, "Your current DNS"));
    }
    for (ip, label) in [("1.1.1.1", "Cloudflare"), ("8.8.8.8", "Google"), ("9.9.9.9", "Quad9")] {
        if let Ok(ip) = ip.parse() {
            list.push((ip, label));
        }
    }
    let futs = list.into_iter().map(|(ip, label)| dns::time_resolver(ip, label, &dns::TIMING_NAMES, Duration::from_secs(2)));
    futures::future::join_all(futs).await
}

/// IPv6: global address present? Then a real TCP connect to Cloudflare over IPv6.
pub async fn ipv6_status() -> Ipv6Status {
    let addrs = crate::link::global_ipv6().await;
    let Some(addr) = addrs.first().copied() else {
        return Ipv6Status { status: "not-provided".into(), address: None };
    };
    let target: SocketAddr = SocketAddr::new(IpAddr::V6(std::net::Ipv6Addr::new(0x2606, 0x4700, 0x4700, 0, 0, 0, 0, 0x1111)), 443);
    for _ in 0..2 {
        if crate::probe::tcp_connect_rtt(target, Duration::from_secs(3)).await.is_some() {
            return Ipv6Status { status: "working".into(), address: Some(addr.to_string()) };
        }
    }
    Ipv6Status { status: "broken".into(), address: Some(addr.to_string()) }
}

pub fn vpn_info(route: Option<&crate::link::RouteInfo>) -> VpnInfo {
    match route.and_then(crate::link::vpn_name_for_route) {
        Some(name) => VpnInfo { active: true, name: Some(name), added_ms_estimate: None },
        None => VpnInfo { active: false, name: None, added_ms_estimate: None },
    }
}

pub async fn vpn() -> VpnInfo {
    let r = crate::link::route_to(Ipv4Addr::new(1, 1, 1, 1)).await;
    vpn_info(r.as_ref())
}

/// Turn a measured path MTU into the contract shape.
pub fn mtu_result(path_mtu: Option<u32>) -> MtuResult {
    match path_mtu {
        None => MtuResult { path_mtu: None, ok: true, note: "Could not test the packet size (ping with 'don't fragment' was blocked).".into() },
        Some(m) if m >= 1500 => MtuResult { path_mtu: Some(m), ok: true, note: "Full-size packets (1500 bytes) get through. Normal.".into() },
        Some(m) if m >= 1400 => MtuResult { path_mtu: Some(m), ok: true, note: format!("Largest packet is {m} bytes (normal for PPPoE / fibre logins).") },
        Some(m) => MtuResult { path_mtu: Some(m), ok: false, note: format!("Largest packet is only {m} bytes. This can break some games, VPNs and websites.") },
    }
}

/// Binary search of the largest packet (IP total length) in 1280..=1500 that crosses the path
/// without fragmentation. `fits(total_len)` returns Some(true/false), or None when it cannot tell.
pub async fn search_mtu<F, Fut>(mut fits: F) -> Option<u32>
where
    F: FnMut(u32) -> Fut,
    Fut: std::future::Future<Output = Option<bool>>,
{
    if fits(1500).await? {
        return Some(1500);
    }
    if !fits(1280).await? {
        return None;
    }
    let (mut lo, mut hi) = (1280u32, 1500u32); // lo fits, hi does not
    while hi - lo > 1 {
        let mid = (lo + hi) / 2;
        match fits(mid).await {
            Some(true) => lo = mid,
            Some(false) => hi = mid,
            None => return Some(lo),
        }
    }
    Some(lo)
}

/// Path MTU towards 1.1.1.1.
pub async fn path_mtu(pinger: Option<&IcmpPinger>) -> MtuResult {
    let dst = Ipv4Addr::new(1, 1, 1, 1);
    // First make sure plain ping works at all, otherwise "too big" and "blocked" look the same.
    let reachable = match pinger {
        Some(p) => p.echo(dst, None, Duration::from_secs(1)).await.ok().flatten().map(|r| r.kind == EchoKind::Reply).unwrap_or(false),
        None => false,
    };
    if !reachable {
        return mtu_result(None);
    }
    #[cfg(windows)]
    let found = {
        let p = pinger.cloned();
        search_mtu(move |total| {
            let p = p.clone();
            async move {
                let p = p?;
                let payload = total.saturating_sub(28) as usize;
                let mut ok = None;
                for _ in 0..2 {
                    match p.echo_df(dst, payload, Duration::from_millis(1000)).await {
                        Ok(Some(r)) if r.kind == EchoKind::Reply => return Some(true),
                        Ok(Some(r)) if r.kind == EchoKind::PacketTooBig => return Some(false),
                        Ok(None) => ok = Some(false),
                        _ => {}
                    }
                }
                ok
            }
        })
        .await
    };
    #[cfg(unix)]
    let found = search_mtu(|total| async move {
        let payload = total.saturating_sub(28).to_string();
        #[cfg(target_os = "macos")]
        let args = ["-D", "-s", payload.as_str(), "-c", "1", "-t", "1", "1.1.1.1"];
        #[cfg(not(target_os = "macos"))]
        let args = ["-M", "do", "-s", payload.as_str(), "-c", "1", "-W", "1", "1.1.1.1"];
        for _ in 0..2 {
            match crate::util::run_command_any(ping_binary(), &args, Duration::from_secs(3)).await {
                Some((0, _)) => return Some(true),
                Some(_) => continue,
                None => return None,
            }
        }
        Some(false)
    })
    .await;
    mtu_result(found)
}

#[cfg(unix)]
fn ping_binary() -> &'static str {
    if std::path::Path::new("/sbin/ping").exists() {
        "/sbin/ping"
    } else {
        "ping"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use stun::StunAnswer;

    fn ans(server: &str, mapped: &str) -> StunAnswer {
        StunAnswer { server: server.parse().unwrap(), mapped: mapped.parse().unwrap() }
    }

    #[test]
    fn nat_classification() {
        let local: Option<SocketAddr> = Some("192.168.1.10:50000".parse().unwrap());
        let lip = Some("192.168.1.10".parse().unwrap());
        // no answers
        assert_eq!(classify_nat(local, lip, &[], false), ("unknown".into(), "unknown".into(), None));
        // same mapping from two servers
        let same = [ans("74.125.1.1:19302", "39.1.1.1:41000"), ans("74.125.2.2:19302", "39.1.1.1:41000")];
        let (m, t, p) = classify_nat(local, lip, &same, false);
        assert_eq!((m.as_str(), t.as_str()), ("endpoint-independent", "moderate"));
        assert_eq!(p, Some("39.1.1.1".parse().unwrap()));
        assert_eq!(classify_nat(local, lip, &same, true).1, "open");
        // different ports per destination, no same-IP pair
        let diff = [ans("74.125.1.1:19302", "39.1.1.1:41000"), ans("74.125.2.2:19302", "39.1.1.1:41007")];
        assert_eq!(classify_nat(local, lip, &diff, true), ("unknown".into(), "strict".into(), Some("39.1.1.1".parse().unwrap())));
        // same IP, other port → can tell
        let apd = [ans("1.2.3.4:3478", "39.1.1.1:41000"), ans("1.2.3.4:3479", "39.1.1.1:41001"), ans("5.6.7.8:3478", "39.1.1.1:41002")];
        assert_eq!(classify_nat(local, lip, &apd, false).0, "address-port-dependent");
        let ad = [ans("1.2.3.4:3478", "39.1.1.1:41000"), ans("1.2.3.4:3479", "39.1.1.1:41000"), ans("5.6.7.8:3478", "39.1.1.1:41002")];
        assert_eq!(classify_nat(local, lip, &ad, false).0, "address-dependent");
        // single answer
        assert_eq!(classify_nat(local, lip, &same[..1], false).0, "unknown");
        // no NAT
        let pubip = Some("39.1.1.1".parse().unwrap());
        let direct = [ans("74.125.1.1:19302", "39.1.1.1:50000")];
        assert_eq!(classify_nat(Some("39.1.1.1:50000".parse().unwrap()), pubip, &direct, false).1, "open");
    }

    #[test]
    fn cgnat_classification() {
        let lip: Option<IpAddr> = Some("192.168.1.10".parse().unwrap());
        let pub_ip: Option<IpAddr> = Some("39.1.1.1".parse().unwrap());
        assert_eq!(classify_cgnat(lip, Some("100.70.1.2".parse().unwrap()), pub_ip, true, None, false), ("yes".into(), Some(false)));
        assert_eq!(classify_cgnat(lip, Some("192.168.100.2".parse().unwrap()), pub_ip, true, None, false), ("unknown".into(), Some(true)));
        assert_eq!(classify_cgnat(lip, Some("39.1.1.1".parse().unwrap()), pub_ip, true, None, false), ("no".into(), Some(false)));
        assert_eq!(classify_cgnat(lip, Some("39.9.9.9".parse().unwrap()), pub_ip, true, None, false), ("likely".into(), Some(false)));
        assert_eq!(classify_cgnat(lip, None, pub_ip, false, None, false), ("unknown".into(), None));
        assert_eq!(classify_cgnat(lip, None, pub_ip, false, Some("100.64.0.1".parse().unwrap()), false), ("likely".into(), None));
        assert_eq!(classify_cgnat(lip, None, pub_ip, false, None, true), ("likely".into(), None));
        assert_eq!(classify_cgnat(pub_ip, None, pub_ip, false, None, false), ("no".into(), Some(false)));
    }

    #[test]
    fn counters_and_busy() {
        assert_eq!(counter_delta(100, 250), 150);
        assert_eq!(counter_delta(u32::MAX as u64 - 9, 10), 20, "32-bit wrap");
        assert_eq!(counter_delta(u64::MAX - 5, 3), 0, "64-bit reset is ignored");
        // 25 MB/2 s through the router, 5 MB of it ours -> 80 Mbps of others
        let c = BusyCounters { seconds: 2.0, router_rx: 25_000_000, router_tx: 1_000_000, pc_rx: 5_000_000, pc_tx: 1_000_000 };
        let b = busy_from_counters(c, Some(100.0));
        assert_eq!(b.method, "upnp-counters");
        assert_eq!(b.down_mbps, Some(80.0));
        assert!(b.busy);
        let quiet = busy_from_counters(BusyCounters { seconds: 2.0, router_rx: 200_000, router_tx: 0, pc_rx: 100_000, pc_tx: 0 }, None);
        assert!(!quiet.busy);
        assert_eq!(quiet.down_mbps, Some(0.4));
    }

    #[test]
    fn router_ping_busy() {
        let calm: Vec<Option<f64>> = (0..20).map(|_| Some(2.0)).collect();
        assert!(!busy_from_router_ping(&calm, Some(2.0)).unwrap().busy);
        let loaded: Vec<Option<f64>> = (0..20).map(|i| Some(20.0 + i as f64)).collect();
        let b = busy_from_router_ping(&loaded, Some(2.0)).unwrap();
        assert!(b.busy);
        assert_eq!(b.method, "router-ping");
        assert!(busy_from_router_ping(&[None, None, Some(1.0)], None).is_none());
    }

    #[test]
    fn mtu_notes() {
        assert!(mtu_result(Some(1500)).ok);
        assert!(mtu_result(Some(1492)).ok);
        assert!(!mtu_result(Some(1380)).ok);
        assert_eq!(mtu_result(None).path_mtu, None);
    }

    #[tokio::test]
    async fn mtu_binary_search() {
        for real in [1500u32, 1492, 1400, 1300, 1280] {
            let got = search_mtu(|t| async move { Some(t <= real) }).await;
            assert_eq!(got, Some(real));
        }
        assert_eq!(search_mtu(|_| async { Some(false) }).await, None);
        assert_eq!(search_mtu(|_| async { None }).await, None);
    }

    #[test]
    fn vpn_from_route() {
        let r = crate::link::RouteInfo { interface: "utun3".into(), ..Default::default() };
        assert!(vpn_info(Some(&r)).active);
        let r = crate::link::RouteInfo { interface: "en0".into(), description: Some("Wi-Fi".into()), ..Default::default() };
        assert!(!vpn_info(Some(&r)).active);
        assert!(!vpn_info(None).active);
    }
}
