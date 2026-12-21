//! Shared Windows networking helpers (IP Helper API): adapters, default gateway, neighbour
//! table. Read-only.

#![allow(dead_code)]

use std::net::Ipv4Addr;
use windows::Win32::NetworkManagement::IpHelper::*;
use windows::Win32::Networking::WinSock::{AF_INET, SOCKADDR, SOCKADDR_INET};

/// One network adapter.
#[derive(Debug, Clone, Default)]
pub(crate) struct Adapter {
    pub index: u32,
    /// GUID-style adapter name ("{4D36E972-...}").
    pub guid_name: String,
    /// "Ethernet", "Wi-Fi", "Local Area Connection* 10".
    pub friendly: String,
    /// Driver description ("Realtek PCIe GbE Family Controller").
    pub description: String,
    /// IANA ifType (6 = ethernet, 71 = wifi, 24 = loopback).
    pub if_type: u32,
    pub up: bool,
    pub mac: Option<[u8; 6]>,
    pub ipv4: Vec<Ipv4Addr>,
    /// (address, on-link prefix length)
    pub prefixes: Vec<(Ipv4Addr, u8)>,
    pub gateways: Vec<Ipv4Addr>,
}

/// SAFETY: `p` must be null or point at a valid SOCKADDR.
pub(crate) unsafe fn sockaddr_v4(p: *const SOCKADDR) -> Option<Ipv4Addr> {
    if p.is_null() {
        return None;
    }
    // SAFETY: caller guarantees validity; we only read the family then the IPv4 layout.
    unsafe {
        if (*p).sa_family != AF_INET {
            return None;
        }
        let sin = p as *const windows::Win32::Networking::WinSock::SOCKADDR_IN;
        Some(Ipv4Addr::from((*sin).sin_addr.S_un.S_addr.to_ne_bytes()))
    }
}

pub(crate) fn sockaddr_inet_v4(a: &SOCKADDR_INET) -> Option<Ipv4Addr> {
    // SAFETY: reading the family tag of the union, then the matching variant.
    unsafe {
        if a.si_family != AF_INET {
            return None;
        }
        Some(Ipv4Addr::from(a.Ipv4.sin_addr.S_un.S_addr.to_ne_bytes()))
    }
}

/// All adapters with their IPv4 addresses and gateways.
pub(crate) fn adapters() -> Vec<Adapter> {
    let flags = GAA_FLAG_INCLUDE_GATEWAYS | GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut size: u32 = 32 * 1024;
    let mut buf: Vec<u64> = Vec::new();
    for _ in 0..4 {
        buf = vec![0u64; (size as usize).div_ceil(8)];
        // SAFETY: buffer is size bytes, 8-byte aligned.
        let rc = unsafe {
            GetAdaptersAddresses(AF_INET.0 as u32, flags, None, Some(buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH), &mut size)
        };
        match rc {
            0 => break,
            111 => continue, // ERROR_BUFFER_OVERFLOW: size updated
            _ => return vec![],
        }
    }
    let mut out = Vec::new();
    let mut p = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
    // SAFETY: walking the linked list GetAdaptersAddresses wrote into `buf`.
    unsafe {
        while !p.is_null() {
            let a = &*p;
            let mut ad = Adapter {
                index: a.Anonymous1.Anonymous.IfIndex,
                guid_name: a.AdapterName.to_string().unwrap_or_default(),
                friendly: a.FriendlyName.to_string().unwrap_or_default(),
                description: a.Description.to_string().unwrap_or_default(),
                if_type: a.IfType,
                up: a.OperStatus.0 == 1,
                mac: None,
                ipv4: vec![],
                prefixes: vec![],
                gateways: vec![],
            };
            if a.PhysicalAddressLength == 6 {
                let mut m = [0u8; 6];
                m.copy_from_slice(&a.PhysicalAddress[..6]);
                ad.mac = Some(m);
            }
            let mut u = a.FirstUnicastAddress;
            while !u.is_null() {
                if let Some(ip) = sockaddr_v4((*u).Address.lpSockaddr) {
                    ad.ipv4.push(ip);
                    ad.prefixes.push((ip, (*u).OnLinkPrefixLength));
                }
                u = (*u).Next;
            }
            let mut g = a.FirstGatewayAddress;
            while !g.is_null() {
                if let Some(ip) = sockaddr_v4((*g).Address.lpSockaddr) {
                    ad.gateways.push(ip);
                }
                g = (*g).Next;
            }
            out.push(ad);
            p = a.Next;
        }
    }
    out
}

/// Default IPv4 gateway (lowest-metric 0.0.0.0/0 route with a next hop).
pub(crate) fn default_gateway() -> Option<Ipv4Addr> {
    let mut table: *mut MIB_IPFORWARD_TABLE2 = std::ptr::null_mut();
    // SAFETY: out-pointer valid; table freed with FreeMibTable below.
    let rc = unsafe { GetIpForwardTable2(AF_INET, &mut table) };
    if rc.0 != 0 || table.is_null() {
        return None;
    }
    let mut best: Option<(u32, Ipv4Addr)> = None;
    // SAFETY: NumEntries rows follow the header.
    unsafe {
        let n = (*table).NumEntries as usize;
        let first = std::ptr::addr_of!((*table).Table) as *const MIB_IPFORWARD_ROW2;
        for i in 0..n {
            let r = &*first.add(i);
            if r.DestinationPrefix.PrefixLength != 0 {
                continue;
            }
            if let Some(nh) = sockaddr_inet_v4(&r.NextHop) {
                if !nh.is_unspecified() && best.is_none_or(|(m, _)| r.Metric < m) {
                    best = Some((r.Metric, nh));
                }
            }
        }
        FreeMibTable(table as *const _);
    }
    best.map(|b| b.1)
}

/// IPv4 neighbour table (ARP cache) without unreachable / incomplete entries.
pub(crate) fn neighbors() -> Vec<(Ipv4Addr, Option<[u8; 6]>, u32)> {
    use windows::Win32::Networking::WinSock::{NlnsIncomplete, NlnsUnreachable};
    let mut table: *mut MIB_IPNET_TABLE2 = std::ptr::null_mut();
    // SAFETY: out-pointer valid; freed below.
    let rc = unsafe { GetIpNetTable2(AF_INET, &mut table) };
    if rc.0 != 0 || table.is_null() {
        return vec![];
    }
    let mut out = Vec::new();
    // SAFETY: NumEntries rows follow the header.
    unsafe {
        let n = (*table).NumEntries as usize;
        let first = std::ptr::addr_of!((*table).Table) as *const MIB_IPNET_ROW2;
        for i in 0..n {
            let r = &*first.add(i);
            if r.State == NlnsUnreachable || r.State == NlnsIncomplete {
                continue;
            }
            let Some(ip) = sockaddr_inet_v4(&r.Address) else { continue };
            let mac = if r.PhysicalAddressLength == 6 {
                let mut m = [0u8; 6];
                m.copy_from_slice(&r.PhysicalAddress[..6]);
                Some(m)
            } else {
                None
            };
            out.push((ip, mac, r.InterfaceIndex));
        }
        FreeMibTable(table as *const _);
    }
    out
}
