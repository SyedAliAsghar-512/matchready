//! Windows link facts via IP Helper (no admin rights needed).

use super::{no_link, IfCounters, LinkSnapshot, RouteInfo};
use crate::util::is_global_v6;
use mrtypes::{LinkInfo, OtherInterface};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use windows::core::w;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::NetworkManagement::IpHelper::{
    FreeMibTable, GetAdaptersAddresses, GetBestRoute2, GetIfEntry2, GetIfTable2, GAA_FLAG_INCLUDE_GATEWAYS, GAA_FLAG_SKIP_ANYCAST,
    GAA_FLAG_SKIP_MULTICAST, IP_ADAPTER_ADDRESSES_LH, MIB_IF_ROW2, MIB_IF_TABLE2, MIB_IPFORWARD_ROW2,
};
use windows::Win32::NetworkManagement::Ndis::{IfOperStatusUp, MediaConnectStateConnected};
use windows::Win32::Networking::WinSock::{AF_INET, AF_INET6, AF_UNSPEC, SOCKADDR_IN, SOCKADDR_IN6, SOCKADDR_INET, SOCKET_ADDRESS};
use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

const IF_TYPE_ETHERNET: u32 = 6;
const IF_TYPE_IEEE80211: u32 = 71;
const IF_TYPE_PPP: u32 = 23;
const IF_TYPE_SOFTWARE_LOOPBACK: u32 = 24;
const IF_TYPE_TUNNEL: u32 = 131;

fn wide_to_string(w: &[u16]) -> String {
    let end = w.iter().position(|c| *c == 0).unwrap_or(w.len());
    String::from_utf16_lossy(&w[..end])
}

/// SOCKET_ADDRESS → IpAddr.
fn socket_address(sa: &SOCKET_ADDRESS) -> Option<IpAddr> {
    if sa.lpSockaddr.is_null() {
        return None;
    }
    // SAFETY: lpSockaddr points to a SOCKADDR whose family field tells the concrete type.
    unsafe {
        let family = (*sa.lpSockaddr).sa_family;
        if family == AF_INET {
            let sin = &*(sa.lpSockaddr as *const SOCKADDR_IN);
            Some(IpAddr::V4(Ipv4Addr::from(sin.sin_addr.S_un.S_addr.to_ne_bytes())))
        } else if family == AF_INET6 {
            let sin6 = &*(sa.lpSockaddr as *const SOCKADDR_IN6);
            Some(IpAddr::V6(Ipv6Addr::from(sin6.sin6_addr.u.Byte)))
        } else {
            None
        }
    }
}

fn sockaddr_inet_v4(sa: &SOCKADDR_INET) -> Option<Ipv4Addr> {
    // SAFETY: si_family is valid for every variant of the union.
    unsafe {
        if sa.si_family == AF_INET {
            let a = Ipv4Addr::from(sa.Ipv4.sin_addr.S_un.S_addr.to_ne_bytes());
            if a.is_unspecified() {
                None
            } else {
                Some(a)
            }
        } else {
            None
        }
    }
}

#[derive(Debug, Clone, Default)]
struct Adapter {
    index: u32,
    if_type: u32,
    up: bool,
    v4: Vec<Ipv4Addr>,
    v6: Vec<Ipv6Addr>,
    dns: Vec<IpAddr>,
    gateways: Vec<IpAddr>,
}

fn adapters() -> Vec<Adapter> {
    let flags = GAA_FLAG_INCLUDE_GATEWAYS | GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST;
    let mut size: u32 = 32 * 1024;
    for _ in 0..4 {
        // u64 backing keeps the buffer aligned for IP_ADAPTER_ADDRESSES_LH.
        let mut buf: Vec<u64> = vec![0u64; (size as usize).div_ceil(8)];
        let p = buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH;
        // SAFETY: buffer of `size` bytes, aligned; size is updated on overflow.
        let r = unsafe { GetAdaptersAddresses(AF_UNSPEC.0 as u32, flags, None, Some(p), &mut size) };
        if r == 111 {
            // ERROR_BUFFER_OVERFLOW: size now holds the required length.
            continue;
        }
        if r != 0 {
            return vec![];
        }
        let mut out = Vec::new();
        let mut cur = p;
        while !cur.is_null() {
            // SAFETY: cur walks the linked list inside buf.
            let a = unsafe { &*cur };
            let mut ad = Adapter {
                // SAFETY: the union's IfIndex view is always initialised by the API.
                index: unsafe { a.Anonymous1.Anonymous.IfIndex },
                if_type: a.IfType,
                up: a.OperStatus == IfOperStatusUp,
                ..Default::default()
            };
            let mut u = a.FirstUnicastAddress;
            while !u.is_null() {
                // SAFETY: list node owned by buf.
                let ua = unsafe { &*u };
                match socket_address(&ua.Address) {
                    Some(IpAddr::V4(v4)) => ad.v4.push(v4),
                    Some(IpAddr::V6(v6)) => ad.v6.push(v6),
                    None => {}
                }
                u = ua.Next;
            }
            let mut d = a.FirstDnsServerAddress;
            while !d.is_null() {
                // SAFETY: list node owned by buf.
                let da = unsafe { &*d };
                if let Some(ip) = socket_address(&da.Address) {
                    ad.dns.push(ip);
                }
                d = da.Next;
            }
            let mut g = a.FirstGatewayAddress;
            while !g.is_null() {
                // SAFETY: list node owned by buf.
                let ga = unsafe { &*g };
                if let Some(ip) = socket_address(&ga.Address) {
                    ad.gateways.push(ip);
                }
                g = ga.Next;
            }
            out.push(ad);
            cur = a.Next;
        }
        return out;
    }
    vec![]
}

fn if_row(index: u32) -> Option<MIB_IF_ROW2> {
    let mut row = MIB_IF_ROW2 { InterfaceIndex: index, ..Default::default() };
    // SAFETY: row is a valid MIB_IF_ROW2 with InterfaceIndex set.
    let r = unsafe { GetIfEntry2(&mut row) };
    (r.0 == 0).then_some(row)
}

fn all_rows() -> Vec<MIB_IF_ROW2> {
    let mut table: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
    // SAFETY: the API allocates the table, freed with FreeMibTable.
    let r = unsafe { GetIfTable2(&mut table) };
    if r.0 != 0 || table.is_null() {
        return vec![];
    }
    // SAFETY: NumEntries rows follow the header.
    let rows = unsafe {
        let n = (*table).NumEntries as usize;
        std::slice::from_raw_parts((*table).Table.as_ptr(), n).to_vec()
    };
    // SAFETY: table came from GetIfTable2.
    unsafe { FreeMibTable(table as *const core::ffi::c_void) };
    rows
}

fn is_hardware(row: &MIB_IF_ROW2) -> bool {
    row.InterfaceAndOperStatusFlags._bitfield & 0x01 != 0
}

fn kind_of(if_type: u32) -> &'static str {
    match if_type {
        IF_TYPE_ETHERNET => "ethernet",
        IF_TYPE_IEEE80211 => "wifi",
        _ => "other",
    }
}

fn best_route(dst: Ipv4Addr) -> Option<(MIB_IPFORWARD_ROW2, Option<Ipv4Addr>)> {
    let mut dest = SOCKADDR_INET::default();
    dest.Ipv4.sin_family = AF_INET;
    dest.Ipv4.sin_addr.S_un.S_addr = u32::from_ne_bytes(dst.octets());
    let mut row = MIB_IPFORWARD_ROW2::default();
    let mut src = SOCKADDR_INET::default();
    // SAFETY: all pointers are valid locals.
    let r = unsafe { GetBestRoute2(None, 0, None, &dest, 0, &mut row, &mut src) };
    if r.0 != 0 {
        return None;
    }
    Some((row, sockaddr_inet_v4(&src)))
}

pub async fn snapshot() -> LinkSnapshot {
    tokio::task::spawn_blocking(snapshot_blocking).await.unwrap_or_else(|_| LinkSnapshot { info: no_link(vec![]), counters: None })
}

fn snapshot_blocking() -> LinkSnapshot {
    let rows = all_rows();
    let route = best_route(Ipv4Addr::new(1, 1, 1, 1));
    let default_index = route.as_ref().map(|(r, _)| r.InterfaceIndex);
    let other: Vec<OtherInterface> = rows
        .iter()
        .filter(|r| Some(r.InterfaceIndex) != default_index && r.Type != IF_TYPE_SOFTWARE_LOOPBACK && (is_hardware(r) || matches!(r.Type, IF_TYPE_PPP | IF_TYPE_TUNNEL)))
        .map(|r| OtherInterface {
            name: wide_to_string(&r.Alias),
            kind: match r.Type {
                IF_TYPE_PPP | IF_TYPE_TUNNEL => "tunnel".to_string(),
                t => kind_of(t).to_string(),
            },
            up: r.OperStatus == IfOperStatusUp && r.MediaConnectState == MediaConnectStateConnected,
        })
        .collect();
    let Some((route_row, src)) = route else {
        return LinkSnapshot { info: no_link(other), counters: None };
    };
    let Some(row) = if_row(route_row.InterfaceIndex) else {
        return LinkSnapshot { info: no_link(other), counters: None };
    };
    let gateway = sockaddr_inet_v4(&route_row.NextHop);
    let alias = wide_to_string(&row.Alias);
    let kind = kind_of(row.Type);
    let speed_bps = row.ReceiveLinkSpeed.max(row.TransmitLinkSpeed);
    let speed_mbps = if speed_bps == 0 || speed_bps == u64::MAX { None } else { Some(speed_bps as f64 / 1_000_000.0) };
    let local_ip = src.or_else(|| adapters().into_iter().find(|a| a.index == row.InterfaceIndex).and_then(|a| a.v4.first().copied()));
    let counters = IfCounters { bytes_in: row.InOctets, bytes_out: row.OutOctets, errors_in: row.InErrors, errors_out: row.OutErrors };
    let info = LinkInfo {
        kind: kind.into(),
        interface_name: alias.clone(),
        display_name: if alias.is_empty() { wide_to_string(&row.Description) } else { alias },
        connected: row.OperStatus == IfOperStatusUp && row.MediaConnectState == MediaConnectStateConnected,
        // Wi-Fi "link speed" is the PHY rate, reported by the Wi-Fi scan instead.
        speed_mbps: if kind == "wifi" { None } else { speed_mbps },
        // MIB_IF_ROW2 has no duplex; Windows does not expose it without admin/WMI.
        duplex: None,
        local_ip: local_ip.map(|a| a.to_string()),
        gateway: gateway.map(|g| g.to_string()),
        errors_in: Some(row.InErrors),
        errors_out: Some(row.OutErrors),
        other_interfaces: other,
    };
    LinkSnapshot { info, counters: Some(counters) }
}

pub async fn counters(interface: &str) -> Option<IfCounters> {
    let name = interface.to_string();
    tokio::task::spawn_blocking(move || {
        all_rows()
            .into_iter()
            .find(|r| wide_to_string(&r.Alias) == name || r.InterfaceIndex.to_string() == name)
            .map(|r| IfCounters { bytes_in: r.InOctets, bytes_out: r.OutOctets, errors_in: r.InErrors, errors_out: r.OutErrors })
    })
    .await
    .ok()
    .flatten()
}

pub async fn route_to(dst: Ipv4Addr) -> Option<RouteInfo> {
    tokio::task::spawn_blocking(move || {
        let (route, src) = best_route(dst)?;
        let row = if_row(route.InterfaceIndex)?;
        Some(RouteInfo {
            interface: wide_to_string(&row.Alias),
            gateway: sockaddr_inet_v4(&route.NextHop).map(IpAddr::V4),
            source: src.map(IpAddr::V4),
            description: Some(wide_to_string(&row.Description)),
            if_type: Some(row.Type),
        })
    })
    .await
    .ok()
    .flatten()
}

pub async fn dns_servers() -> Vec<IpAddr> {
    tokio::task::spawn_blocking(|| {
        let idx = best_route(Ipv4Addr::new(1, 1, 1, 1)).map(|(r, _)| r.InterfaceIndex);
        let all = adapters();
        let mut v: Vec<IpAddr> = all.iter().filter(|a| Some(a.index) == idx).flat_map(|a| a.dns.clone()).collect();
        if v.is_empty() {
            v = all.iter().filter(|a| a.up).flat_map(|a| a.dns.clone()).collect();
        }
        // Windows lists unconfigured IPv6 site-local resolvers (fec0:0:0:ffff::1); skip them.
        v.retain(|ip| !matches!(ip, IpAddr::V6(v6) if v6.segments()[0] == 0xfec0));
        v.dedup();
        v
    })
    .await
    .unwrap_or_default()
}

pub async fn global_ipv6() -> Vec<Ipv6Addr> {
    tokio::task::spawn_blocking(|| adapters().into_iter().filter(|a| a.up && a.if_type != IF_TYPE_TUNNEL).flat_map(|a| a.v6).filter(|a| is_global_v6(*a)).collect())
        .await
        .unwrap_or_default()
}

pub async fn has_wifi_radio() -> bool {
    tokio::task::spawn_blocking(|| all_rows().iter().any(|r| r.Type == IF_TYPE_IEEE80211 && is_hardware(r))).await.unwrap_or(false)
}

pub fn is_admin() -> bool {
    let mut token = HANDLE::default();
    // SAFETY: standard token query on our own process; the handle is closed below.
    unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let mut ret = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elevation as *mut TOKEN_ELEVATION as *mut core::ffi::c_void),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret,
        )
        .is_ok();
        let _ = CloseHandle(token);
        ok && elevation.TokenIsElevated != 0
    }
}

fn reg_string(value: windows::core::PCWSTR) -> Option<String> {
    let mut buf = [0u16; 256];
    let mut size = (buf.len() * 2) as u32;
    // SAFETY: buf has `size` bytes; the key path and value name are static wide strings.
    let r = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            w!("SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion"),
            value,
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
            Some(&mut size),
        )
    };
    if r.0 != 0 {
        return None;
    }
    let s = wide_to_string(&buf);
    (!s.is_empty()).then_some(s)
}

pub async fn os_version() -> String {
    tokio::task::spawn_blocking(|| {
        let build = reg_string(w!("CurrentBuild"));
        let display = reg_string(w!("DisplayVersion"));
        let major = match build.as_deref().and_then(|b| b.parse::<u32>().ok()) {
            Some(b) if b >= 22000 => "11",
            Some(_) => "10",
            None => "",
        };
        match (major, display, build) {
            ("", _, None) => "unknown".to_string(),
            (m, Some(d), Some(b)) => format!("{m} {d} (build {b})").trim().to_string(),
            (m, None, Some(b)) => format!("{m} (build {b})").trim().to_string(),
            (m, _, None) => m.to_string(),
        }
    })
    .await
    .unwrap_or_else(|_| "unknown".into())
}
