//! ICMPv4 echo packet building and reply parsing (pure functions).

use std::net::Ipv4Addr;

pub const ICMP_ECHO_REPLY: u8 = 0;
pub const ICMP_DEST_UNREACHABLE: u8 = 3;
pub const ICMP_ECHO_REQUEST: u8 = 8;
pub const ICMP_TIME_EXCEEDED: u8 = 11;

/// What kind of answer a probe got.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EchoKind {
    /// Echo reply from the destination.
    Reply,
    /// A router on the way dropped the packet because its TTL ran out (traceroute hop).
    TtlExceeded,
    /// Destination / network / port unreachable.
    Unreachable,
    /// Fragmentation needed but DF set (path MTU smaller than the packet).
    PacketTooBig,
}

/// A parsed incoming ICMP message that refers to one of our echo requests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedIcmp {
    pub kind: EchoKind,
    pub ident: u16,
    pub seq: u16,
    /// Source of the ICMP message (from the outer IP header when present).
    pub src: Option<Ipv4Addr>,
    /// Destination of our original packet (from the quoted header in error messages).
    pub original_dst: Option<Ipv4Addr>,
}

/// Internet checksum (RFC 1071).
pub fn checksum(data: &[u8]) -> u16 {
    let mut sum: u32 = 0;
    let (pairs, rest) = data.as_chunks::<2>();
    for c in pairs {
        sum += u16::from_be_bytes(*c) as u32;
    }
    if let [last] = rest {
        sum += (*last as u32) << 8;
    }
    while sum >> 16 != 0 {
        sum = (sum & 0xffff) + (sum >> 16);
    }
    !(sum as u16)
}

/// Build an ICMP echo request with `payload_len` bytes of payload.
pub fn build_echo_request(ident: u16, seq: u16, payload_len: usize) -> Vec<u8> {
    let mut pkt = vec![0u8; 8 + payload_len];
    pkt[0] = ICMP_ECHO_REQUEST;
    pkt[1] = 0;
    pkt[4..6].copy_from_slice(&ident.to_be_bytes());
    pkt[6..8].copy_from_slice(&seq.to_be_bytes());
    const FILL: &[u8] = b"MatchReady network check ";
    for (i, b) in pkt[8..].iter_mut().enumerate() {
        *b = FILL[i % FILL.len()];
    }
    let c = checksum(&pkt);
    pkt[2..4].copy_from_slice(&c.to_be_bytes());
    pkt
}

/// Parse an ICMP datagram as received from a DGRAM/RAW ICMP socket. macOS includes the IPv4
/// header; Linux does not. Returns `None` for anything that is not a reply to an echo request.
pub fn parse_icmp(buf: &[u8]) -> Option<ParsedIcmp> {
    if buf.is_empty() {
        return None;
    }
    let (src, icmp) = if buf[0] >> 4 == 4 && buf.len() >= 20 {
        let ihl = ((buf[0] & 0x0f) as usize) * 4;
        if ihl < 20 || buf.len() < ihl + 8 {
            return None;
        }
        // Only ICMP payloads (protocol 1) are interesting.
        if buf[9] != 1 {
            return None;
        }
        (Some(Ipv4Addr::new(buf[12], buf[13], buf[14], buf[15])), &buf[ihl..])
    } else {
        (None, buf)
    };
    if icmp.len() < 8 {
        return None;
    }
    let typ = icmp[0];
    let code = icmp[1];
    match typ {
        ICMP_ECHO_REPLY => Some(ParsedIcmp {
            kind: EchoKind::Reply,
            ident: u16::from_be_bytes([icmp[4], icmp[5]]),
            seq: u16::from_be_bytes([icmp[6], icmp[7]]),
            src,
            original_dst: src,
        }),
        ICMP_TIME_EXCEEDED | ICMP_DEST_UNREACHABLE => {
            let inner = &icmp[8..];
            if inner.len() < 20 || inner[0] >> 4 != 4 {
                return None;
            }
            let ihl = ((inner[0] & 0x0f) as usize) * 4;
            if ihl < 20 || inner.len() < ihl + 8 || inner[9] != 1 {
                return None;
            }
            let dst = Ipv4Addr::new(inner[16], inner[17], inner[18], inner[19]);
            let quoted = &inner[ihl..];
            if quoted[0] != ICMP_ECHO_REQUEST {
                return None;
            }
            let kind = if typ == ICMP_TIME_EXCEEDED {
                EchoKind::TtlExceeded
            } else if code == 4 {
                EchoKind::PacketTooBig
            } else {
                EchoKind::Unreachable
            };
            Some(ParsedIcmp {
                kind,
                ident: u16::from_be_bytes([quoted[4], quoted[5]]),
                seq: u16::from_be_bytes([quoted[6], quoted[7]]),
                src,
                original_dst: Some(dst),
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ipv4_header(src: [u8; 4], dst: [u8; 4], payload_len: usize) -> Vec<u8> {
        let mut h = vec![0u8; 20];
        h[0] = 0x45;
        let total = (20 + payload_len) as u16;
        h[2..4].copy_from_slice(&total.to_be_bytes());
        h[8] = 64;
        h[9] = 1;
        h[12..16].copy_from_slice(&src);
        h[16..20].copy_from_slice(&dst);
        h
    }

    #[test]
    fn checksum_validates() {
        let pkt = build_echo_request(0x1234, 7, 32);
        assert_eq!(pkt.len(), 40);
        assert_eq!(checksum(&pkt), 0, "checksum over a packet including its checksum is 0");
        assert_eq!(pkt[0], 8);
        assert_eq!(u16::from_be_bytes([pkt[4], pkt[5]]), 0x1234);
        assert_eq!(u16::from_be_bytes([pkt[6], pkt[7]]), 7);
        // odd length
        let odd = build_echo_request(1, 1, 33);
        assert_eq!(checksum(&odd), 0);
    }

    #[test]
    fn parses_echo_reply_with_and_without_ip_header() {
        let mut reply = build_echo_request(0xbeef, 42, 16);
        reply[0] = 0;
        let mut with_ip = ipv4_header([1, 1, 1, 1], [192, 168, 1, 10], reply.len());
        with_ip.extend_from_slice(&reply);
        let p = parse_icmp(&with_ip).unwrap();
        assert_eq!(p.kind, EchoKind::Reply);
        assert_eq!((p.ident, p.seq), (0xbeef, 42));
        assert_eq!(p.src, Some(Ipv4Addr::new(1, 1, 1, 1)));
        let p2 = parse_icmp(&reply).unwrap();
        assert_eq!(p2.kind, EchoKind::Reply);
        assert_eq!(p2.src, None);
    }

    #[test]
    fn parses_time_exceeded() {
        let original = build_echo_request(0x0101, 9, 0);
        let mut quoted = ipv4_header([192, 168, 1, 10], [8, 8, 8, 8], original.len());
        quoted.extend_from_slice(&original[..8]);
        let mut icmp = vec![11u8, 0, 0, 0, 0, 0, 0, 0];
        icmp.extend_from_slice(&quoted);
        let mut pkt = ipv4_header([10, 0, 0, 1], [192, 168, 1, 10], icmp.len());
        pkt.extend_from_slice(&icmp);
        let p = parse_icmp(&pkt).unwrap();
        assert_eq!(p.kind, EchoKind::TtlExceeded);
        assert_eq!((p.ident, p.seq), (0x0101, 9));
        assert_eq!(p.src, Some(Ipv4Addr::new(10, 0, 0, 1)));
        assert_eq!(p.original_dst, Some(Ipv4Addr::new(8, 8, 8, 8)));
    }

    #[test]
    fn parses_frag_needed_and_unreachable() {
        let original = build_echo_request(5, 6, 0);
        let mut quoted = ipv4_header([192, 168, 1, 10], [1, 1, 1, 1], 8);
        quoted.extend_from_slice(&original[..8]);
        for (code, kind) in [(4u8, EchoKind::PacketTooBig), (1u8, EchoKind::Unreachable)] {
            let mut icmp = vec![3u8, code, 0, 0, 0, 0, 0x05, 0xdc];
            icmp.extend_from_slice(&quoted);
            assert_eq!(parse_icmp(&icmp).unwrap().kind, kind);
        }
    }

    #[test]
    fn ignores_garbage_and_other_types() {
        assert!(parse_icmp(&[]).is_none());
        assert!(parse_icmp(&[0x45, 0, 0]).is_none());
        let req = build_echo_request(1, 1, 8);
        assert!(parse_icmp(&req).is_none(), "echo requests are not replies");
        // time exceeded quoting a UDP packet (not ours)
        let mut quoted = ipv4_header([192, 168, 1, 10], [1, 1, 1, 1], 8);
        quoted[9] = 17;
        quoted.extend_from_slice(&[0u8; 8]);
        let mut icmp = vec![11u8, 0, 0, 0, 0, 0, 0, 0];
        icmp.extend_from_slice(&quoted);
        assert!(parse_icmp(&icmp).is_none());
    }
}
