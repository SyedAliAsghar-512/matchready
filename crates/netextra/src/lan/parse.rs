//! Pure helpers for the LAN scan: `arp -an` / `route -n get default` / `ifconfig` parsing,
//! neighbour filtering and device-kind heuristics.

use super::oui::{is_multicast, parse_mac};
use std::net::Ipv4Addr;

/// One neighbour-table entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Neighbor {
    /// IPv4 address.
    pub ip: Ipv4Addr,
    /// MAC address when resolved.
    pub mac: Option<[u8; 6]>,
    /// Interface name ("en0") or index as text.
    pub iface: Option<String>,
}

/// Parse macOS / BSD `arp -an` output.
pub fn parse_arp_an(out: &str) -> Vec<Neighbor> {
    let mut v = Vec::new();
    for line in out.lines() {
        // ? (192.168.1.1) at a4:2b:b0:aa:bb:cc on en0 ifscope [ethernet]
        let Some(open) = line.find('(') else { continue };
        let Some(close) = line[open..].find(')') else { continue };
        let Ok(ip) = line[open + 1..open + close].parse::<Ipv4Addr>() else { continue };
        let rest = &line[open + close + 1..];
        let mut words = rest.split_whitespace();
        let mut mac = None;
        let mut iface = None;
        while let Some(w) = words.next() {
            match w {
                "at" => mac = words.next().and_then(parse_mac),
                "on" => iface = words.next().map(str::to_string),
                _ => {}
            }
        }
        v.push(Neighbor { ip, mac, iface });
    }
    v
}

/// `route -n get default` → (gateway, interface).
pub fn parse_route_get(out: &str) -> (Option<Ipv4Addr>, Option<String>) {
    let mut gw = None;
    let mut iface = None;
    for line in out.lines() {
        let line = line.trim();
        if let Some(v) = line.strip_prefix("gateway:") {
            gw = v.trim().parse().ok();
        } else if let Some(v) = line.strip_prefix("interface:") {
            iface = Some(v.trim().to_string());
        }
    }
    (gw, iface)
}

/// `ifconfig <iface>` → MAC from the `ether` line.
pub fn parse_ifconfig_ether(out: &str) -> Option<[u8; 6]> {
    out.lines().find_map(|l| {
        let l = l.trim();
        l.strip_prefix("ether ").and_then(|r| r.split_whitespace().next()).and_then(parse_mac)
    })
}

/// `ifconfig <iface>` → IPv4 prefix length from `netmask 0xffffff00`.
pub fn parse_ifconfig_prefix(out: &str, ip: Ipv4Addr) -> Option<u8> {
    let needle = format!("inet {ip} ");
    out.lines().find_map(|l| {
        let l = l.trim();
        if !l.starts_with(&needle) {
            return None;
        }
        let mut w = l.split_whitespace();
        while let Some(x) = w.next() {
            if x == "netmask" {
                let m = w.next()?.trim_start_matches("0x");
                return u32::from_str_radix(m, 16).ok().map(|m| m.count_ones() as u8);
            }
        }
        None
    })
}

/// Keep real devices on our subnet (`prefix_len`, clamped to /16–/30, default /24) plus the
/// gateway: unicast, not network/broadcast, with a resolved non-multicast MAC. De-duplicates.
pub fn filter_neighbors(list: Vec<Neighbor>, local: Ipv4Addr, prefix_len: Option<u8>, gateway: Option<Ipv4Addr>) -> Vec<Neighbor> {
    let plen = u32::from(prefix_len.unwrap_or(24).clamp(16, 30));
    let mask: u32 = u32::MAX << (32 - plen);
    let net = u32::from(local) & mask;
    let bcast = net | !mask;
    let mut out: Vec<Neighbor> = Vec::new();
    for n in list {
        let ipn = u32::from(n.ip);
        let same_net = ipn & mask == net && ipn != net && ipn != bcast;
        let is_gw = Some(n.ip) == gateway;
        if !(same_net || is_gw) || n.ip.is_multicast() || n.ip.is_broadcast() || n.ip.is_unspecified() || n.ip.is_link_local() {
            continue;
        }
        let Some(mac) = n.mac else { continue };
        if is_multicast(&mac) || mac == [0; 6] {
            continue;
        }
        if out.iter().any(|x| x.ip == n.ip) {
            continue;
        }
        out.push(n);
    }
    out
}

const PHONE_VENDORS: &[&str] = &[
    "Apple", "Samsung", "Xiaomi", "Transsion", "Oppo", "Vivo", "realme", "OnePlus", "Huawei", "Honor", "Motorola", "Nokia (HMD)",
    "Google", "Nothing", "Meizu", "Nubia",
];
const COMPUTER_VENDORS: &[&str] = &[
    "Intel", "Realtek", "Lite-On", "AzureWave", "Foxconn", "Dell", "HP", "Lenovo", "ASUS", "MSI", "Gigabyte", "Raspberry Pi",
    "Microsoft",
];
const TV_VENDORS: &[&str] = &["TCL", "Hisense", "Skyworth", "LG", "Sony", "Roku", "Vizio"];
const CONSOLE_VENDORS: &[&str] = &["Sony PlayStation", "Nintendo", "Valve"];
const IOT_VENDORS: &[&str] = &["Espressif", "Tuya", "Amazon"];
fn any_in(h: &str, words: &[&str]) -> bool {
    words.iter().any(|w| h.contains(w))
}

/// Guess what a device is from its vendor and hostname. `private_mac` = randomised MAC
/// (phones and tablets do this by default).
pub fn guess_kind(vendor: Option<&str>, hostname: Option<&str>, private_mac: bool) -> &'static str {
    let h = hostname.unwrap_or("").to_ascii_lowercase();
    if !h.is_empty() {
        if any_in(&h, &["playstation", "ps4", "ps5", "xbox", "nintendo", "switch"]) {
            return "console";
        }
        if any_in(&h, &["iphone", "ipad", "android", "galaxy", "redmi", "poco", "infinix", "tecno", "itel", "oppo", "vivo", "realme", "pixel", "oneplus", "honor", "phone", "mi-"]) {
            return "phone";
        }
        if any_in(&h, &["bravia", "roku", "chromecast", "firetv", "fire-tv", "smarttv", "smart-tv", "webos", "tizen", "androidtv", "-tv", "tv-", "appletv", "apple-tv"]) {
            return "tv";
        }
        if any_in(&h, &["macbook", "imac", "mac-mini", "macmini", "desktop-", "laptop-", "thinkpad", "-pc", "pc-", "workstation"]) {
            return "computer";
        }
        if any_in(&h, &["esp_", "esp-", "tuya", "plug", "camera", "ipcam", "printer", "epson", "canon", "brother", "echo", "alexa", "nest", "bulb", "doorbell"]) {
            return "iot";
        }
        if any_in(&h, &["extender", "repeater", "router", "mesh", "deco", "access-point"]) {
            return "router";
        }
    }
    if private_mac {
        return "phone";
    }
    let Some(v) = vendor else { return "unknown" };
    if CONSOLE_VENDORS.contains(&v) {
        "console"
    } else if PHONE_VENDORS.iter().any(|p| v.starts_with(p)) {
        "phone"
    } else if COMPUTER_VENDORS.contains(&v) {
        "computer"
    } else if TV_VENDORS.contains(&v) {
        "tv"
    } else if IOT_VENDORS.contains(&v) {
        "iot"
    } else {
        // network gear (TP-Link, Tenda, ZTE, ...) and everything else: could be an extender,
        // a smart plug or anything; only the hostname can tell
        "unknown"
    }
}

/// A reverse-DNS answer is only useful if it is a name, not the IP echoed back.
pub fn clean_hostname(name: &str, ip: Ipv4Addr) -> Option<String> {
    let n = name.trim().trim_end_matches('.');
    if n.is_empty() || n == ip.to_string() || n.parse::<Ipv4Addr>().is_ok() || n.ends_with(".in-addr.arpa") {
        return None;
    }
    Some(n.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ARP: &str = "? (192.168.1.1) at a4:2b:b0:aa:bb:cc on en0 ifscope [ethernet]
? (192.168.1.7) at (incomplete) on en0 ifscope [ethernet]
? (192.168.1.23) at da:a1:19:1:2:3 on en0 ifscope [ethernet]
? (192.168.1.40) at 0:3:93:12:34:56 on en0 ifscope [ethernet]
? (192.168.1.255) at ff:ff:ff:ff:ff:ff on en0 ifscope [ethernet]
? (224.0.0.251) at 1:0:5e:0:0:fb on en0 ifscope permanent [ethernet]
? (169.254.10.10) at 11:22:33:44:55:66 on en0 [ethernet]
? (10.0.0.5) at 0:3:93:aa:bb:cc on bridge100 ifscope [bridge]
garbage line
";

    #[test]
    fn arp_parse_and_filter() {
        let all = parse_arp_an(ARP);
        assert_eq!(all.len(), 8);
        assert_eq!(all[0].ip, Ipv4Addr::new(192, 168, 1, 1));
        assert_eq!(all[0].mac, Some([0xa4, 0x2b, 0xb0, 0xaa, 0xbb, 0xcc]));
        assert_eq!(all[0].iface.as_deref(), Some("en0"));
        assert_eq!(all[1].mac, None);
        let f = filter_neighbors(all.clone(), Ipv4Addr::new(192, 168, 1, 5), Some(24), Some(Ipv4Addr::new(192, 168, 1, 1)));
        let ips: Vec<String> = f.iter().map(|n| n.ip.to_string()).collect();
        assert_eq!(ips, vec!["192.168.1.1", "192.168.1.23", "192.168.1.40"]);
        // wider /20 network, gateway in another /24
        let list = vec![
            Neighbor { ip: Ipv4Addr::new(10, 90, 16, 5), mac: Some([0xb0, 0x8b, 0xcf, 1, 2, 3]), iface: None },
            Neighbor { ip: Ipv4Addr::new(10, 90, 20, 9), mac: Some([0x00, 0x03, 0x93, 1, 2, 3]), iface: None },
            Neighbor { ip: Ipv4Addr::new(10, 90, 31, 255), mac: Some([0x00, 0x03, 0x93, 1, 2, 4]), iface: None },
            Neighbor { ip: Ipv4Addr::new(10, 91, 0, 1), mac: Some([0x00, 0x03, 0x93, 1, 2, 5]), iface: None },
        ];
        let f = filter_neighbors(list, Ipv4Addr::new(10, 90, 22, 106), Some(20), Some(Ipv4Addr::new(10, 90, 16, 5)));
        let ips: Vec<String> = f.iter().map(|n| n.ip.to_string()).collect();
        assert_eq!(ips, vec!["10.90.16.5", "10.90.20.9"]);
    }

    #[test]
    fn route_and_ifconfig() {
        let r = "   route to: default\ndestination: default\n       mask: default\n    gateway: 192.168.1.1\n  interface: en0\n      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING>";
        assert_eq!(parse_route_get(r), (Some(Ipv4Addr::new(192, 168, 1, 1)), Some("en0".into())));
        let i = "en0: flags=8863<UP> mtu 1500\n\toptions=400<CHANNEL_IO>\n\tether 3c:22:fb:01:02:03\n\tinet 192.168.1.5 netmask 0xffffff00";
        assert_eq!(parse_ifconfig_ether(i), Some([0x3c, 0x22, 0xfb, 1, 2, 3]));
        assert_eq!(parse_ifconfig_prefix(i, Ipv4Addr::new(192, 168, 1, 5)), Some(24));
        assert_eq!(parse_ifconfig_prefix("\tinet 10.90.22.106 netmask 0xfffff000 broadcast 10.90.31.255", Ipv4Addr::new(10, 90, 22, 106)), Some(20));
        assert_eq!(parse_ifconfig_prefix(i, Ipv4Addr::new(10, 0, 0, 1)), None);
        assert_eq!(parse_route_get("nothing"), (None, None));
    }

    #[test]
    fn kinds() {
        assert_eq!(guess_kind(Some("Apple"), Some("Alis-iPhone.local"), false), "phone");
        assert_eq!(guess_kind(Some("Apple"), Some("Alis-MacBook-Pro.local"), false), "computer");
        assert_eq!(guess_kind(Some("Samsung"), None, false), "phone");
        assert_eq!(guess_kind(Some("Transsion (Infinix/Tecno/itel)"), None, false), "phone");
        assert_eq!(guess_kind(Some("Sony PlayStation"), None, false), "console");
        assert_eq!(guess_kind(Some("Intel"), Some("DESKTOP-4KQ1ABC"), false), "computer");
        assert_eq!(guess_kind(Some("Intel"), None, false), "computer");
        assert_eq!(guess_kind(Some("Hisense"), None, false), "tv");
        assert_eq!(guess_kind(Some("Espressif"), None, false), "iot");
        assert_eq!(guess_kind(None, None, true), "phone");
        assert_eq!(guess_kind(Some("TP-Link"), None, false), "unknown");
        assert_eq!(guess_kind(Some("TP-Link"), Some("deco-m4"), false), "router");
        assert_eq!(guess_kind(None, None, false), "unknown");
        assert_eq!(guess_kind(Some("Microsoft"), Some("xbox-one"), false), "console");
    }

    #[test]
    fn hostnames() {
        let ip = Ipv4Addr::new(192, 168, 1, 9);
        assert_eq!(clean_hostname("192.168.1.9", ip), None);
        assert_eq!(clean_hostname("9.1.168.192.in-addr.arpa.", ip), None);
        assert_eq!(clean_hostname("Alis-iPhone.local.", ip), Some("Alis-iPhone.local".into()));
        assert_eq!(clean_hostname("  ", ip), None);
    }
}
