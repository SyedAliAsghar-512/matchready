//! The PC's own connection: default-route interface, gateway, local IP, wired/Wi-Fi, link speed,
//! duplex, error counters, other interfaces, DNS servers, IPv6 addresses and environment facts.
//!
//! macOS: `route -n get`, `networksetup -listallhardwareports`, `ifconfig <if>` (media line),
//! getifaddrs (addresses) and sysctl NET_RT_IFLIST2 (64-bit byte / error counters).
//! Windows: GetBestRoute2, GetIfEntry2 / GetIfTable2 (MIB_IF_ROW2) and GetAdaptersAddresses.

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use macos as platform;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
use self::windows as platform;

#[cfg(all(unix, not(target_os = "macos")))]
mod linux;
#[cfg(all(unix, not(target_os = "macos")))]
use linux as platform;

use mrtypes::{LinkInfo, OtherInterface};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Byte and error counters of one interface.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct IfCounters {
    pub bytes_in: u64,
    pub bytes_out: u64,
    pub errors_in: u64,
    pub errors_out: u64,
}

/// Which interface a destination is routed through.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RouteInfo {
    pub interface: String,
    pub gateway: Option<IpAddr>,
    pub source: Option<IpAddr>,
    /// Adapter description / hardware port name when known.
    pub description: Option<String>,
    /// Windows IfType (6 ethernet, 71 wifi, 23 ppp, 53 virtual, 131 tunnel).
    pub if_type: Option<u32>,
}

/// LinkInfo plus counters at the time of the snapshot.
#[derive(Debug, Clone, PartialEq)]
pub struct LinkSnapshot {
    pub info: LinkInfo,
    pub counters: Option<IfCounters>,
}

/// Current default-route link. Never fails: no route gives `kind: "none"`.
pub async fn snapshot() -> LinkSnapshot {
    platform::snapshot().await
}

pub async fn link_info() -> LinkInfo {
    snapshot().await.info
}

/// Counters for an interface by name (macOS device name / Windows alias).
pub async fn counters(interface: &str) -> Option<IfCounters> {
    platform::counters(interface).await
}

/// Route actually used to reach `dst` (catches VPNs that install 0/1 + 128/1 routes).
pub async fn route_to(dst: Ipv4Addr) -> Option<RouteInfo> {
    platform::route_to(dst).await
}

/// DNS servers the system resolver uses.
pub async fn dns_servers() -> Vec<IpAddr> {
    platform::dns_servers().await
}

/// Global unicast IPv6 addresses on any interface.
pub async fn global_ipv6() -> Vec<Ipv6Addr> {
    platform::global_ipv6().await
}

pub async fn has_wifi_radio() -> bool {
    platform::has_wifi_radio().await
}

pub fn is_admin() -> bool {
    platform::is_admin()
}

pub async fn os_version() -> String {
    platform::os_version().await
}

/// An empty "no connection" LinkInfo.
pub fn no_link(other: Vec<OtherInterface>) -> LinkInfo {
    LinkInfo {
        kind: "none".into(),
        interface_name: String::new(),
        display_name: "No connection".into(),
        connected: false,
        speed_mbps: None,
        duplex: None,
        local_ip: None,
        gateway: None,
        errors_in: None,
        errors_out: None,
        other_interfaces: other,
    }
}

// ------------------------------------------------------------------ pure parsers (all platforms)

/// Parse `route -n get <dst>` output into (gateway, interface).
pub fn parse_route_get(text: &str) -> Option<(Option<IpAddr>, String)> {
    let mut gw = None;
    let mut iface = None;
    for line in text.lines() {
        let line = line.trim();
        if let Some(v) = line.strip_prefix("gateway:") {
            gw = v.trim().parse::<IpAddr>().ok();
        } else if let Some(v) = line.strip_prefix("interface:") {
            let v = v.trim();
            if !v.is_empty() {
                iface = Some(v.to_string());
            }
        }
    }
    iface.map(|i| (gw, i))
}

/// Parse `networksetup -listallhardwareports` into device → port name.
pub fn parse_hardware_ports(text: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut port: Option<String> = None;
    for line in text.lines() {
        let line = line.trim();
        if let Some(v) = line.strip_prefix("Hardware Port:") {
            port = Some(v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("Device:") {
            if let Some(p) = port.take() {
                map.insert(v.trim().to_string(), p);
            }
        }
    }
    map
}

/// Parsed `ifconfig <if>` facts.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct IfconfigFacts {
    pub speed_mbps: Option<f64>,
    pub duplex: Option<String>,
    pub active: Option<bool>,
    pub mtu: Option<u32>,
}

/// Parse the media / status / mtu lines of `ifconfig <if>`.
/// "media: autoselect (1000baseT <full-duplex>)" → 1000 Mbps, full duplex.
pub fn parse_ifconfig(text: &str) -> IfconfigFacts {
    let mut f = IfconfigFacts::default();
    for line in text.lines() {
        let l = line.trim();
        if let Some(m) = l.strip_prefix("media:") {
            f.speed_mbps = parse_media_speed(m);
            let lower = m.to_ascii_lowercase();
            if lower.contains("full-duplex") {
                f.duplex = Some("full".into());
            } else if lower.contains("half-duplex") {
                f.duplex = Some("half".into());
            }
        } else if let Some(s) = l.strip_prefix("status:") {
            f.active = Some(s.trim() == "active");
        }
        if let Some(idx) = l.find(" mtu ") {
            f.mtu = l[idx + 5..].split_whitespace().next().and_then(|v| v.parse().ok());
        }
    }
    f
}

fn parse_media_speed(media: &str) -> Option<f64> {
    let lower = media.to_ascii_lowercase();
    let idx = lower.find("base")?;
    let before = &lower[..idx];
    let token: String = before.chars().rev().take_while(|c| c.is_ascii_alphanumeric() || *c == '.').collect::<String>().chars().rev().collect();
    let (num, giga) = match token.strip_suffix('g') {
        Some(n) => (n, true),
        None => (token.as_str(), false),
    };
    let v: f64 = num.parse().ok()?;
    Some(if giga { v * 1000.0 } else { v })
}

/// Parse `nameserver` lines of resolv.conf.
pub fn parse_resolv_conf(text: &str) -> Vec<IpAddr> {
    text.lines()
        .filter_map(|l| {
            let l = l.trim();
            let rest = l.strip_prefix("nameserver")?;
            let v = rest.split_whitespace().next()?;
            let v = v.split('%').next().unwrap_or(v);
            v.parse().ok()
        })
        .collect()
}

/// Classify a macOS interface from its hardware-port name / device name.
pub fn classify_kind(device: &str, port_name: Option<&str>) -> &'static str {
    if let Some(p) = port_name {
        let p = p.to_ascii_lowercase();
        if p.contains("wi-fi") || p.contains("airport") || p.contains("wlan") || p.contains("wireless") {
            return "wifi";
        }
        if p.contains("iphone") || p.contains("bluetooth") || p.contains("bridge") || p.contains("vpn") {
            return "other";
        }
        if p.contains("ethernet") || p.contains("lan") || p.contains("usb") || p.contains("thunderbolt") {
            return "ethernet";
        }
        return "other";
    }
    let d = device.to_ascii_lowercase();
    if d.starts_with("wl") {
        "wifi"
    } else if d.starts_with("eth") || d.starts_with("enp") || d.starts_with("eno") || d.starts_with("ens") || d.starts_with("enx") {
        "ethernet"
    } else {
        "other"
    }
}

/// If the route to the internet goes through a tunnel, a readable VPN name.
pub fn vpn_name_for_route(r: &RouteInfo) -> Option<String> {
    let name = r.interface.to_ascii_lowercase();
    let desc = r.description.clone().unwrap_or_default();
    let d = desc.to_ascii_lowercase();
    const DESC_HINTS: &[&str] = &[
        "wireguard", "openvpn", "tap-windows", "wintun", "vpn", "tunnel", "anyconnect", "fortinet", "forticlient", "pangp", "globalprotect",
        "nordlynx", "expressvpn", "protonvpn", "surfshark", "zerotier", "tailscale", "hamachi", "softether", "cloudflare warp",
    ];
    if DESC_HINTS.iter().any(|h| d.contains(h)) {
        return Some(if desc.is_empty() { r.interface.clone() } else { desc });
    }
    // Windows: PPP (23) and tunnel (131) interfaces carry VPNs.
    if matches!(r.if_type, Some(23) | Some(131)) {
        return Some(if desc.is_empty() { r.interface.clone() } else { desc });
    }
    const PREFIXES: &[&str] = &["utun", "ipsec", "ppp", "wg", "tun", "tap", "gpd", "zt"];
    if PREFIXES.iter().any(|p| name.starts_with(p)) {
        return Some(r.interface.clone());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_get_output() {
        let text = "   route to: default\ndestination: default\n       mask: default\n    gateway: 192.168.1.1\n  interface: en0\n      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>\n";
        let (gw, i) = parse_route_get(text).unwrap();
        assert_eq!(gw, Some("192.168.1.1".parse().unwrap()));
        assert_eq!(i, "en0");
        let vpn = "   route to: 1.1.1.1\ndestination: default\n  interface: utun4\n";
        assert_eq!(parse_route_get(vpn).unwrap(), (None, "utun4".to_string()));
        assert!(parse_route_get("route: writing to routing socket: not in table").is_none());
    }

    #[test]
    fn hardware_ports() {
        let text = "\nHardware Port: Ethernet\nDevice: en0\nEthernet Address: aa\n\nHardware Port: Wi-Fi\nDevice: en1\nEthernet Address: bb\n\nHardware Port: USB 10/100/1000 LAN\nDevice: en7\n\nVLAN Configurations\n===================\n";
        let m = parse_hardware_ports(text);
        assert_eq!(m.get("en0").map(String::as_str), Some("Ethernet"));
        assert_eq!(m.get("en1").map(String::as_str), Some("Wi-Fi"));
        assert_eq!(m.get("en7").map(String::as_str), Some("USB 10/100/1000 LAN"));
        assert_eq!(classify_kind("en0", m.get("en0").map(String::as_str)), "ethernet");
        assert_eq!(classify_kind("en1", Some("Wi-Fi")), "wifi");
        assert_eq!(classify_kind("en7", Some("USB 10/100/1000 LAN")), "ethernet");
        assert_eq!(classify_kind("en5", Some("iPhone USB")), "other");
        assert_eq!(classify_kind("bridge0", Some("Thunderbolt Bridge")), "other");
        assert_eq!(classify_kind("utun3", None), "other");
        assert_eq!(classify_kind("wlan0", None), "wifi");
        assert_eq!(classify_kind("enp3s0", None), "ethernet");
    }

    #[test]
    fn ifconfig_media() {
        let t = "en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500\n\tmedia: autoselect (1000baseT <full-duplex,flow-control>)\n\tstatus: active\n";
        let f = parse_ifconfig(t);
        assert_eq!(f.speed_mbps, Some(1000.0));
        assert_eq!(f.duplex.as_deref(), Some("full"));
        assert_eq!(f.active, Some(true));
        assert_eq!(f.mtu, Some(1500));
        let f = parse_ifconfig("\tmedia: autoselect (100baseTX <half-duplex>)\n\tstatus: inactive\n");
        assert_eq!(f.speed_mbps, Some(100.0));
        assert_eq!(f.duplex.as_deref(), Some("half"));
        assert_eq!(f.active, Some(false));
        assert_eq!(parse_ifconfig("\tmedia: autoselect (10Gbase-T <full-duplex>)").speed_mbps, Some(10000.0));
        assert_eq!(parse_ifconfig("\tmedia: 2500Base-T <full-duplex>").speed_mbps, Some(2500.0));
        assert_eq!(parse_ifconfig("\tmedia: autoselect (10baseT/UTP <full-duplex>)").speed_mbps, Some(10.0));
        let wifi = parse_ifconfig("\tmedia: autoselect\n\tstatus: active\n");
        assert_eq!(wifi.speed_mbps, None);
        assert_eq!(wifi.duplex, None);
    }

    #[test]
    fn resolv_conf() {
        let t = "#\n# macOS Notice\nnameserver 192.168.1.1\nnameserver fe80::1%en0\nnameserver 8.8.8.8\nsearch lan\n";
        let v = parse_resolv_conf(t);
        assert_eq!(v.len(), 3);
        assert_eq!(v[0], "192.168.1.1".parse::<IpAddr>().unwrap());
        assert_eq!(v[1], "fe80::1".parse::<IpAddr>().unwrap());
    }

    #[test]
    fn vpn_detection() {
        let r = |i: &str, d: Option<&str>, t: Option<u32>| RouteInfo { interface: i.into(), gateway: None, source: None, description: d.map(String::from), if_type: t };
        assert_eq!(vpn_name_for_route(&r("utun4", None, None)).as_deref(), Some("utun4"));
        assert_eq!(vpn_name_for_route(&r("ppp0", None, None)).as_deref(), Some("ppp0"));
        assert!(vpn_name_for_route(&r("en0", Some("Wi-Fi"), None)).is_none());
        assert_eq!(vpn_name_for_route(&r("Ethernet 3", Some("TAP-Windows Adapter V9"), Some(6))).as_deref(), Some("TAP-Windows Adapter V9"));
        assert_eq!(vpn_name_for_route(&r("NordLynx", Some("NordLynx Tunnel"), Some(53))).as_deref(), Some("NordLynx Tunnel"));
        assert_eq!(vpn_name_for_route(&r("Ethernet", Some("Intel(R) Ethernet Connection"), Some(6))), None);
        assert!(vpn_name_for_route(&r("x", Some(""), Some(131))).is_some());
    }
}
