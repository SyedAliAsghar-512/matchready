//! Best-effort link facts for other Unix systems (Linux). Not a shipping platform; kept so the
//! crate builds and the engine degrades gracefully in CI containers.

use super::{classify_kind, no_link, parse_resolv_conf, IfCounters, LinkSnapshot, RouteInfo};
use crate::util::is_global_v6;
use mrtypes::{LinkInfo, OtherInterface};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

fn read(path: &str) -> Option<String> {
    std::fs::read_to_string(path).ok().map(|s| s.trim().to_string())
}

/// Default route from /proc/net/route: (interface, gateway).
fn default_route() -> Option<(String, Option<Ipv4Addr>)> {
    let text = std::fs::read_to_string("/proc/net/route").ok()?;
    for line in text.lines().skip(1) {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() > 3 && f[1] == "00000000" {
            let gw = u32::from_str_radix(f[2], 16).ok().map(|g| Ipv4Addr::from(g.to_le_bytes()));
            return Some((f[0].to_string(), gw.filter(|g| !g.is_unspecified())));
        }
    }
    None
}

fn addrs_of(name: &str) -> (Vec<Ipv4Addr>, Vec<Ipv6Addr>) {
    let mut v4 = Vec::new();
    let mut v6 = Vec::new();
    let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: freed below with freeifaddrs.
    if unsafe { libc::getifaddrs(&mut head) } != 0 {
        return (v4, v6);
    }
    let mut cur = head;
    while !cur.is_null() {
        // SAFETY: valid list node.
        let ifa = unsafe { &*cur };
        // SAFETY: NUL-terminated name owned by the list.
        let n = unsafe { std::ffi::CStr::from_ptr(ifa.ifa_name) }.to_string_lossy();
        if (name.is_empty() || n == name) && !ifa.ifa_addr.is_null() {
            // SAFETY: family decides the concrete sockaddr type.
            let fam = unsafe { (*ifa.ifa_addr).sa_family } as i32;
            if fam == libc::AF_INET {
                // SAFETY: AF_INET → sockaddr_in.
                let s = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
                v4.push(Ipv4Addr::from(u32::from_be(s.sin_addr.s_addr)));
            } else if fam == libc::AF_INET6 {
                // SAFETY: AF_INET6 → sockaddr_in6.
                let s = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in6) };
                v6.push(Ipv6Addr::from(s.sin6_addr.s6_addr));
            }
        }
        cur = ifa.ifa_next;
    }
    // SAFETY: head came from getifaddrs.
    unsafe { libc::freeifaddrs(head) };
    (v4, v6)
}

fn kind_of(name: &str) -> &'static str {
    if std::path::Path::new(&format!("/sys/class/net/{name}/wireless")).exists() {
        "wifi"
    } else {
        classify_kind(name, None)
    }
}

pub async fn snapshot() -> LinkSnapshot {
    let others: Vec<OtherInterface> = std::fs::read_dir("/sys/class/net")
        .map(|d| {
            d.filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| n != "lo")
                .map(|n| OtherInterface { up: read(&format!("/sys/class/net/{n}/operstate")).as_deref() == Some("up"), kind: kind_of(&n).into(), name: n })
                .collect()
        })
        .unwrap_or_default();
    let Some((iface, gw)) = default_route() else {
        return LinkSnapshot { info: no_link(others), counters: None };
    };
    let c = counters(&iface).await;
    let speed = read(&format!("/sys/class/net/{iface}/speed")).and_then(|s| s.parse::<f64>().ok()).filter(|s| *s > 0.0);
    let duplex = read(&format!("/sys/class/net/{iface}/duplex")).filter(|d| d == "full" || d == "half");
    let kind = kind_of(&iface);
    let (v4, _) = addrs_of(&iface);
    let info = LinkInfo {
        kind: kind.into(),
        interface_name: iface.clone(),
        display_name: iface.clone(),
        connected: read(&format!("/sys/class/net/{iface}/operstate")).as_deref() != Some("down"),
        speed_mbps: if kind == "wifi" { None } else { speed },
        duplex: if kind == "wifi" { None } else { duplex },
        local_ip: v4.first().map(|a| a.to_string()),
        gateway: gw.map(|g| g.to_string()),
        errors_in: c.map(|c| c.errors_in),
        errors_out: c.map(|c| c.errors_out),
        other_interfaces: others.into_iter().filter(|o| o.name != iface).collect(),
    };
    LinkSnapshot { info, counters: c }
}

pub async fn counters(interface: &str) -> Option<IfCounters> {
    let r = |f: &str| read(&format!("/sys/class/net/{interface}/statistics/{f}")).and_then(|s| s.parse::<u64>().ok());
    Some(IfCounters { bytes_in: r("rx_bytes")?, bytes_out: r("tx_bytes")?, errors_in: r("rx_errors").unwrap_or(0), errors_out: r("tx_errors").unwrap_or(0) })
}

pub async fn route_to(_dst: Ipv4Addr) -> Option<RouteInfo> {
    let (iface, gw) = default_route()?;
    Some(RouteInfo { interface: iface, gateway: gw.map(IpAddr::V4), source: None, description: None, if_type: None })
}

pub async fn dns_servers() -> Vec<IpAddr> {
    tokio::fs::read_to_string("/etc/resolv.conf").await.map(|t| parse_resolv_conf(&t)).unwrap_or_default()
}

pub async fn global_ipv6() -> Vec<Ipv6Addr> {
    addrs_of("").1.into_iter().filter(|a| is_global_v6(*a)).collect()
}

pub async fn has_wifi_radio() -> bool {
    std::fs::read_dir("/sys/class/net").map(|d| d.filter_map(|e| e.ok()).any(|e| e.path().join("wireless").exists())).unwrap_or(false)
}

pub fn is_admin() -> bool {
    // SAFETY: no preconditions.
    unsafe { libc::geteuid() == 0 }
}

pub async fn os_version() -> String {
    read("/proc/sys/kernel/osrelease").unwrap_or_else(|| "unknown".into())
}
