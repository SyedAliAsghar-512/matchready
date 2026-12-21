//! Small shared helpers: timestamps, random tokens, temp files, child processes,
//! quoting for shells, and geo distance. Nothing in here panics.
//!
//! Some helpers are used on only one platform (AppleScript quoting on macOS, PowerShell
//! quoting on Windows), hence the `dead_code` allowance.

#![allow(dead_code)]

use mrtypes::AppError;
use std::net::{IpAddr, Ipv4Addr, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Current time as an RFC 3339 UTC string with milliseconds, e.g. `2026-12-21T10:04:05.123Z`.
pub fn now_iso() -> String {
    iso_utc(SystemTime::now())
}

/// Format a [`SystemTime`] as an RFC 3339 UTC string with milliseconds.
pub fn iso_utc(t: SystemTime) -> String {
    let d = t.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = d.as_secs() as i64;
    let millis = d.subsec_millis();
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, dd) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{dd:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// Days since 1970-01-01 -> (year, month, day). Howard Hinnant's algorithm.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Cryptographically random lowercase hex string of `bytes * 2` characters.
pub fn random_hex(bytes: usize) -> Result<String, AppError> {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf)
        .map_err(|e| AppError::new("random-failed", format!("Could not get random bytes: {e}")))?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

/// Constant-time string comparison (for URL tokens).
pub fn ct_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// A file path in the system temp directory that is deleted when dropped.
#[derive(Debug)]
pub struct TempFile(PathBuf);

impl TempFile {
    /// New unique path `matchready-<prefix>-<random>.<ext>` (the file is not created).
    pub fn new(prefix: &str, ext: &str) -> Result<Self, AppError> {
        let name = format!("matchready-{prefix}-{}.{ext}", random_hex(8)?);
        Ok(Self(std::env::temp_dir().join(name)))
    }
    /// Wrap an existing path so it is deleted on drop.
    pub fn adopt(path: PathBuf) -> Self {
        Self(path)
    }
    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Output of a finished child process.
#[derive(Debug, Clone)]
pub struct CmdOutput {
    pub status_ok: bool,
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Run a program with arguments (no shell), with a hard timeout. The child is killed if the
/// timeout passes or the future is dropped. On Windows no console window is shown.
pub async fn run_cmd(program: &str, args: &[&str], timeout: Duration) -> Result<CmdOutput, AppError> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let child = cmd
        .spawn()
        .map_err(|e| AppError::new("spawn-failed", format!("Could not start {program}: {e}")))?;
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(out)) => Ok(CmdOutput {
            status_ok: out.status.success(),
            code: out.status.code(),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        }),
        Ok(Err(e)) => Err(AppError::new("spawn-failed", format!("{program} failed: {e}"))),
        Err(_) => Err(AppError::new("timeout", format!("{program} did not finish in {} s", timeout.as_secs()))),
    }
}

/// Quote a string for a POSIX shell using single quotes.
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Quote a string as an AppleScript string literal.
pub fn applescript_quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

/// Quote a string as a PowerShell single-quoted literal.
pub fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// Local IPv4 address of the interface that holds the default route. Uses a connected UDP
/// socket, which sends no packets. Falls back to a private-range route when offline.
pub fn default_route_ipv4() -> Option<Ipv4Addr> {
    for probe in ["1.1.1.1:53", "192.168.255.255:9", "10.255.255.255:9"] {
        let Ok(sock) = UdpSocket::bind("0.0.0.0:0") else { continue };
        if sock.connect(probe).is_err() {
            continue;
        }
        if let Ok(addr) = sock.local_addr() {
            if let IpAddr::V4(v4) = addr.ip() {
                if !v4.is_unspecified() && !v4.is_loopback() {
                    return Some(v4);
                }
            }
        }
    }
    None
}

/// True for RFC 1918, loopback, link-local, CGNAT (100.64/10), multicast, broadcast and
/// unspecified addresses, plus IPv6 unique-local / link-local / loopback / multicast.
pub fn is_non_public(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_broadcast()
                || v4.is_unspecified()
                || (o[0] == 100 && (o[1] & 0xC0) == 64)
                || o[0] == 0
                || o[0] >= 240
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (s[0] & 0xfe00) == 0xfc00
                || (s[0] & 0xffc0) == 0xfe80
        }
    }
}

/// Great-circle distance in km between two (lat, lon) points.
pub fn haversine_km(a: (f64, f64), b: (f64, f64)) -> f64 {
    let r = 6371.0_f64;
    let (lat1, lon1) = (a.0.to_radians(), a.1.to_radians());
    let (lat2, lon2) = (b.0.to_radians(), b.1.to_radians());
    let dlat = lat2 - lat1;
    let dlon = lon2 - lon1;
    let h = (dlat / 2.0).sin().powi(2) + lat1.cos() * lat2.cos() * (dlon / 2.0).sin().powi(2);
    2.0 * r * h.sqrt().min(1.0).asin()
}

/// Median of a slice (NaN-free input expected). Returns `None` for an empty slice.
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

/// Round to `d` decimals.
pub fn round_to(x: f64, d: i32) -> f64 {
    let p = 10f64.powi(d);
    (x * p).round() / p
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_format_known_dates() {
        assert_eq!(iso_utc(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        let t = UNIX_EPOCH + Duration::from_millis(1_766_311_445_123);
        assert_eq!(iso_utc(t), "2025-12-21T10:04:05.123Z");
        // leap day
        let t = UNIX_EPOCH + Duration::from_secs(951_782_400);
        assert_eq!(iso_utc(t), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn quoting() {
        assert_eq!(sh_quote("a b"), "'a b'");
        assert_eq!(sh_quote("it's"), "'it'\\''s'");
        assert_eq!(applescript_quote(r#"say "hi" \ now"#), r#""say \"hi\" \\ now""#);
        assert_eq!(ps_quote("O'Neil"), "'O''Neil'");
    }

    #[test]
    fn random_and_ct_eq() {
        let a = random_hex(16).unwrap();
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert!(ct_eq(&a, &a.clone()));
        assert!(!ct_eq(&a, "x"));
        assert!(!ct_eq("abc", "abd"));
    }

    #[test]
    fn private_ranges() {
        for ip in ["10.1.2.3", "192.168.1.1", "172.16.0.1", "100.64.1.1", "127.0.0.1", "224.0.0.251", "169.254.3.3", "fe80::1", "fd00::1"] {
            assert!(is_non_public(&ip.parse().unwrap()), "{ip}");
        }
        for ip in ["8.8.8.8", "203.0.113.5", "100.128.0.1", "2a00:1450::1"] {
            assert!(!is_non_public(&ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn distance_karachi_dubai() {
        let d = haversine_km((24.86, 67.01), (25.2, 55.27));
        assert!((d - 1185.0).abs() < 25.0, "{d}");
    }

    #[test]
    fn median_works() {
        assert_eq!(median(&[]), None);
        assert_eq!(median(&[3.0, 1.0, 2.0]), Some(2.0));
        assert_eq!(median(&[4.0, 1.0, 2.0, 3.0]), Some(2.5));
    }

    #[tokio::test]
    async fn run_cmd_timeout_and_ok() {
        #[cfg(unix)]
        {
            let out = run_cmd("/bin/echo", &["hi"], Duration::from_secs(5)).await.unwrap();
            assert!(out.status_ok);
            assert_eq!(out.stdout.trim(), "hi");
            let err = run_cmd("/bin/sleep", &["5"], Duration::from_millis(200)).await.unwrap_err();
            assert_eq!(err.code, "timeout");
        }
        let err = run_cmd("/definitely/not/here", &[], Duration::from_secs(1)).await.unwrap_err();
        assert_eq!(err.code, "spawn-failed");
    }
}
