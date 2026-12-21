//! Minimal DNS over UDP (RFC 1035): A queries for resolver timing and PTR queries for hop names.
//! Hand-written so we can time each resolver directly instead of going through the OS cache.

use crate::util::{median, round1};
use mrtypes::DnsTiming;
use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;

pub const TYPE_A: u16 = 1;
pub const TYPE_PTR: u16 = 12;

/// Popular names that every resolver has a reason to keep warm; the same list is used for every
/// resolver so the comparison is fair.
pub const TIMING_NAMES: [&str; 5] = ["www.google.com", "www.youtube.com", "www.facebook.com", "www.wikipedia.org", "www.whatsapp.com"];

/// Build a standard recursive query.
pub fn build_query(id: u16, name: &str, qtype: u16) -> Vec<u8> {
    let mut m = Vec::with_capacity(32 + name.len());
    m.extend_from_slice(&id.to_be_bytes());
    m.extend_from_slice(&0x0100u16.to_be_bytes()); // RD
    m.extend_from_slice(&1u16.to_be_bytes()); // QDCOUNT
    m.extend_from_slice(&[0, 0, 0, 0, 0, 0]); // AN, NS, AR
    for label in name.trim_end_matches('.').split('.') {
        let l = label.as_bytes();
        let len = l.len().min(63);
        m.push(len as u8);
        m.extend_from_slice(&l[..len]);
    }
    m.push(0);
    m.extend_from_slice(&qtype.to_be_bytes());
    m.extend_from_slice(&1u16.to_be_bytes()); // IN
    m
}

/// Response summary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DnsResponse {
    pub id: u16,
    pub rcode: u8,
    pub answers: Vec<(u16, Vec<u8>, usize)>, // (type, rdata, rdata offset in message)
}

/// Read a (possibly compressed) domain name starting at `pos`. Returns (name, position after it).
pub fn read_name(msg: &[u8], mut pos: usize) -> Option<(String, usize)> {
    let mut labels: Vec<String> = Vec::new();
    let mut jumped = false;
    let mut end = 0usize;
    for _ in 0..128 {
        let len = *msg.get(pos)? as usize;
        if len == 0 {
            if !jumped {
                end = pos + 1;
            }
            return Some((labels.join("."), end));
        }
        if len & 0xc0 == 0xc0 {
            let ptr = ((len & 0x3f) << 8) | *msg.get(pos + 1)? as usize;
            if !jumped {
                end = pos + 2;
            }
            jumped = true;
            if ptr >= msg.len() {
                return None;
            }
            pos = ptr;
            continue;
        }
        let label = msg.get(pos + 1..pos + 1 + len)?;
        labels.push(String::from_utf8_lossy(label).into_owned());
        pos += 1 + len;
    }
    None
}

pub fn parse_response(msg: &[u8]) -> Option<DnsResponse> {
    if msg.len() < 12 {
        return None;
    }
    let id = u16::from_be_bytes([msg[0], msg[1]]);
    let flags = u16::from_be_bytes([msg[2], msg[3]]);
    if flags & 0x8000 == 0 {
        return None; // not a response
    }
    let rcode = (flags & 0x000f) as u8;
    let qd = u16::from_be_bytes([msg[4], msg[5]]) as usize;
    let an = u16::from_be_bytes([msg[6], msg[7]]) as usize;
    let mut pos = 12;
    for _ in 0..qd {
        let (_, p) = read_name(msg, pos)?;
        pos = p + 4;
    }
    let mut answers = Vec::new();
    for _ in 0..an {
        let (_, p) = read_name(msg, pos)?;
        let typ = u16::from_be_bytes([*msg.get(p)?, *msg.get(p + 1)?]);
        let rdlen = u16::from_be_bytes([*msg.get(p + 8)?, *msg.get(p + 9)?]) as usize;
        let start = p + 10;
        let rdata = msg.get(start..start + rdlen)?.to_vec();
        answers.push((typ, rdata, start));
        pos = start + rdlen;
    }
    Some(DnsResponse { id, rcode, answers })
}

/// in-addr.arpa / ip6.arpa name for a PTR lookup.
pub fn reverse_name(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            format!("{}.{}.{}.{}.in-addr.arpa", o[3], o[2], o[1], o[0])
        }
        IpAddr::V6(v6) => {
            let mut s = String::new();
            for b in v6.octets().iter().rev() {
                s.push_str(&format!("{:x}.{:x}.", b & 0x0f, b >> 4));
            }
            s.push_str("ip6.arpa");
            s
        }
    }
}

/// Send one query and wait for the matching answer. Returns (elapsed ms, raw response).
pub async fn exchange(server: IpAddr, name: &str, qtype: u16, timeout: Duration) -> Option<(f64, Vec<u8>)> {
    let bind: SocketAddr = if server.is_ipv4() { "0.0.0.0:0".parse().ok()? } else { "[::]:0".parse().ok()? };
    let sock = UdpSocket::bind(bind).await.ok()?;
    let id: u16 = rand::random();
    let q = build_query(id, name, qtype);
    let start = Instant::now();
    sock.send_to(&q, SocketAddr::new(server, 53)).await.ok()?;
    let mut buf = vec![0u8; 1500];
    let deadline = start + timeout;
    loop {
        let left = deadline.checked_duration_since(Instant::now())?;
        let (n, from) = tokio::time::timeout(left, sock.recv_from(&mut buf)).await.ok()?.ok()?;
        if from.ip() != server {
            continue;
        }
        let resp = &buf[..n];
        if resp.len() >= 2 && u16::from_be_bytes([resp[0], resp[1]]) == id {
            return Some((start.elapsed().as_secs_f64() * 1000.0, resp.to_vec()));
        }
    }
}

/// Time `names` against one resolver; a lookup counts when the server answers with NOERROR or
/// NXDOMAIN (both mean the resolver worked).
pub async fn time_resolver(server: IpAddr, label: &str, names: &[&str], timeout: Duration) -> DnsTiming {
    let mut times = Vec::new();
    for n in names {
        if let Some((ms, raw)) = exchange(server, n, TYPE_A, timeout).await {
            if let Some(r) = parse_response(&raw) {
                if r.rcode == 0 || r.rcode == 3 {
                    times.push(ms);
                }
            }
        }
    }
    let med = median(&times).map(round1);
    DnsTiming { resolver: server.to_string(), label: label.to_string(), median_ms: med, ok: times.len() * 2 > names.len() }
}

/// Reverse lookup (PTR) through `server`.
pub async fn reverse_lookup(server: IpAddr, ip: IpAddr, timeout: Duration) -> Option<String> {
    let (_, raw) = exchange(server, &reverse_name(ip), TYPE_PTR, timeout).await?;
    let r = parse_response(&raw)?;
    if r.rcode != 0 {
        return None;
    }
    for (typ, _, off) in &r.answers {
        if *typ == TYPE_PTR {
            if let Some((name, _)) = read_name(&raw, *off) {
                if !name.is_empty() {
                    return Some(name.trim_end_matches('.').to_string());
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_layout() {
        let q = build_query(0xabcd, "www.google.com", TYPE_A);
        assert_eq!(&q[..4], &[0xab, 0xcd, 0x01, 0x00]);
        assert_eq!(&q[4..6], &[0, 1]);
        assert_eq!(q[12], 3);
        assert_eq!(&q[13..16], b"www");
        assert_eq!(&q[q.len() - 4..], &[0, 1, 0, 1]);
    }

    fn sample_ptr_response() -> Vec<u8> {
        let mut m = build_query(7, "1.1.1.1.in-addr.arpa", TYPE_PTR);
        m[2] = 0x81;
        m[3] = 0x80; // QR, RD, RA, NOERROR
        m[7] = 1; // ANCOUNT
        // answer: pointer to question name at 12
        m.extend_from_slice(&[0xc0, 12]);
        m.extend_from_slice(&TYPE_PTR.to_be_bytes());
        m.extend_from_slice(&1u16.to_be_bytes());
        m.extend_from_slice(&300u32.to_be_bytes());
        let rdata: Vec<u8> = {
            let mut r = Vec::new();
            for l in ["one", "one", "one", "one"] {
                r.push(l.len() as u8);
                r.extend_from_slice(l.as_bytes());
            }
            r.push(0);
            r
        };
        m.extend_from_slice(&(rdata.len() as u16).to_be_bytes());
        m.extend_from_slice(&rdata);
        m
    }

    #[test]
    fn parses_ptr_with_compression() {
        let m = sample_ptr_response();
        let r = parse_response(&m).unwrap();
        assert_eq!(r.id, 7);
        assert_eq!(r.rcode, 0);
        assert_eq!(r.answers.len(), 1);
        let (typ, _, off) = &r.answers[0];
        assert_eq!(*typ, TYPE_PTR);
        assert_eq!(read_name(&m, *off).unwrap().0, "one.one.one.one");
        assert_eq!(read_name(&m, 12).unwrap().0, "1.1.1.1.in-addr.arpa");
    }

    #[test]
    fn rejects_bad_messages() {
        assert!(parse_response(&[0; 5]).is_none());
        let q = build_query(1, "a.b", TYPE_A);
        assert!(parse_response(&q).is_none(), "queries are not responses");
        // pointer loop must not hang
        let mut m = vec![0u8; 12];
        m.extend_from_slice(&[0xc0, 12]);
        assert!(read_name(&m, 12).is_none());
    }

    #[test]
    fn reverse_names() {
        assert_eq!(reverse_name("192.0.2.5".parse().unwrap()), "5.2.0.192.in-addr.arpa");
        let v6 = reverse_name("2001:db8::1".parse().unwrap());
        assert!(v6.starts_with("1.0.0.0."));
        assert!(v6.ends_with("8.b.d.0.1.0.0.2.ip6.arpa"));
    }
}
