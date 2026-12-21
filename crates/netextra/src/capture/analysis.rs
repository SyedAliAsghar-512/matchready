//! Pure flow analysis on packet headers.
//!
//! * Match mode: rank remote flows by how much they look like a game stream (UDP, both
//!   directions, steady 15–60 packets/s, long-lived, small packets, not a well-known service
//!   port, public IP). Jitter = mean change between consecutive server→client inter-arrival
//!   gaps; loss bursts = gaps longer than 3× the median gap; RTT only when request/reply
//!   pairing is clearly valid.
//! * Server-list mode: find bursts of new small request/reply UDP exchanges (the game pinging
//!   one test server per region when the server list opens), split them into rounds, keep the
//!   servers seen in both rounds, and measure RTT = outgoing packet → next reply.

use super::packets::PacketMeta;
use crate::util::{is_non_public, median};
use std::collections::{BTreeMap, HashSet};
use std::net::IpAddr;

/// Ports that are never the game: DNS, HTTP(S), NTP, mDNS, SSDP.
pub const EXCLUDED_PORTS: [u16; 6] = [53, 80, 443, 123, 5353, 1900];

/// Direction relative to this home network.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dir {
    /// From the phone/PC to the internet.
    Out,
    /// From the internet to the phone/PC.
    In,
}

/// Remote endpoint of a flow.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct FlowKey {
    /// Remote IP.
    pub ip: IpAddr,
    /// Remote port.
    pub port: u16,
    /// 6 = TCP, 17 = UDP.
    pub proto: u8,
}

/// Packets of one remote endpoint, split by direction.
#[derive(Debug, Clone, Default)]
pub struct Flow {
    /// Outgoing timestamps (s, sorted).
    pub out_t: Vec<f64>,
    /// Incoming timestamps (s, sorted).
    pub in_t: Vec<f64>,
    /// Outgoing IP sizes.
    pub out_len: Vec<u16>,
    /// Incoming IP sizes.
    pub in_len: Vec<u16>,
}

impl Flow {
    /// First packet time.
    pub fn first(&self) -> f64 {
        self.out_t.first().copied().unwrap_or(f64::MAX).min(self.in_t.first().copied().unwrap_or(f64::MAX))
    }
    /// Last packet time.
    pub fn last(&self) -> f64 {
        self.out_t.last().copied().unwrap_or(f64::MIN).max(self.in_t.last().copied().unwrap_or(f64::MIN))
    }
    fn avg(v: &[u16]) -> f64 {
        if v.is_empty() {
            0.0
        } else {
            v.iter().map(|x| *x as f64).sum::<f64>() / v.len() as f64
        }
    }
}

/// Classify a packet as outgoing/incoming using the set of local (home-side) addresses.
fn direction(p: &PacketMeta, local: &HashSet<IpAddr>) -> Option<(Dir, FlowKey)> {
    let s_local = local.contains(&p.src);
    let d_local = local.contains(&p.dst);
    match (s_local, d_local) {
        (true, false) => Some((Dir::Out, FlowKey { ip: p.dst, port: p.dport, proto: p.proto })),
        (false, true) => Some((Dir::In, FlowKey { ip: p.src, port: p.sport, proto: p.proto })),
        _ => None,
    }
}

/// Home-side addresses: every non-public address seen; if none (PC with a public IP), the
/// single busiest address.
pub fn local_addresses(packets: &[PacketMeta]) -> HashSet<IpAddr> {
    let mut set: HashSet<IpAddr> = HashSet::new();
    let mut count: BTreeMap<IpAddr, usize> = BTreeMap::new();
    for p in packets {
        for a in [p.src, p.dst] {
            if is_non_public(&a) {
                set.insert(a);
            }
            *count.entry(a).or_default() += 1;
        }
    }
    if set.is_empty() {
        if let Some((a, _)) = count.into_iter().max_by_key(|(_, c)| *c) {
            set.insert(a);
        }
    }
    set
}

/// Drop duplicate copies of the same packet (pktmon logs a packet at every NIC it crosses, and
/// NAT rewrites the home side): same protocol, remote endpoint, IP length and IP id within
/// 3 ms. Only used for pktmon captures.
pub fn dedupe(packets: &mut Vec<PacketMeta>) {
    packets.sort_by(|a, b| a.ts.total_cmp(&b.ts));
    let remote_of = |p: &PacketMeta| {
        if !is_non_public(&p.src) && is_non_public(&p.dst) {
            (p.src, p.sport)
        } else {
            (p.dst, p.dport)
        }
    };
    let mut out: Vec<PacketMeta> = Vec::with_capacity(packets.len());
    let mut recent: Vec<(f64, IpAddr, u16, u16, u16, u8)> = Vec::new();
    for p in packets.drain(..) {
        recent.retain(|r| p.ts - r.0 <= 0.003);
        let (rip, rport) = remote_of(&p);
        let dup = recent.iter().any(|r| r.1 == rip && r.2 == rport && r.3 == p.ip_len && r.4 == p.ip_id && r.5 == p.proto);
        if dup {
            continue;
        }
        recent.push((p.ts, rip, rport, p.ip_len, p.ip_id, p.proto));
        out.push(p);
    }
    *packets = out;
}

/// Group packets into flows by remote endpoint.
pub fn build_flows(packets: &[PacketMeta]) -> BTreeMap<FlowKey, Flow> {
    let local = local_addresses(packets);
    let mut flows: BTreeMap<FlowKey, Flow> = BTreeMap::new();
    for p in packets {
        let Some((dir, key)) = direction(p, &local) else { continue };
        let f = flows.entry(key).or_default();
        match dir {
            Dir::Out => {
                f.out_t.push(p.ts);
                f.out_len.push(p.ip_len);
            }
            Dir::In => {
                f.in_t.push(p.ts);
                f.in_len.push(p.ip_len);
            }
        }
    }
    for f in flows.values_mut() {
        f.out_t.sort_by(|a, b| a.total_cmp(b));
        f.in_t.sort_by(|a, b| a.total_cmp(b));
    }
    flows
}

fn gaps(t: &[f64]) -> Vec<f64> {
    t.windows(2).map(|w| w[1] - w[0]).collect()
}

/// Mean absolute change between consecutive inter-arrival gaps (ms).
pub fn interarrival_jitter_ms(in_t: &[f64]) -> Option<f64> {
    let g = gaps(in_t);
    if g.len() < 3 {
        return None;
    }
    let d: Vec<f64> = g.windows(2).map(|w| (w[1] - w[0]).abs()).collect();
    Some(d.iter().sum::<f64>() / d.len() as f64 * 1000.0)
}

/// Gaps longer than 3× the median gap (and at least 50 ms).
pub fn loss_bursts(in_t: &[f64]) -> u32 {
    let g = gaps(in_t);
    let Some(m) = median(&g) else { return 0 };
    let limit = (m * 3.0).max(0.05);
    g.iter().filter(|x| **x > limit).count() as u32
}

/// Delays (s) from each outgoing packet to the next incoming packet before the following
/// outgoing packet, limited to `max_delay`.
pub fn pair_delays(out_t: &[f64], in_t: &[f64], max_delay: f64) -> Vec<f64> {
    let mut d = Vec::new();
    let mut j = 0usize;
    for (i, &t) in out_t.iter().enumerate() {
        while j < in_t.len() && in_t[j] <= t {
            j += 1;
        }
        let Some(&reply) = in_t.get(j) else { break };
        let next_out = out_t.get(i + 1).copied().unwrap_or(f64::MAX);
        if reply < next_out && reply - t <= max_delay {
            d.push(reply - t);
        }
    }
    d
}

/// RTT (ms) only when request/reply pairing clearly works: most requests answered, replies
/// tightly grouped, and the reply delay much shorter than the request interval (otherwise two
/// independent streams would produce a meaningless number).
pub fn paired_rtt_ms(out_t: &[f64], in_t: &[f64]) -> Option<f64> {
    let d = pair_delays(out_t, in_t, 1.0);
    if out_t.len() < 3 || (d.len() as f64) < 0.6 * out_t.len() as f64 {
        return None;
    }
    let m = median(&d)?;
    let interval = median(&gaps(out_t))?;
    let mad = median(&d.iter().map(|x| (x - m).abs()).collect::<Vec<_>>())?;
    if m <= 0.0 || interval < 3.0 * m || mad / m > 0.5 {
        return None;
    }
    Some(m * 1000.0)
}

/// Match-mode metrics for one flow.
#[derive(Debug, Clone, PartialEq)]
pub struct FlowScore {
    /// Remote endpoint.
    pub key: FlowKey,
    /// 0..1 likelihood that this is the game stream.
    pub score: f64,
    /// Incoming packets per second.
    pub pps_in: f64,
    /// Seconds between first and last packet.
    pub duration: f64,
    /// Jitter (ms).
    pub jitter_ms: Option<f64>,
    /// Gaps > 3× median.
    pub loss_bursts: u32,
    /// RTT when pairing works.
    pub rtt_ms: Option<f64>,
    /// Packet counts.
    pub packets_out: u32,
    /// Packet counts.
    pub packets_in: u32,
    /// First seen, seconds from capture start.
    pub first_seen: f64,
}

fn rate_score(pps: f64) -> f64 {
    if (15.0..=60.0).contains(&pps) {
        1.0
    } else if (5.0..15.0).contains(&pps) {
        (pps - 5.0) / 10.0
    } else if pps > 60.0 && pps <= 120.0 {
        (120.0 - pps) / 60.0
    } else {
        0.0
    }
}

/// Score every remote flow for match mode; best first.
pub fn score_flows(flows: &BTreeMap<FlowKey, Flow>, capture_start: f64, capture_secs: f64) -> Vec<FlowScore> {
    let mut v = Vec::new();
    for (key, f) in flows {
        let duration = (f.last() - f.first()).max(0.0);
        let pps_in = f.in_t.len() as f64 / duration.max(1.0);
        let excluded = EXCLUDED_PORTS.contains(&key.port) || is_non_public(&key.ip);
        let bidir = f.in_t.len() >= 10 && f.out_t.len() >= 10;
        let g = gaps(&f.in_t);
        let steady = match median(&g) {
            Some(m) if m > 0.0 => {
                let mad = median(&g.iter().map(|x| (x - m).abs()).collect::<Vec<_>>()).unwrap_or(m);
                1.0 - (mad / m).min(1.0)
            }
            _ => 0.0,
        };
        let dur_score = (duration / (0.6 * capture_secs).clamp(30.0, 600.0)).min(1.0);
        let avg_in = Flow::avg(&f.in_len);
        let size_score = if avg_in <= 400.0 { 1.0 } else if avg_in <= 1000.0 { 0.5 } else { 0.2 };
        let mut score = if bidir && !excluded {
            0.35 * rate_score(pps_in) + 0.30 * dur_score + 0.20 * steady + 0.15 * size_score
        } else {
            0.0
        };
        if key.proto == 6 {
            score *= 0.3;
        }
        v.push(FlowScore {
            key: *key,
            score: (score * 1000.0).round() / 1000.0,
            pps_in: (pps_in * 10.0).round() / 10.0,
            duration,
            jitter_ms: interarrival_jitter_ms(&f.in_t).map(|j| (j * 100.0).round() / 100.0),
            loss_bursts: loss_bursts(&f.in_t),
            rtt_ms: paired_rtt_ms(&f.out_t, &f.in_t).map(|r| (r * 100.0).round() / 100.0),
            packets_out: f.out_t.len() as u32,
            packets_in: f.in_t.len() as u32,
            first_seen: (f.first() - capture_start).max(0.0),
        });
    }
    v.sort_by(|a, b| b.score.total_cmp(&a.score).then(b.packets_in.cmp(&a.packets_in)));
    v
}

/// One candidate region-test server from the server-list capture.
#[derive(Debug, Clone, PartialEq)]
pub struct ListCandidate {
    /// Remote endpoint.
    pub key: FlowKey,
    /// Median RTT (ms) from request → reply pairs.
    pub rtt_ms: Option<f64>,
    /// Which rounds (0-based) the server was pinged in.
    pub rounds: Vec<usize>,
    /// Packet counts.
    pub packets_out: u32,
    /// Packet counts.
    pub packets_in: u32,
    /// First seen, seconds from capture start.
    pub first_seen: f64,
}

/// Result of the server-list burst analysis.
#[derive(Debug, Clone, PartialEq)]
pub struct ServerListScan {
    /// Number of rounds (server-list openings) detected.
    pub rounds: usize,
    /// Candidates kept (in both rounds when two or more rounds were seen).
    pub candidates: Vec<ListCandidate>,
}

/// Find server-list ping bursts. Each endpoint's activity is split into episodes (gap > 5 s);
/// episode starts from different servers within 3 s form one round.
/// UDP port PUBG MOBILE's server list pings (22-byte probes), seen in real captures.
pub const PUBG_PING_PORT: u16 = 8030;

pub fn server_list_scan(flows: &BTreeMap<FlowKey, Flow>, capture_start: f64) -> ServerListScan {
    // 1) small request/reply UDP endpoints
    let mut eps: Vec<(FlowKey, Vec<(f64, f64)>)> = Vec::new();
    for (key, f) in flows {
        if key.proto != 17 || EXCLUDED_PORTS.contains(&key.port) || is_non_public(&key.ip) {
            continue;
        }
        if f.out_t.is_empty() || f.in_t.is_empty() || f.out_t.len() > 400 {
            continue;
        }
        if Flow::avg(&f.out_len) > 200.0 || Flow::avg(&f.in_len) > 300.0 {
            continue;
        }
        let mut all: Vec<f64> = f.out_t.iter().chain(f.in_t.iter()).copied().collect();
        all.sort_by(|a, b| a.total_cmp(b));
        let mut episodes: Vec<(f64, f64)> = Vec::new();
        for t in all {
            match episodes.last_mut() {
                Some(e) if t - e.1 <= 5.0 => e.1 = t,
                _ => episodes.push((t, t)),
            }
        }
        // A long, busy exchange is a stream (match / voice), not a ping test. The server list
        // keeps pinging slowly (about one probe a second) for as long as it is open, so only
        // treat long episodes as streams when they are also busy.
        let total = (f.out_t.len() + f.in_t.len()) as f64;
        let busy_stream = episodes.iter().any(|e| {
            let len = e.1 - e.0;
            len > 20.0 && total / len.max(1.0) > 4.0
        });
        if busy_stream {
            continue;
        }
        eps.push((*key, episodes));
    }
    // 2) cluster episode starts into rounds
    let mut starts: Vec<(f64, usize)> = Vec::new();
    for (i, (_, e)) in eps.iter().enumerate() {
        for ep in e {
            starts.push((ep.0, i));
        }
    }
    starts.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut clusters: Vec<(f64, Vec<usize>)> = Vec::new();
    for (t, idx) in starts {
        match clusters.last_mut() {
            Some(c) if t - c.0 <= 3.0 => {
                if !c.1.contains(&idx) {
                    c.1.push(idx);
                }
            }
            _ => clusters.push((t, vec![idx])),
        }
    }
    let rounds: Vec<Vec<usize>> = clusters.into_iter().filter(|c| c.1.len() >= 2).map(|c| c.1).collect();
    let n_rounds = rounds.len();
    // 3) candidates with their rounds
    let mut cands: Vec<ListCandidate> = Vec::new();
    for (i, (key, _)) in eps.iter().enumerate() {
        let in_rounds: Vec<usize> = rounds.iter().enumerate().filter(|(_, r)| r.contains(&i)).map(|(n, _)| n).collect();
        // PUBG MOBILE's region ping servers answer small UDP probes on port 8030 (seen in real
        // iPhone captures); those count even when the list stayed open between the two looks.
        let known_ping_port = key.port == PUBG_PING_PORT;
        if in_rounds.is_empty() && !known_ping_port {
            continue;
        }
        if n_rounds >= 2 && in_rounds.len() < 2 && !known_ping_port {
            continue;
        }
        let f = &flows[key];
        let d = pair_delays(&f.out_t, &f.in_t, 1.0);
        cands.push(ListCandidate {
            key: *key,
            rtt_ms: median(&d).map(|m| (m * 100_000.0).round() / 100.0),
            rounds: in_rounds,
            packets_out: f.out_t.len() as u32,
            packets_in: f.in_t.len() as u32,
            first_seen: (f.first() - capture_start).max(0.0),
        });
    }
    // 4) one entry per IP (a server may answer on two ports): keep the busiest
    cands.sort_by(|a, b| a.key.ip.cmp(&b.key.ip).then((b.packets_in + b.packets_out).cmp(&(a.packets_in + a.packets_out))));
    cands.dedup_by(|a, b| a.key.ip == b.key.ip);
    cands.sort_by(|a, b| a.rtt_ms.unwrap_or(f64::MAX).total_cmp(&b.rtt_ms.unwrap_or(f64::MAX)));
    ServerListScan { rounds: n_rounds, candidates: cands }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub fn pkt(ts: f64, src: &str, dst: &str, sport: u16, dport: u16, len: u16) -> PacketMeta {
        PacketMeta { ts, src: src.parse().unwrap(), dst: dst.parse().unwrap(), proto: 17, sport, dport, ip_len: len, ip_id: (ts * 1000.0) as u16, if_id: 0 }
    }

    const PHONE: &str = "192.168.137.2";

    #[test]
    fn slow_continuous_pings_on_the_pubg_port_are_found() {
        // The list stays open ~40 s and the game pings two servers about once a second.
        let mut v = Vec::new();
        for i in 0..40 {
            let t = 100.0 + i as f64;
            v.push(pkt(t, PHONE, "156.59.155.102", 50001, 8030, 50));
            v.push(pkt(t + 0.012, "156.59.155.102", PHONE, 8030, 50001, 50));
            v.push(pkt(t + 0.1, PHONE, "162.62.64.224", 50002, 8030, 50));
            v.push(pkt(t + 0.231, "162.62.64.224", PHONE, 8030, 50002, 50));
        }
        let flows = build_flows(&v);
        let scan = server_list_scan(&flows, 100.0);
        let ips: Vec<String> = scan.candidates.iter().map(|c| c.key.ip.to_string()).collect();
        assert!(ips.contains(&"156.59.155.102".to_string()), "{ips:?}");
        assert!(ips.contains(&"162.62.64.224".to_string()), "{ips:?}");
    }

    /// A synthetic match: game server streams at 30 pps both ways for `secs`, plus noise.
    pub fn match_capture(secs: f64) -> Vec<PacketMeta> {
        let mut v = Vec::new();
        let game = "43.155.10.20";
        // client input at 30 Hz
        let mut t = 0.0;
        while t < secs {
            v.push(pkt(t, PHONE, game, 40000, 17500, 90));
            t += 1.0 / 30.0;
        }
        // server snapshots on their own clock (30.3 Hz) with small jitter; a 400 ms hole at 20 s
        let mut t = 0.011;
        let mut i = 0;
        while t < secs {
            let jitter = if i % 7 == 0 { 0.004 } else { 0.0 };
            if !(20.0..20.4).contains(&t) {
                v.push(pkt(t + jitter, game, PHONE, 17500, 40000, 140));
            }
            t += 1.0 / 30.3;
            i += 1;
        }
        // HTTPS noise (excluded port) with lots of packets
        for k in 0..2000 {
            let tt = k as f64 * 0.05;
            v.push(pkt(tt, PHONE, "142.250.1.1", 40001, 443, 1200));
            v.push(pkt(tt + 0.02, "142.250.1.1", PHONE, 443, 40001, 1400));
        }
        // a short voice-chat-like UDP burst
        for k in 0..300 {
            let tt = 5.0 + k as f64 * 0.02;
            v.push(pkt(tt, PHONE, "52.1.2.3", 40002, 3478, 200));
            v.push(pkt(tt + 0.01, "52.1.2.3", PHONE, 3478, 40002, 200));
        }
        // DNS
        v.push(pkt(1.0, PHONE, "8.8.8.8", 40003, 53, 70));
        v.push(pkt(1.02, "8.8.8.8", PHONE, 53, 40003, 120));
        v.sort_by(|a, b| a.ts.total_cmp(&b.ts));
        v
    }

    #[test]
    fn match_mode_finds_game_server() {
        let pk = match_capture(120.0);
        let flows = build_flows(&pk);
        let scores = score_flows(&flows, 0.0, 120.0);
        let top = &scores[0];
        assert_eq!(top.key.ip.to_string(), "43.155.10.20");
        assert_eq!(top.key.port, 17500);
        assert!(top.score > 0.8, "{top:?}");
        assert!((top.pps_in - 30.0).abs() < 1.5, "{}", top.pps_in);
        assert!(top.duration > 119.0);
        assert!(top.loss_bursts >= 1, "the 400 ms hole is a loss burst");
        let j = top.jitter_ms.unwrap();
        assert!(j > 0.5 && j < 5.0, "jitter {j}");
        assert_eq!(top.rtt_ms, None, "streams in both directions cannot be paired");
        // HTTPS and DNS never win
        assert!(scores.iter().filter(|s| s.key.port == 443 || s.key.port == 53).all(|s| s.score == 0.0));
        // the short UDP burst scores lower
        let voice = scores.iter().find(|s| s.key.port == 3478).unwrap();
        assert!(voice.score < top.score);
    }

    #[test]
    fn jitter_and_bursts_math() {
        let even: Vec<f64> = (0..100).map(|i| i as f64 * 0.033).collect();
        assert!(interarrival_jitter_ms(&even).unwrap() < 0.01);
        assert_eq!(loss_bursts(&even), 0);
        let mut holes = even.clone();
        holes.retain(|t| !(1.0..1.3).contains(t) && !(2.0..2.2).contains(t));
        assert_eq!(loss_bursts(&holes), 2);
        assert_eq!(interarrival_jitter_ms(&[0.0, 1.0]), None);
    }

    #[test]
    fn pairing_rules() {
        // ping-like: one request per second, reply after 48 ms
        let out: Vec<f64> = (0..10).map(|i| i as f64).collect();
        let inn: Vec<f64> = out.iter().map(|t| t + 0.048).collect();
        let r = paired_rtt_ms(&out, &inn).unwrap();
        assert!((r - 48.0).abs() < 0.5);
        // half the requests unanswered -> still fine at 60 %? no: 5/10 < 60 %
        let inn_half: Vec<f64> = out.iter().step_by(2).map(|t| t + 0.048).collect();
        assert_eq!(paired_rtt_ms(&out, &inn_half), None);
        // independent 30 Hz streams
        let o: Vec<f64> = (0..300).map(|i| i as f64 / 30.0).collect();
        let n: Vec<f64> = (0..300).map(|i| i as f64 / 30.0 + 0.017).collect();
        assert_eq!(paired_rtt_ms(&o, &n), None);
    }

    #[test]
    fn local_detection_public_pc() {
        let v = vec![pkt(0.0, "39.40.1.2", "43.155.10.20", 1, 2, 60), pkt(0.1, "43.155.10.20", "39.40.1.2", 2, 1, 60), pkt(0.2, "39.40.1.2", "8.8.8.8", 3, 53, 60)];
        let l = local_addresses(&v);
        assert!(l.contains(&"39.40.1.2".parse::<IpAddr>().unwrap()));
        assert_eq!(l.len(), 1);
    }

    #[test]
    fn dedupe_pktmon_copies() {
        let a = pkt(1.0, PHONE, "43.155.10.20", 40000, 17500, 90);
        let mut b = a;
        b.ts += 0.0004;
        b.src = "192.168.1.20".parse().unwrap(); // after NAT on the internet adapter
        b.if_id = 1;
        let mut c = a;
        c.ts += 0.033;
        c.ip_id = a.ip_id.wrapping_add(1);
        let mut v = vec![a, b, c];
        dedupe(&mut v);
        assert_eq!(v.len(), 2);
    }

    /// Synthetic server-list capture: 5 region servers pinged in two rounds 40 s apart, plus
    /// one server only in round one and a long-running stream.
    pub fn server_list_capture() -> Vec<PacketMeta> {
        let servers = [("43.1.1.1", 0.052), ("43.2.2.2", 0.098), ("43.3.3.3", 0.148), ("43.4.4.4", 0.183), ("43.5.5.5", 0.262)];
        let mut v = Vec::new();
        for round_start in [10.0, 50.0] {
            for (i, (ip, rtt)) in servers.iter().enumerate() {
                for k in 0..4 {
                    let t = round_start + i as f64 * 0.05 + k as f64 * 0.5;
                    v.push(pkt(t, PHONE, ip, 41000, 20000, 60));
                    v.push(pkt(t + rtt, ip, PHONE, 20000, 41000, 60));
                }
            }
        }
        // only in round one
        v.push(pkt(10.3, PHONE, "43.9.9.9", 41000, 20000, 60));
        v.push(pkt(10.4, "43.9.9.9", PHONE, 20000, 41000, 60));
        // long stream (not a ping burst)
        for k in 0..2000 {
            let t = k as f64 * 0.033;
            v.push(pkt(t, PHONE, "43.7.7.7", 41001, 17000, 80));
            v.push(pkt(t + 0.01, "43.7.7.7", PHONE, 17000, 41001, 100));
        }
        v.sort_by(|a, b| a.ts.total_cmp(&b.ts));
        v
    }

    #[test]
    fn server_list_two_rounds() {
        let pk = server_list_capture();
        let flows = build_flows(&pk);
        let s = server_list_scan(&flows, 0.0);
        assert_eq!(s.rounds, 2);
        let ips: Vec<String> = s.candidates.iter().map(|c| c.key.ip.to_string()).collect();
        assert_eq!(ips, vec!["43.1.1.1", "43.2.2.2", "43.3.3.3", "43.4.4.4", "43.5.5.5"]);
        let rtts: Vec<f64> = s.candidates.iter().map(|c| c.rtt_ms.unwrap()).collect();
        for (got, want) in rtts.iter().zip([52.0, 98.0, 148.0, 183.0, 262.0]) {
            assert!((got - want).abs() < 0.5, "{got} vs {want}");
        }
        assert!(s.candidates.iter().all(|c| c.rounds == vec![0, 1]));
    }

    #[test]
    fn server_list_single_round_keeps_all() {
        let pk: Vec<PacketMeta> = server_list_capture().into_iter().filter(|p| p.ts < 30.0).collect();
        let s = server_list_scan(&build_flows(&pk), 0.0);
        assert_eq!(s.rounds, 1);
        assert_eq!(s.candidates.len(), 6);
    }
}
