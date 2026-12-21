//! pcap / pcapng → per-packet header facts (IP 5-tuple, sizes, timestamps).
//!
//! Only link, IP and the first 4 bytes of the UDP/TCP header (the ports) are read. Payload
//! bytes are never inspected, copied or stored.

use mrtypes::AppError;
use pcap_parser::pcapng::Block;
use pcap_parser::{create_reader, PcapBlockOwned, PcapError};
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Header facts of one captured packet.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PacketMeta {
    /// Capture timestamp in seconds (absolute).
    pub ts: f64,
    /// Source address.
    pub src: IpAddr,
    /// Destination address.
    pub dst: IpAddr,
    /// 6 = TCP, 17 = UDP.
    pub proto: u8,
    /// Source port.
    pub sport: u16,
    /// Destination port.
    pub dport: u16,
    /// IP total length in bytes.
    pub ip_len: u16,
    /// IPv4 identification field (0 for IPv6); used to drop duplicate copies.
    pub ip_id: u16,
    /// pcapng interface id (0 for classic pcap).
    pub if_id: u32,
}

const LT_NULL: i32 = 0;
const LT_ETHERNET: i32 = 1;
const LT_RAW_A: i32 = 12;
const LT_RAW_B: i32 = 14;
const LT_RAW: i32 = 101;
const LT_LOOP: i32 = 108;
const LT_LINUX_SLL: i32 = 113;
const LT_APPLE_PKTAP: i32 = 149;
const LT_IPV4: i32 = 228;
const LT_IPV6: i32 = 229;
const LT_PKTAP: i32 = 258;
const LT_LINUX_SLL2: i32 = 276;

/// Locate the IP header inside a link-layer frame.
pub fn ip_payload(linktype: i32, data: &[u8], depth: u8) -> Option<&[u8]> {
    match linktype {
        LT_ETHERNET => {
            let mut off = 12;
            let mut ethertype = u16::from_be_bytes([*data.get(off)?, *data.get(off + 1)?]);
            // up to two VLAN tags
            for _ in 0..2 {
                if ethertype == 0x8100 || ethertype == 0x88A8 {
                    off += 4;
                    ethertype = u16::from_be_bytes([*data.get(off)?, *data.get(off + 1)?]);
                }
            }
            match ethertype {
                0x0800 | 0x86DD => data.get(off + 2..),
                _ => None,
            }
        }
        LT_NULL | LT_LOOP => {
            let fam_le = u32::from_le_bytes(data.get(0..4)?.try_into().ok()?);
            let fam_be = u32::from_be_bytes(data.get(0..4)?.try_into().ok()?);
            let fam = if fam_le < 256 { fam_le } else { fam_be };
            match fam {
                2 | 24 | 28 | 30 => data.get(4..),
                _ => None,
            }
        }
        LT_RAW | LT_RAW_A | LT_RAW_B | LT_IPV4 | LT_IPV6 => Some(data),
        LT_LINUX_SLL => {
            let proto = u16::from_be_bytes([*data.get(14)?, *data.get(15)?]);
            matches!(proto, 0x0800 | 0x86DD).then(|| data.get(16..)).flatten()
        }
        LT_LINUX_SLL2 => {
            let proto = u16::from_be_bytes([*data.first()?, *data.get(1)?]);
            matches!(proto, 0x0800 | 0x86DD).then(|| data.get(20..)).flatten()
        }
        LT_PKTAP | LT_APPLE_PKTAP if depth == 0 => {
            // Apple pktap header: pth_length (u32), pth_type_next (u32), pth_dlt (u32), ...
            let len = u32::from_le_bytes(data.get(0..4)?.try_into().ok()?) as usize;
            let dlt = u32::from_le_bytes(data.get(8..12)?.try_into().ok()?) as i32;
            if len < 12 || len > data.len() {
                return None;
            }
            ip_payload(dlt, &data[len..], depth + 1)
        }
        _ => None,
    }
}

/// Parse IP + transport ports. Returns (src, dst, proto, sport, dport, ip_len, ip_id).
pub fn parse_ip(ip: &[u8]) -> Option<(IpAddr, IpAddr, u8, u16, u16, u16, u16)> {
    let version = ip.first()? >> 4;
    match version {
        4 => {
            let ihl = ((ip[0] & 0x0f) as usize) * 4;
            if ihl < 20 || ip.len() < ihl + 4 {
                return None;
            }
            let total = u16::from_be_bytes([ip[2], ip[3]]);
            let id = u16::from_be_bytes([ip[4], ip[5]]);
            let frag_off = u16::from_be_bytes([ip[6], ip[7]]) & 0x1fff;
            if frag_off != 0 {
                return None; // later fragments carry no ports
            }
            let proto = ip[9];
            if proto != 6 && proto != 17 {
                return None;
            }
            let src = IpAddr::V4(Ipv4Addr::new(ip[12], ip[13], ip[14], ip[15]));
            let dst = IpAddr::V4(Ipv4Addr::new(ip[16], ip[17], ip[18], ip[19]));
            let l4 = &ip[ihl..];
            let sport = u16::from_be_bytes([l4[0], l4[1]]);
            let dport = u16::from_be_bytes([l4[2], l4[3]]);
            Some((src, dst, proto, sport, dport, total, id))
        }
        6 => {
            if ip.len() < 40 {
                return None;
            }
            let payload_len = u16::from_be_bytes([ip[4], ip[5]]);
            let mut next = ip[6];
            let src: [u8; 16] = ip[8..24].try_into().ok()?;
            let dst: [u8; 16] = ip[24..40].try_into().ok()?;
            let mut off = 40usize;
            // skip extension headers (hop-by-hop, routing, destination options, fragment)
            for _ in 0..6 {
                match next {
                    0 | 43 | 60 => {
                        let h = ip.get(off..off + 2)?;
                        next = h[0];
                        off += (h[1] as usize + 1) * 8;
                    }
                    44 => {
                        let h = ip.get(off..off + 8)?;
                        let frag_off = u16::from_be_bytes([h[2], h[3]]) >> 3;
                        if frag_off != 0 {
                            return None;
                        }
                        next = h[0];
                        off += 8;
                    }
                    _ => break,
                }
            }
            if next != 6 && next != 17 {
                return None;
            }
            let l4 = ip.get(off..off + 4)?;
            Some((
                IpAddr::V6(Ipv6Addr::from(src)),
                IpAddr::V6(Ipv6Addr::from(dst)),
                next,
                u16::from_be_bytes([l4[0], l4[1]]),
                u16::from_be_bytes([l4[2], l4[3]]),
                payload_len.saturating_add(40),
                0,
            ))
        }
        _ => None,
    }
}

fn meta(linktype: i32, data: &[u8], ts: f64, if_id: u32) -> Option<PacketMeta> {
    let ip = ip_payload(linktype, data, 0)?;
    let (src, dst, proto, sport, dport, ip_len, ip_id) = parse_ip(ip)?;
    Some(PacketMeta { ts, src, dst, proto, sport, dport, ip_len, ip_id, if_id })
}

struct Iface {
    linktype: i32,
    ts_offset: u64,
    resolution: u64,
}

/// Parse a pcap or pcapng stream into packet headers. A truncated last block (capture still
/// running, or stopped abruptly) is tolerated.
pub fn parse_capture<R: Read + Send>(reader: R) -> Result<Vec<PacketMeta>, AppError> {
    let bad = |m: &str| AppError::new("capture-parse", format!("Could not read the capture file: {m}"));
    let mut rdr = match create_reader(1 << 20, reader) {
        Ok(r) => r,
        Err(PcapError::Eof) | Err(PcapError::Incomplete(_)) => return Ok(vec![]),
        Err(_) => return Err(bad("unknown format")),
    };
    let mut out = Vec::new();
    let mut legacy_lt: i32 = LT_ETHERNET;
    let mut legacy_nanos = false;
    let mut ifaces: Vec<Iface> = Vec::new();
    let mut stalls = 0;
    loop {
        match rdr.next() {
            Ok((offset, block)) => {
                stalls = 0;
                match block {
                    PcapBlockOwned::LegacyHeader(h) => {
                        legacy_lt = h.network.0;
                        legacy_nanos = h.is_nanosecond_precision();
                    }
                    PcapBlockOwned::Legacy(b) => {
                        let frac = if legacy_nanos { b.ts_usec as f64 / 1e9 } else { b.ts_usec as f64 / 1e6 };
                        if let Some(m) = meta(legacy_lt, b.data, b.ts_sec as f64 + frac, 0) {
                            out.push(m);
                        }
                    }
                    PcapBlockOwned::NG(Block::SectionHeader(_)) => ifaces.clear(),
                    PcapBlockOwned::NG(Block::InterfaceDescription(idb)) => ifaces.push(Iface {
                        linktype: idb.linktype.0,
                        ts_offset: idb.if_tsoffset.max(0) as u64,
                        resolution: idb.ts_resolution().unwrap_or(1_000_000).max(1),
                    }),
                    PcapBlockOwned::NG(Block::EnhancedPacket(epb)) => {
                        if let Some(i) = ifaces.get(epb.if_id as usize) {
                            let ts = epb.decode_ts_f64(i.ts_offset, i.resolution);
                            if let Some(m) = meta(i.linktype, epb.data, ts, epb.if_id) {
                                out.push(m);
                            }
                        }
                    }
                    PcapBlockOwned::NG(Block::SimplePacket(spb)) => {
                        if let Some(i) = ifaces.first() {
                            // SPBs carry no timestamp; keep order using the last one seen.
                            let ts = out.last().map(|m: &PacketMeta| m.ts).unwrap_or(0.0);
                            if let Some(m) = meta(i.linktype, spb.data, ts, 0) {
                                out.push(m);
                            }
                        }
                    }
                    _ => {}
                }
                rdr.consume(offset);
            }
            Err(PcapError::Eof) | Err(PcapError::UnexpectedEof) => break,
            Err(PcapError::Incomplete(_)) => {
                stalls += 1;
                if stalls > 3 || rdr.refill().is_err() {
                    break;
                }
            }
            Err(PcapError::BufferTooSmall) => return Err(bad("a packet is larger than 1 MB")),
            Err(_) => {
                if out.is_empty() {
                    return Err(bad("corrupt data"));
                }
                break;
            }
        }
    }
    Ok(out)
}

/// Parse a capture file from disk.
pub fn parse_capture_file(path: &std::path::Path) -> Result<Vec<PacketMeta>, AppError> {
    let f = std::fs::File::open(path)
        .map_err(|e| AppError::new("capture-missing", format!("The capture file is missing: {e}")))?;
    parse_capture(std::io::BufReader::new(f))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Build an Ethernet + IPv4 + UDP frame (payload bytes are zeros).
    pub fn eth_udp(src: [u8; 4], dst: [u8; 4], sport: u16, dport: u16, payload: usize, id: u16) -> Vec<u8> {
        let mut f = vec![0u8; 12];
        f.extend([0x08, 0x00]);
        let total = (20 + 8 + payload) as u16;
        let mut ip = vec![0x45, 0, 0, 0, 0, 0, 0x40, 0, 64, 17, 0, 0];
        ip[2..4].copy_from_slice(&total.to_be_bytes());
        ip[4..6].copy_from_slice(&id.to_be_bytes());
        ip.extend(src);
        ip.extend(dst);
        f.extend(ip);
        f.extend(sport.to_be_bytes());
        f.extend(dport.to_be_bytes());
        f.extend(((8 + payload) as u16).to_be_bytes());
        f.extend([0, 0]);
        f.extend(vec![0u8; payload]);
        f
    }

    /// Classic little-endian microsecond pcap.
    pub fn pcap(frames: &[(f64, Vec<u8>)], linktype: u32) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend(0xa1b2c3d4u32.to_le_bytes());
        b.extend(2u16.to_le_bytes());
        b.extend(4u16.to_le_bytes());
        b.extend(0i32.to_le_bytes());
        b.extend(0u32.to_le_bytes());
        b.extend(96u32.to_le_bytes());
        b.extend(linktype.to_le_bytes());
        for (ts, f) in frames {
            let sec = ts.floor() as u32;
            let usec = ((ts - ts.floor()) * 1e6).round() as u32;
            let cap = f.len().min(96);
            b.extend(sec.to_le_bytes());
            b.extend(usec.to_le_bytes());
            b.extend((cap as u32).to_le_bytes());
            b.extend((f.len() as u32).to_le_bytes());
            b.extend(&f[..cap]);
        }
        b
    }

    fn pad4(v: &mut Vec<u8>) {
        while !v.len().is_multiple_of(4) {
            v.push(0);
        }
    }

    /// Minimal pcapng: SHB, one IDB (ethernet, µs), EPBs.
    pub fn pcapng(frames: &[(f64, Vec<u8>)]) -> Vec<u8> {
        let mut b = Vec::new();
        // SHB
        b.extend(0x0A0D0D0Au32.to_le_bytes());
        b.extend(28u32.to_le_bytes());
        b.extend(0x1A2B3C4Du32.to_le_bytes());
        b.extend(1u16.to_le_bytes());
        b.extend(0u16.to_le_bytes());
        b.extend((-1i64).to_le_bytes());
        b.extend(28u32.to_le_bytes());
        // IDB
        b.extend(1u32.to_le_bytes());
        b.extend(20u32.to_le_bytes());
        b.extend(1u16.to_le_bytes());
        b.extend(0u16.to_le_bytes());
        b.extend(128u32.to_le_bytes());
        b.extend(20u32.to_le_bytes());
        for (ts, f) in frames {
            let t = (ts * 1e6).round() as u64;
            let mut data = f.clone();
            let cap = data.len();
            pad4(&mut data);
            let len = 32 + data.len() as u32;
            b.extend(6u32.to_le_bytes());
            b.extend(len.to_le_bytes());
            b.extend(0u32.to_le_bytes());
            b.extend(((t >> 32) as u32).to_le_bytes());
            b.extend((t as u32).to_le_bytes());
            b.extend((cap as u32).to_le_bytes());
            b.extend((cap as u32).to_le_bytes());
            b.extend(&data);
            b.extend(len.to_le_bytes());
        }
        b
    }

    #[test]
    fn classic_pcap_ethernet() {
        let frames = vec![
            (100.25, eth_udp([192, 168, 1, 5], [203, 0, 113, 7], 50000, 17500, 60, 1)),
            (100.30, eth_udp([203, 0, 113, 7], [192, 168, 1, 5], 17500, 50000, 120, 2)),
        ];
        let p = parse_capture(std::io::Cursor::new(pcap(&frames, 1))).unwrap();
        assert_eq!(p.len(), 2);
        assert!((p[0].ts - 100.25).abs() < 1e-6);
        assert_eq!(p[0].src, "192.168.1.5".parse::<IpAddr>().unwrap());
        assert_eq!(p[0].dport, 17500);
        assert_eq!(p[0].proto, 17);
        assert_eq!(p[1].ip_len, 20 + 8 + 120);
        assert_eq!(p[1].ip_id, 2);
    }

    #[test]
    fn pcapng_ethernet() {
        let frames = vec![(5.5, eth_udp([10, 0, 0, 2], [1, 2, 3, 4], 1000, 2000, 10, 9))];
        let p = parse_capture(std::io::Cursor::new(pcapng(&frames))).unwrap();
        assert_eq!(p.len(), 1);
        assert!((p[0].ts - 5.5).abs() < 1e-6);
        assert_eq!(p[0].sport, 1000);
    }

    #[test]
    fn truncated_and_empty_files() {
        let frames: Vec<(f64, Vec<u8>)> = (0..10).map(|i| (i as f64, eth_udp([10, 0, 0, 2], [1, 2, 3, 4], 1, 2, 30, i))).collect();
        let full = pcap(&frames, 1);
        let cut = &full[..full.len() - 20];
        let p = parse_capture(std::io::Cursor::new(cut.to_vec())).unwrap();
        assert_eq!(p.len(), 9);
        assert!(parse_capture(std::io::Cursor::new(Vec::<u8>::new())).unwrap().is_empty());
        assert!(parse_capture(std::io::Cursor::new(b"this is not a capture file at all......".to_vec())).is_err());
    }

    #[test]
    fn raw_and_null_linktypes_and_ipv6() {
        let eth = eth_udp([10, 0, 0, 2], [1, 2, 3, 4], 1, 2, 30, 0);
        let ip = eth[14..].to_vec();
        assert!(ip_payload(LT_RAW, &ip, 0).is_some());
        let mut null = 2u32.to_le_bytes().to_vec();
        null.extend(&ip);
        assert_eq!(parse_ip(ip_payload(LT_NULL, &null, 0).unwrap()).unwrap().4, 2);
        // pktap wrapper around ethernet
        let mut pk = vec![0u8; 108];
        pk[0..4].copy_from_slice(&108u32.to_le_bytes());
        pk[8..12].copy_from_slice(&1u32.to_le_bytes());
        pk.extend(&eth);
        assert!(ip_payload(LT_PKTAP, &pk, 0).is_some());
        // IPv6 UDP
        let mut v6 = vec![0x60, 0, 0, 0, 0, 8, 17, 64];
        v6.extend([0x2a, 0, 0x14, 0x50, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
        v6.extend([0x2a, 0, 0x14, 0x50, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2]);
        v6.extend([0x13, 0x88, 0x01, 0xbb, 0, 8, 0, 0]);
        let r = parse_ip(&v6).unwrap();
        assert_eq!((r.2, r.3, r.4, r.5), (17, 5000, 443, 48));
        // ICMP and garbage are ignored
        let mut icmp = ip.clone();
        icmp[9] = 1;
        assert!(parse_ip(&icmp).is_none());
        assert!(parse_ip(&[0x45, 0, 0]).is_none());
        assert!(ip_payload(LT_ETHERNET, &[0u8; 10], 0).is_none());
    }
}
