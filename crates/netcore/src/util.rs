//! Small shared helpers: time stamps, IP classification, geography and numeric helpers.

use mrtypes::AppError;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

/// Current UTC time as ISO-8601 with millisecond precision, e.g. `2026-12-21T10:00:00.123Z`.
pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Round to two decimals (the precision we report RTTs with).
pub fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

/// Round to one decimal.
pub fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

/// Median of a slice (sorts a copy). `None` for an empty slice.
pub fn median(values: &[f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut v: Vec<f64> = values.iter().copied().filter(|x| x.is_finite()).collect();
    if v.is_empty() {
        return None;
    }
    v.sort_by(|a, b| a.total_cmp(b));
    let n = v.len();
    Some(if n % 2 == 1 { v[n / 2] } else { (v[n / 2 - 1] + v[n / 2]) / 2.0 })
}

/// Nearest-rank percentile (p in 0..=100) of an already sorted slice.
pub fn percentile_sorted(sorted: &[f64], p: f64) -> Option<f64> {
    if sorted.is_empty() {
        return None;
    }
    let p = p.clamp(0.0, 100.0);
    let rank = ((p / 100.0) * sorted.len() as f64).ceil() as usize;
    let idx = rank.saturating_sub(1).min(sorted.len() - 1);
    Some(sorted[idx])
}

// ------------------------------------------------------------------ IP classification

/// RFC 1918 private ranges.
pub fn is_rfc1918(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 10 || (o[0] == 172 && (16..=31).contains(&o[1])) || (o[0] == 192 && o[1] == 168)
}

/// RFC 6598 shared address space used by carrier-grade NAT (100.64.0.0/10).
pub fn is_cgnat_range(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 100 && (64..=127).contains(&o[1])
}

/// Private, CGNAT, loopback, link-local or otherwise not globally routable IPv4.
pub fn is_non_public_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    is_rfc1918(ip)
        || is_cgnat_range(ip)
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || o[0] == 0
        || o[0] >= 240
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
}

/// Not globally routable (v4 or v6).
pub fn is_non_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_non_public_v4(v4),
        IpAddr::V6(v6) => !is_global_v6(v6),
    }
}

/// Global unicast IPv6 (2000::/3), excluding documentation space.
pub fn is_global_v6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    (s[0] & 0xe000) == 0x2000 && !(s[0] == 0x2001 && s[1] == 0x0db8)
}

// ------------------------------------------------------------------ geography

/// Great-circle distance in km (haversine, mean Earth radius 6371 km).
pub fn haversine_km(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let (p1, p2) = (lat1.to_radians(), lat2.to_radians());
    let dp = (lat2 - lat1).to_radians();
    let dl = (lon2 - lon1).to_radians();
    let a = (dp / 2.0).sin().powi(2) + p1.cos() * p2.cos() * (dl / 2.0).sin().powi(2);
    2.0 * 6371.0 * a.sqrt().atan2((1.0 - a).sqrt())
}

/// Physics minimum round-trip time in ms for a great-circle distance: distance_km / 100.
/// (Light in fibre covers ~200 km per ms one way, so ~100 km of distance per ms of RTT.)
pub fn physics_min_rtt_ms(distance_km: f64) -> f64 {
    distance_km / 100.0
}

// ------------------------------------------------------------------ resolution

/// Resolve a host name (or literal IP) to one address, preferring IPv4.
pub async fn resolve_host(host: &str, timeout: Duration) -> Result<IpAddr, AppError> {
    let host = host.trim().trim_start_matches('[').trim_end_matches(']');
    if host.is_empty() {
        return Err(AppError::new("bad-target", "No target given"));
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(ip);
    }
    let lookup = tokio::net::lookup_host((host.to_string(), 0u16));
    let addrs: Vec<SocketAddr> = match tokio::time::timeout(timeout, lookup).await {
        Ok(Ok(it)) => it.collect(),
        Ok(Err(e)) => return Err(AppError::new("dns-failed", format!("Could not look up {host}: {e}"))),
        Err(_) => return Err(AppError::new("dns-timeout", format!("Looking up {host} took too long"))),
    };
    addrs
        .iter()
        .find(|a| a.is_ipv4())
        .or_else(|| addrs.first())
        .map(|a| a.ip())
        .ok_or_else(|| AppError::new("dns-failed", format!("{host} has no addresses")))
}

/// Resolve to an IPv4 address only.
pub async fn resolve_ipv4(host: &str, timeout: Duration) -> Result<Ipv4Addr, AppError> {
    match resolve_host(host, timeout).await? {
        IpAddr::V4(v4) => Ok(v4),
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .ok_or_else(|| AppError::new("ipv6-only", format!("{host} has no IPv4 address"))),
    }
}

/// Split "host:port" (or "[v6]:port"); returns the default port when none is given.
pub fn split_host_port(s: &str, default_port: u16) -> (String, u16) {
    let s = s.trim();
    if let Some(rest) = s.strip_prefix('[') {
        if let Some((h, p)) = rest.split_once(']') {
            let port = p.trim_start_matches(':').parse().unwrap_or(default_port);
            return (h.to_string(), port);
        }
    }
    if s.parse::<Ipv6Addr>().is_ok() {
        return (s.to_string(), default_port);
    }
    match s.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => match p.parse::<u16>() {
            Ok(port) => (h.to_string(), port),
            Err(_) => (s.to_string(), default_port),
        },
        _ => (s.to_string(), default_port),
    }
}

/// Run a command with a timeout and return stdout as text (lossy) if it exited successfully.
pub async fn run_command(program: &str, args: &[&str], timeout: Duration) -> Option<String> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args).kill_on_drop(true).stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW: never flash a console window from the GUI app.
        cmd.creation_flags(0x0800_0000);
    }
    let out = tokio::time::timeout(timeout, cmd.output()).await.ok()?.ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Like [`run_command`] but returns stdout + stderr and the exit code even on failure.
pub async fn run_command_any(program: &str, args: &[&str], timeout: Duration) -> Option<(i32, String)> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args).kill_on_drop(true).stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }
    let out = tokio::time::timeout(timeout, cmd.output()).await.ok()?.ok()?;
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    Some((out.status.code().unwrap_or(-1), text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn median_and_percentile() {
        assert_eq!(median(&[]), None);
        assert_eq!(median(&[3.0]), Some(3.0));
        assert_eq!(median(&[3.0, 1.0, 2.0]), Some(2.0));
        assert_eq!(median(&[4.0, 1.0, 2.0, 3.0]), Some(2.5));
        let s = [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0];
        assert_eq!(percentile_sorted(&s, 95.0), Some(10.0));
        assert_eq!(percentile_sorted(&s, 50.0), Some(5.0));
        assert_eq!(percentile_sorted(&s, 0.0), Some(1.0));
    }

    #[test]
    fn ip_classes() {
        assert!(is_rfc1918("192.168.1.1".parse().unwrap()));
        assert!(is_rfc1918("172.20.0.1".parse().unwrap()));
        assert!(!is_rfc1918("172.32.0.1".parse().unwrap()));
        assert!(is_cgnat_range("100.64.0.1".parse().unwrap()));
        assert!(is_cgnat_range("100.127.255.254".parse().unwrap()));
        assert!(!is_cgnat_range("100.128.0.1".parse().unwrap()));
        assert!(is_non_public_v4("169.254.1.1".parse().unwrap()));
        assert!(!is_non_public_v4("1.1.1.1".parse().unwrap()));
        assert!(is_global_v6("2606:4700:4700::1111".parse().unwrap()));
        assert!(!is_global_v6("fe80::1".parse().unwrap()));
        assert!(!is_global_v6("fd00::1".parse().unwrap()));
    }

    #[test]
    fn geography() {
        // Karachi -> Riyadh is roughly 2,100 km.
        let d = haversine_km(24.86, 67.01, 24.71, 46.68);
        assert!((2000.0..2200.0).contains(&d), "{d}");
        assert!((physics_min_rtt_ms(d) - d / 100.0).abs() < 1e-9);
        assert!(haversine_km(10.0, 10.0, 10.0, 10.0) < 1e-6);
    }

    #[test]
    fn host_port_split() {
        assert_eq!(split_host_port("1.1.1.1", 443), ("1.1.1.1".into(), 443));
        assert_eq!(split_host_port("example.com:8080", 443), ("example.com".into(), 8080));
        assert_eq!(split_host_port("[2606:4700::1]:53", 443), ("2606:4700::1".into(), 53));
        assert_eq!(split_host_port("2606:4700::1", 443), ("2606:4700::1".into(), 443));
        assert_eq!(split_host_port("host:notaport", 443), ("host:notaport".into(), 443));
    }

    #[test]
    fn rounding() {
        assert_eq!(round2(1.23456), 1.23);
        assert_eq!(round1(1.25), 1.3);
    }
}
