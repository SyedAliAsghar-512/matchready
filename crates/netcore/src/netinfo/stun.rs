//! STUN binding requests (RFC 5389), hand-written. One UDP socket talks to several servers so the
//! mapped ports can be compared (NAT mapping behaviour, RFC 4787).

use rand::RngCore;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;
use tokio::net::UdpSocket;

const MAGIC: u32 = 0x2112_A442;
const BINDING_REQUEST: u16 = 0x0001;
const BINDING_SUCCESS: u16 = 0x0101;
const ATTR_MAPPED_ADDRESS: u16 = 0x0001;
const ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;

pub fn build_request(txid: &[u8; 12]) -> Vec<u8> {
    let mut m = Vec::with_capacity(20);
    m.extend_from_slice(&BINDING_REQUEST.to_be_bytes());
    m.extend_from_slice(&0u16.to_be_bytes());
    m.extend_from_slice(&MAGIC.to_be_bytes());
    m.extend_from_slice(txid);
    m
}

/// Parse a Binding Success response for `txid`; returns the mapped (public) address.
pub fn parse_response(msg: &[u8], txid: &[u8; 12]) -> Option<SocketAddr> {
    if msg.len() < 20 {
        return None;
    }
    let typ = u16::from_be_bytes([msg[0], msg[1]]);
    let len = u16::from_be_bytes([msg[2], msg[3]]) as usize;
    if typ != BINDING_SUCCESS || u32::from_be_bytes([msg[4], msg[5], msg[6], msg[7]]) != MAGIC || &msg[8..20] != txid {
        return None;
    }
    let body = msg.get(20..20 + len)?;
    let mut pos = 0;
    let mut plain: Option<SocketAddr> = None;
    while pos + 4 <= body.len() {
        let at = u16::from_be_bytes([body[pos], body[pos + 1]]);
        let alen = u16::from_be_bytes([body[pos + 2], body[pos + 3]]) as usize;
        let val = body.get(pos + 4..pos + 4 + alen)?;
        match at {
            ATTR_XOR_MAPPED_ADDRESS => {
                if let Some(a) = decode_address(val, Some(txid)) {
                    return Some(a);
                }
            }
            ATTR_MAPPED_ADDRESS => plain = decode_address(val, None),
            _ => {}
        }
        pos += 4 + alen.div_ceil(4) * 4;
    }
    plain
}

fn decode_address(val: &[u8], xor_txid: Option<&[u8; 12]>) -> Option<SocketAddr> {
    if val.len() < 8 {
        return None;
    }
    let family = val[1];
    let mut port = u16::from_be_bytes([val[2], val[3]]);
    if xor_txid.is_some() {
        port ^= (MAGIC >> 16) as u16;
    }
    match family {
        0x01 => {
            let mut a = [val[4], val[5], val[6], val[7]];
            if xor_txid.is_some() {
                let c = MAGIC.to_be_bytes();
                for i in 0..4 {
                    a[i] ^= c[i];
                }
            }
            Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::from(a)), port))
        }
        0x02 if val.len() >= 20 => {
            let mut a = [0u8; 16];
            a.copy_from_slice(&val[4..20]);
            if let Some(t) = xor_txid {
                let mut key = [0u8; 16];
                key[..4].copy_from_slice(&MAGIC.to_be_bytes());
                key[4..].copy_from_slice(t);
                for i in 0..16 {
                    a[i] ^= key[i];
                }
            }
            Some(SocketAddr::new(IpAddr::V6(a.into()), port))
        }
        _ => None,
    }
}

/// One binding request with two retransmissions. Returns the mapped address.
pub async fn binding(sock: &UdpSocket, server: SocketAddr, timeout: Duration) -> Option<SocketAddr> {
    let mut txid = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut txid);
    let req = build_request(&txid);
    let mut buf = [0u8; 1024];
    let per_try = timeout / 3;
    for _ in 0..3 {
        if sock.send_to(&req, server).await.is_err() {
            return None;
        }
        let deadline = tokio::time::Instant::now() + per_try;
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            if left.is_zero() {
                break;
            }
            match tokio::time::timeout(left, sock.recv_from(&mut buf)).await {
                Ok(Ok((n, from))) if from == server => {
                    if let Some(a) = parse_response(&buf[..n], &txid) {
                        return Some(a);
                    }
                }
                Ok(Ok(_)) => continue,
                _ => break,
            }
        }
    }
    None
}

/// Result of asking one STUN server.
#[derive(Debug, Clone, PartialEq)]
pub struct StunAnswer {
    pub server: SocketAddr,
    pub mapped: SocketAddr,
}

/// Query each server (host:port) from one local socket. Unresolvable / silent servers are skipped.
pub async fn query_all(servers: &[String], timeout: Duration) -> (Option<SocketAddr>, Vec<StunAnswer>) {
    let Ok(sock) = UdpSocket::bind("0.0.0.0:0").await else { return (None, vec![]) };
    let local = sock.local_addr().ok();
    let mut out = Vec::new();
    let mut seen: Vec<SocketAddr> = Vec::new();
    for s in servers {
        let (host, port) = crate::util::split_host_port(s, 3478);
        let Ok(ip) = crate::util::resolve_ipv4(&host, Duration::from_secs(3)).await else { continue };
        let server = SocketAddr::new(IpAddr::V4(ip), port);
        if seen.contains(&server) {
            continue;
        }
        seen.push(server);
        if let Some(mapped) = binding(&sock, server, timeout).await {
            out.push(StunAnswer { server, mapped });
        }
    }
    (local, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn response(txid: &[u8; 12], mapped: SocketAddr, xor: bool) -> Vec<u8> {
        let mut attr = Vec::new();
        let (typ, port, addr) = match mapped {
            SocketAddr::V4(v4) => {
                let mut port = v4.port();
                let mut a = v4.ip().octets();
                if xor {
                    port ^= (MAGIC >> 16) as u16;
                    let c = MAGIC.to_be_bytes();
                    for i in 0..4 {
                        a[i] ^= c[i];
                    }
                }
                (if xor { ATTR_XOR_MAPPED_ADDRESS } else { ATTR_MAPPED_ADDRESS }, port, a)
            }
            _ => unreachable!(),
        };
        attr.extend_from_slice(&typ.to_be_bytes());
        attr.extend_from_slice(&8u16.to_be_bytes());
        attr.extend_from_slice(&[0, 1]);
        attr.extend_from_slice(&port.to_be_bytes());
        attr.extend_from_slice(&addr);
        let mut m = Vec::new();
        m.extend_from_slice(&BINDING_SUCCESS.to_be_bytes());
        m.extend_from_slice(&(attr.len() as u16).to_be_bytes());
        m.extend_from_slice(&MAGIC.to_be_bytes());
        m.extend_from_slice(txid);
        m.extend_from_slice(&attr);
        m
    }

    #[test]
    fn request_layout() {
        let t = [7u8; 12];
        let r = build_request(&t);
        assert_eq!(r.len(), 20);
        assert_eq!(&r[0..2], &[0, 1]);
        assert_eq!(&r[4..8], &MAGIC.to_be_bytes());
        assert_eq!(&r[8..], &t);
    }

    #[test]
    fn xor_and_plain_mapped_address() {
        let t = [3u8; 12];
        let a: SocketAddr = "203.0.113.9:54321".parse().unwrap();
        assert_eq!(parse_response(&response(&t, a, true), &t), Some(a));
        assert_eq!(parse_response(&response(&t, a, false), &t), Some(a));
        // wrong transaction id
        assert_eq!(parse_response(&response(&t, a, true), &[4u8; 12]), None);
        assert_eq!(parse_response(&[0u8; 10], &t), None);
    }

    #[test]
    fn xor_v6() {
        let t = [9u8; 12];
        let ip: std::net::Ipv6Addr = "2001:db8::42".parse().unwrap();
        let mut a = ip.octets();
        let mut key = [0u8; 16];
        key[..4].copy_from_slice(&MAGIC.to_be_bytes());
        key[4..].copy_from_slice(&t);
        for i in 0..16 {
            a[i] ^= key[i];
        }
        let mut val = vec![0u8, 2];
        val.extend_from_slice(&(443u16 ^ (MAGIC >> 16) as u16).to_be_bytes());
        val.extend_from_slice(&a);
        assert_eq!(decode_address(&val, Some(&t)), Some(SocketAddr::new(IpAddr::V6(ip), 443)));
    }
}
