//! macOS link facts.

use super::{classify_kind, no_link, parse_hardware_ports, parse_ifconfig, parse_resolv_conf, parse_route_get, IfCounters, LinkSnapshot, RouteInfo};
use crate::util::{is_global_v6, run_command};
use mrtypes::{LinkInfo, OtherInterface};
use std::collections::{BTreeMap, HashMap};
use std::ffi::CStr;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::time::Duration;

const CMD_TIMEOUT: Duration = Duration::from_secs(4);

#[derive(Debug, Default, Clone)]
struct IfAddrs {
    flags: u32,
    v4: Vec<Ipv4Addr>,
    v6: Vec<Ipv6Addr>,
}

/// Interface name → flags + addresses, via getifaddrs.
fn interfaces() -> BTreeMap<String, IfAddrs> {
    let mut out: BTreeMap<String, IfAddrs> = BTreeMap::new();
    let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs allocates a list we free with freeifaddrs below.
    if unsafe { libc::getifaddrs(&mut head) } != 0 {
        return out;
    }
    let mut cur = head;
    while !cur.is_null() {
        // SAFETY: cur is a valid node of the list returned by getifaddrs.
        let ifa = unsafe { &*cur };
        if !ifa.ifa_name.is_null() {
            // SAFETY: ifa_name is a NUL-terminated C string owned by the list.
            let name = unsafe { CStr::from_ptr(ifa.ifa_name) }.to_string_lossy().into_owned();
            let entry = out.entry(name).or_default();
            entry.flags = ifa.ifa_flags;
            if !ifa.ifa_addr.is_null() {
                // SAFETY: ifa_addr points to a sockaddr whose family tells its real type.
                let family = unsafe { (*ifa.ifa_addr).sa_family } as i32;
                if family == libc::AF_INET {
                    // SAFETY: family is AF_INET, so this is a sockaddr_in.
                    let sin = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
                    entry.v4.push(Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr)));
                } else if family == libc::AF_INET6 {
                    // SAFETY: family is AF_INET6, so this is a sockaddr_in6.
                    let sin6 = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in6) };
                    entry.v6.push(Ipv6Addr::from(sin6.sin6_addr.s6_addr));
                }
            }
        }
        cur = ifa.ifa_next;
    }
    // SAFETY: head came from getifaddrs.
    unsafe { libc::freeifaddrs(head) };
    out
}

/// 64-bit counters for every interface via sysctl(NET_RT_IFLIST2).
fn all_counters() -> HashMap<String, IfCounters> {
    let mut out = HashMap::new();
    let mut mib = [libc::CTL_NET, libc::PF_ROUTE, 0, 0, libc::NET_RT_IFLIST2, 0];
    let mut len: libc::size_t = 0;
    // SAFETY: size query with a null buffer.
    if unsafe { libc::sysctl(mib.as_mut_ptr(), 6, std::ptr::null_mut(), &mut len, std::ptr::null_mut(), 0) } != 0 || len == 0 {
        return out;
    }
    let mut buf = vec![0u8; len + 4096];
    let mut len2 = buf.len();
    // SAFETY: buf has len2 bytes of writable space.
    if unsafe { libc::sysctl(mib.as_mut_ptr(), 6, buf.as_mut_ptr() as *mut libc::c_void, &mut len2, std::ptr::null_mut(), 0) } != 0 {
        return out;
    }
    let buf = &buf[..len2.min(buf.len())];
    let mut off = 0usize;
    let hdr_size = std::mem::size_of::<libc::if_msghdr2>();
    while off + 4 <= buf.len() {
        let msglen = u16::from_ne_bytes([buf[off], buf[off + 1]]) as usize;
        if msglen == 0 || off + msglen > buf.len() {
            break;
        }
        let typ = buf[off + 3] as i32;
        if typ == libc::RTM_IFINFO2 && msglen >= hdr_size {
            // SAFETY: the message is at least hdr_size bytes; read_unaligned copes with packing.
            let m: libc::if_msghdr2 = unsafe { std::ptr::read_unaligned(buf[off..].as_ptr() as *const libc::if_msghdr2) };
            let idx = m.ifm_index as u32;
            let mut name_buf = [0 as libc::c_char; libc::IF_NAMESIZE];
            // SAFETY: name_buf is IF_NAMESIZE bytes as required by if_indextoname.
            let p = unsafe { libc::if_indextoname(idx, name_buf.as_mut_ptr()) };
            if !p.is_null() {
                // SAFETY: if_indextoname wrote a NUL-terminated name.
                let name = unsafe { CStr::from_ptr(name_buf.as_ptr()) }.to_string_lossy().into_owned();
                let d = m.ifm_data;
                out.insert(
                    name,
                    IfCounters { bytes_in: d.ifi_ibytes, bytes_out: d.ifi_obytes, errors_in: d.ifi_ierrors, errors_out: d.ifi_oerrors },
                );
            }
        }
        off += msglen;
    }
    out
}

async fn hardware_ports() -> HashMap<String, String> {
    match run_command("/usr/sbin/networksetup", &["-listallhardwareports"], CMD_TIMEOUT).await {
        Some(t) => parse_hardware_ports(&t),
        None => HashMap::new(),
    }
}

async fn route_get(dst: &str) -> Option<(Option<IpAddr>, String)> {
    let text = run_command("/sbin/route", &["-n", "get", dst], CMD_TIMEOUT).await?;
    parse_route_get(&text)
}

fn is_up(flags: u32) -> bool {
    (flags & libc::IFF_UP as u32) != 0 && (flags & libc::IFF_RUNNING as u32) != 0
}

fn kind_for_other(name: &str, port: Option<&String>) -> String {
    if name.starts_with("utun") || name.starts_with("ipsec") || name.starts_with("ppp") {
        return "tunnel".into();
    }
    classify_kind(name, port.map(String::as_str)).to_string()
}

pub async fn snapshot() -> LinkSnapshot {
    let (route, ports) = tokio::join!(route_get("default"), hardware_ports());
    let ifs = interfaces();
    let counters = all_counters();
    let default_if = route.as_ref().map(|(_, i)| i.clone());
    let other: Vec<OtherInterface> = ifs
        .iter()
        .filter(|(n, a)| {
            const SYSTEM: &[&str] = &["lo", "gif", "stf", "anpi", "ap", "awdl", "llw"];
            Some(*n) != default_if.as_ref() && !SYSTEM.iter().any(|p| n.starts_with(p)) && (!a.v4.is_empty() || ports.contains_key(*n))
        })
        .map(|(n, a)| OtherInterface { name: n.clone(), kind: kind_for_other(n, ports.get(n)), up: is_up(a.flags) && (!a.v4.is_empty() || !a.v6.is_empty()) })
        .collect();
    let Some((gateway, iface)) = route else {
        return LinkSnapshot { info: no_link(other), counters: None };
    };
    let port = ports.get(&iface).cloned();
    let kind = classify_kind(&iface, port.as_deref());
    let facts = match run_command("/sbin/ifconfig", &[&iface], CMD_TIMEOUT).await {
        Some(t) => parse_ifconfig(&t),
        None => Default::default(),
    };
    let addrs = ifs.get(&iface).cloned().unwrap_or_default();
    let c = counters.get(&iface).copied();
    let info = LinkInfo {
        kind: kind.to_string(),
        interface_name: iface.clone(),
        display_name: port.clone().unwrap_or_else(|| iface.clone()),
        connected: facts.active.unwrap_or(true) && is_up(addrs.flags),
        // Wi-Fi has no fixed link speed; the Wi-Fi scan reports its transmit rate.
        speed_mbps: if kind == "wifi" { None } else { facts.speed_mbps },
        duplex: if kind == "wifi" { None } else { facts.duplex },
        local_ip: addrs.v4.first().map(|a| a.to_string()),
        gateway: gateway.map(|g| g.to_string()),
        errors_in: c.map(|c| c.errors_in),
        errors_out: c.map(|c| c.errors_out),
        other_interfaces: other,
    };
    LinkSnapshot { info, counters: c }
}

pub async fn counters(interface: &str) -> Option<IfCounters> {
    all_counters().get(interface).copied()
}

pub async fn route_to(dst: Ipv4Addr) -> Option<RouteInfo> {
    let (gw, iface) = route_get(&dst.to_string()).await?;
    let ports = hardware_ports().await;
    let source = interfaces().get(&iface).and_then(|a| a.v4.first().copied()).map(IpAddr::V4);
    Some(RouteInfo { description: ports.get(&iface).cloned(), interface: iface, gateway: gw, source, if_type: None })
}

pub async fn dns_servers() -> Vec<IpAddr> {
    if let Ok(text) = tokio::fs::read_to_string("/etc/resolv.conf").await {
        let v = parse_resolv_conf(&text);
        if !v.is_empty() {
            return v;
        }
    }
    // scutil --dns lists "nameserver[0] : 192.168.1.1"
    match run_command("/usr/sbin/scutil", &["--dns"], CMD_TIMEOUT).await {
        Some(t) => {
            let mut v: Vec<IpAddr> = Vec::new();
            for line in t.lines() {
                let l = line.trim();
                if l.starts_with("nameserver[") {
                    if let Ok(ip) = l.split(':').skip(1).collect::<Vec<_>>().join(":").trim().parse::<IpAddr>() {
                        if !v.contains(&ip) {
                            v.push(ip);
                        }
                    }
                }
            }
            v
        }
        None => vec![],
    }
}

pub async fn global_ipv6() -> Vec<Ipv6Addr> {
    let mut v: Vec<Ipv6Addr> = interfaces()
        .iter()
        .filter(|(n, a)| is_up(a.flags) && !n.starts_with("utun") && !n.starts_with("lo"))
        .flat_map(|(_, a)| a.v6.clone())
        .filter(|a| is_global_v6(*a))
        .collect();
    v.dedup();
    v
}

pub async fn has_wifi_radio() -> bool {
    hardware_ports().await.values().any(|p| {
        let p = p.to_ascii_lowercase();
        p.contains("wi-fi") || p.contains("airport")
    })
}

pub fn is_admin() -> bool {
    // SAFETY: geteuid has no preconditions.
    unsafe { libc::geteuid() == 0 }
}

pub async fn os_version() -> String {
    run_command("/usr/bin/sw_vers", &["-productVersion"], CMD_TIMEOUT).await.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| "unknown".into())
}
