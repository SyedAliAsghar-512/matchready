//! Devices on the home network ("Unknown devices on your Wi-Fi").
//!
//! 1. Optional quick sweep of the local /24 (private ranges only): a TCP connect attempt to
//!    port 80 on every address (64 at a time, 300 ms timeout). No raw sockets; the point is
//!    only to make the OS resolve each neighbour's MAC (ARP), whether or not the port answers.
//! 2. Read the neighbour table (macOS `arp -an`, Windows `GetIpNetTable2`).
//! 3. Vendor from the MAC prefix (bundled IEEE table), randomised MACs →
//!    "Private address (phone or tablet)", best-effort reverse DNS, kind heuristics.
//!    The router (default gateway) and this PC are flagged.

pub mod oui;
pub mod parse;

use crate::util::default_route_ipv4;
use mrtypes::{AppError, LanDevice};
use parse::{clean_hostname, filter_neighbors, guess_kind, Neighbor};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::time::Duration;

/// Options for [`get_lan_devices`].
#[derive(Debug, Clone)]
pub struct LanOptions {
    /// Sweep the /24 first so silent devices show up (≈ 1.5 s).
    pub sweep: bool,
    /// Look up host names (reverse DNS / mDNS), best effort.
    pub resolve_names: bool,
    /// Gateway if already known (otherwise detected).
    pub gateway: Option<Ipv4Addr>,
    /// Per-host connect timeout for the sweep.
    pub sweep_timeout: Duration,
    /// Sweep concurrency.
    pub concurrency: usize,
}

impl Default for LanOptions {
    fn default() -> Self {
        Self { sweep: true, resolve_names: true, gateway: None, sweep_timeout: Duration::from_millis(300), concurrency: 64 }
    }
}

/// Information about this PC on the LAN.
#[derive(Debug, Clone, Default)]
struct Local {
    ip: Option<Ipv4Addr>,
    prefix_len: Option<u8>,
    mac: Option<[u8; 6]>,
    gateway: Option<Ipv4Addr>,
}

#[cfg(target_os = "macos")]
async fn platform_local() -> Local {
    use crate::util::run_cmd;
    let ip = default_route_ipv4();
    let mut l = Local { ip, ..Default::default() };
    if let Ok(out) = run_cmd("/sbin/route", &["-n", "get", "default"], Duration::from_secs(5)).await {
        let (gw, iface) = parse::parse_route_get(&out.stdout);
        l.gateway = gw;
        if let Some(iface) = iface {
            if iface.chars().all(|c| c.is_ascii_alphanumeric()) {
                if let Ok(o) = run_cmd("/sbin/ifconfig", &[&iface], Duration::from_secs(5)).await {
                    l.mac = parse::parse_ifconfig_ether(&o.stdout);
                    l.prefix_len = ip.and_then(|ip| parse::parse_ifconfig_prefix(&o.stdout, ip));
                }
            }
        }
    }
    l
}

#[cfg(windows)]
async fn platform_local() -> Local {
    let ip = default_route_ipv4();
    tokio::task::spawn_blocking(move || {
        let ads = crate::winnet::adapters();
        let ad = ip.and_then(|ip| ads.iter().find(|a| a.ipv4.contains(&ip)));
        let prefix_len = ip.and_then(|ip| ad.and_then(|a| a.prefixes.iter().find(|p| p.0 == ip).map(|p| p.1)));
        Local { ip, prefix_len, mac: ad.and_then(|a| a.mac), gateway: crate::winnet::default_gateway() }
    })
    .await
    .unwrap_or_default()
}

#[cfg(not(any(target_os = "macos", windows)))]
async fn platform_local() -> Local {
    Local { ip: default_route_ipv4(), ..Default::default() }
}

#[cfg(target_os = "macos")]
async fn platform_neighbors() -> Result<Vec<Neighbor>, AppError> {
    let out = crate::util::run_cmd("/usr/sbin/arp", &["-an"], Duration::from_secs(10)).await?;
    Ok(parse::parse_arp_an(&out.stdout))
}

#[cfg(windows)]
async fn platform_neighbors() -> Result<Vec<Neighbor>, AppError> {
    let rows = tokio::task::spawn_blocking(crate::winnet::neighbors)
        .await
        .map_err(|e| AppError::new("lan-failed", e.to_string()))?;
    Ok(rows.into_iter().map(|(ip, mac, idx)| Neighbor { ip, mac, iface: Some(idx.to_string()) }).collect())
}

#[cfg(not(any(target_os = "macos", windows)))]
async fn platform_neighbors() -> Result<Vec<Neighbor>, AppError> {
    Ok(vec![])
}

/// Sweep only private home ranges (never public or CGNAT space).
pub fn sweep_allowed(local: Ipv4Addr) -> bool {
    let o = local.octets();
    o[0] == 10 || (o[0] == 192 && o[1] == 168) || (o[0] == 172 && (16..=31).contains(&o[1]))
}

/// Touch every address of the /24 with a short TCP connect so the OS learns their MACs.
pub async fn sweep_subnet(local: Ipv4Addr, timeout: Duration, concurrency: usize) {
    if !sweep_allowed(local) {
        return;
    }
    let o = local.octets();
    let sem = Arc::new(tokio::sync::Semaphore::new(concurrency.clamp(1, 128)));
    let mut set = tokio::task::JoinSet::new();
    for host in 1u8..=254 {
        if host == o[3] {
            continue;
        }
        let ip = Ipv4Addr::new(o[0], o[1], o[2], host);
        let Ok(permit) = sem.clone().acquire_owned().await else { break };
        set.spawn(async move {
            let _permit = permit;
            let _ = tokio::time::timeout(timeout, tokio::net::TcpStream::connect((ip, 80))).await;
        });
    }
    while set.join_next().await.is_some() {}
}

async fn reverse_name(ip: Ipv4Addr) -> Option<String> {
    let task = tokio::task::spawn_blocking(move || dns_lookup::lookup_addr(&IpAddr::V4(ip)).ok());
    match tokio::time::timeout(Duration::from_millis(1500), task).await {
        Ok(Ok(Some(name))) => clean_hostname(&name, ip),
        _ => None,
    }
}

/// List devices on the LAN. Never changes anything on the network.
pub async fn get_lan_devices(opts: LanOptions) -> Result<Vec<LanDevice>, AppError> {
    let local = platform_local().await;
    let Some(local_ip) = local.ip else {
        return Err(AppError::new("no-network", "This PC is not connected to a network."));
    };
    let gateway = opts.gateway.or(local.gateway);
    if opts.sweep {
        sweep_subnet(local_ip, opts.sweep_timeout, opts.concurrency).await;
    }
    let neighbors = filter_neighbors(platform_neighbors().await?, local_ip, local.prefix_len, gateway);

    let mut devices: Vec<LanDevice> = neighbors
        .iter()
        .filter(|n| n.ip != local_ip)
        .map(|n| {
            let mac = n.mac;
            let vendor = mac.as_ref().and_then(oui::vendor_for).map(str::to_string);
            LanDevice {
                ip: n.ip.to_string(),
                mac: mac.as_ref().map(oui::format_mac),
                vendor,
                hostname: None,
                kind: "unknown".into(),
                is_this_pc: false,
                is_router: Some(n.ip) == gateway,
            }
        })
        .collect();
    devices.push(LanDevice {
        ip: local_ip.to_string(),
        mac: local.mac.as_ref().map(oui::format_mac),
        // this PC's own randomised Wi-Fi address says nothing useful
        vendor: local.mac.filter(|m| !oui::is_locally_administered(m)).as_ref().and_then(oui::vendor_for).map(str::to_string),
        hostname: dns_lookup::get_hostname().ok(),
        kind: "computer".into(),
        is_this_pc: true,
        is_router: false,
    });

    if opts.resolve_names {
        let mut set = tokio::task::JoinSet::new();
        for (i, d) in devices.iter().enumerate() {
            if d.is_this_pc {
                continue;
            }
            if let Ok(ip) = d.ip.parse::<Ipv4Addr>() {
                set.spawn(async move { (i, reverse_name(ip).await) });
            }
        }
        while let Some(res) = set.join_next().await {
            if let Ok((i, Some(name))) = res {
                if let Some(d) = devices.get_mut(i) {
                    d.hostname = Some(name);
                }
            }
        }
    }

    for d in devices.iter_mut() {
        if d.is_this_pc {
            continue;
        }
        if d.is_router {
            d.kind = "router".into();
            continue;
        }
        let private = d.mac.as_deref().and_then(oui::parse_mac).map(|m| oui::is_locally_administered(&m)).unwrap_or(false);
        d.kind = guess_kind(d.vendor.as_deref(), d.hostname.as_deref(), private).into();
    }
    sort_devices(&mut devices);
    Ok(devices)
}

/// Router first, then this PC, then by IP.
pub fn sort_devices(devices: &mut [LanDevice]) {
    devices.sort_by_key(|d| {
        let ip: u32 = d.ip.parse::<Ipv4Addr>().map(u32::from).unwrap_or(u32::MAX);
        (!d.is_router, !d.is_this_pc, ip)
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dev(ip: &str, router: bool, me: bool) -> LanDevice {
        LanDevice { ip: ip.into(), mac: None, vendor: None, hostname: None, kind: "unknown".into(), is_this_pc: me, is_router: router }
    }

    #[test]
    fn sweep_only_private() {
        assert!(sweep_allowed(Ipv4Addr::new(192, 168, 1, 5)));
        assert!(sweep_allowed(Ipv4Addr::new(10, 0, 0, 2)));
        assert!(sweep_allowed(Ipv4Addr::new(172, 20, 1, 2)));
        assert!(!sweep_allowed(Ipv4Addr::new(100, 64, 1, 2)));
        assert!(!sweep_allowed(Ipv4Addr::new(39, 40, 1, 2)));
    }

    #[test]
    fn ordering() {
        let mut v = vec![dev("192.168.1.20", false, false), dev("192.168.1.3", false, true), dev("192.168.1.9", false, false), dev("192.168.1.1", true, false)];
        sort_devices(&mut v);
        let ips: Vec<&str> = v.iter().map(|d| d.ip.as_str()).collect();
        assert_eq!(ips, vec!["192.168.1.1", "192.168.1.3", "192.168.1.9", "192.168.1.20"]);
    }
}
