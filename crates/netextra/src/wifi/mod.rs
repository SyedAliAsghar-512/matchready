//! Wi-Fi analyzer for the PC's own radio: current connection, neighbour scan and
//! channel-congestion report.
//!
//! * macOS: CoreWLAN (`CWWiFiClient`). RSSI, noise, channel, width, rate, security and the
//!   neighbour scan work without any permission; SSID / BSSID are only returned after the
//!   user allows Location Services (macOS 14+). Use [`request_location`] for that.
//! * Windows: Native Wifi API (`wlanapi.dll`). On Windows 11 24H2+ the Wi-Fi APIs need the
//!   location permission; without it they fail with `ERROR_ACCESS_DENIED` and
//!   [`WifiScan::error`] is `"location-denied"` (open [`WINDOWS_LOCATION_SETTINGS_URI`]).
//!
//! The scan never fails: problems are reported in [`WifiScan::error`]
//! (`"no-wifi"`, `"wifi-off"`, `"not-connected"`, `"location-denied"`, `"scan-failed"`).
//!
//! # macOS location permission (app bundle requirements)
//! The app's `Info.plist` must contain `NSLocationWhenInUseUsageDescription` and
//! `NSLocationUsageDescription` (for example: "MatchReady uses Location Services only to show
//! your Wi-Fi network names in the Wi-Fi analyzer. Your location is never read or shared.").
//! Without these keys macOS silently refuses the request.

pub mod channels;
pub mod ie;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

use mrtypes::{AppError, Band, WifiInfo, WifiNeighbor, WifiScan};
use std::time::Duration;

pub use channels::{analyze_channels, best_channels, congestion_for, Congestion};

/// Windows Settings page for location privacy (needed for Wi-Fi names and scans on 24H2+).
pub const WINDOWS_LOCATION_SETTINGS_URI: &str = "ms-settings:privacy-location";
/// macOS System Settings page for Location Services.
pub const MACOS_LOCATION_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices";

/// Location permission state as it affects the Wi-Fi analyzer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LocationAuth {
    /// The user has not been asked yet.
    NotDetermined,
    /// The user (or policy) refused.
    Denied,
    /// Allowed.
    Allowed,
    /// This platform does not gate Wi-Fi data behind location.
    NotNeeded,
}

/// What a platform backend returns before post-processing.
#[derive(Debug, Clone, Default)]
pub(crate) struct RawScan {
    pub info: Option<WifiInfo>,
    pub neighbors: Vec<WifiNeighbor>,
    pub error: Option<String>,
}

impl RawScan {
    #[allow(dead_code)]
    pub(crate) fn error(code: &str) -> Self {
        Self { info: None, neighbors: vec![], error: Some(code.to_string()) }
    }
}

/// Read the current connection and scan neighbours (takes 2–5 s). Runs on a blocking thread.
pub async fn get_wifi() -> WifiScan {
    match tokio::task::spawn_blocking(|| get_wifi_blocking(true)).await {
        Ok(scan) => scan,
        Err(_) => WifiScan { info: None, neighbors: vec![], channel: None, error: Some("scan-failed".into()) },
    }
}

/// Blocking version of [`get_wifi`]. With `scan = false` only cached neighbour results are used
/// (fast, good for the live monitor).
pub fn get_wifi_blocking(scan: bool) -> WifiScan {
    #[cfg(target_os = "macos")]
    let raw = macos::scan(scan);
    #[cfg(windows)]
    let raw = windows::scan(scan);
    #[cfg(not(any(target_os = "macos", windows)))]
    let raw = {
        let _ = scan;
        RawScan::error("no-wifi")
    };
    finish_scan(raw)
}

/// Current location permission state (cheap, any thread).
pub fn location_status() -> LocationAuth {
    #[cfg(target_os = "macos")]
    {
        macos::location_status()
    }
    #[cfg(windows)]
    {
        windows::location_status()
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        LocationAuth::NotNeeded
    }
}

/// Ask the user for the location permission needed to see Wi-Fi names.
///
/// * macOS: creates a `CLLocationManager` **on the main thread** (through the main dispatch
///   queue, which the Tauri/AppKit run loop services) and calls
///   `requestWhenInUseAuthorization`; then waits up to `timeout` for the user to answer.
///   Never `block_on` this future from the main thread — await it from a Tauri async command
///   (tokio worker thread). If the main run loop is not running, returns
///   `AppError { code: "no-main-run-loop" }`. The location itself is never read.
/// * Windows: `Windows.Devices.WiFi.WiFiAdapter.RequestAccessAsync()`; on denial the caller
///   should offer to open [`WINDOWS_LOCATION_SETTINGS_URI`].
///
/// Returns `Ok(true)` when allowed.
pub async fn request_location(timeout: Duration) -> Result<bool, AppError> {
    #[cfg(target_os = "macos")]
    {
        macos::request_location(timeout).await
    }
    #[cfg(windows)]
    {
        let _ = timeout;
        tokio::task::spawn_blocking(windows::request_access)
            .await
            .map_err(|e| AppError::new("location-failed", e.to_string()))?
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = timeout;
        Ok(true)
    }
}

/// Post-process a raw scan: SNR, current-network matching, security/width refinement and
/// the channel report.
pub(crate) fn finish_scan(raw: RawScan) -> WifiScan {
    let RawScan { mut info, mut neighbors, error } = raw;
    if let Some(i) = info.as_mut() {
        if let (Some(r), Some(n)) = (i.rssi_dbm, i.noise_dbm) {
            i.snr_db = Some(r - n);
        }
        mark_current(i, &mut neighbors);
        refine_from_current(i, &neighbors);
    }
    neighbors.sort_by(|a, b| b.rssi_dbm.total_cmp(&a.rssi_dbm));
    let channel = analyze_channels(info.as_ref(), &neighbors);
    WifiScan { info, neighbors, channel, error }
}

/// Flag the neighbour entry that is our own access point. Uses the BSSID when known, otherwise
/// the SSID + channel, otherwise channel + closest RSSI (within 6 dB).
pub(crate) fn mark_current(info: &WifiInfo, neighbors: &mut [WifiNeighbor]) {
    if neighbors.iter().any(|n| n.is_current) {
        return;
    }
    if let Some(b) = info.bssid.as_deref() {
        if let Some(n) = neighbors.iter_mut().find(|n| n.bssid.as_deref().is_some_and(|x| x.eq_ignore_ascii_case(b))) {
            n.is_current = true;
            return;
        }
    }
    let Some(ch) = info.channel else { return };
    let band_ok = |n: &WifiNeighbor| info.band.map(|b| b == n.band).unwrap_or(true) && n.channel == ch;
    if let Some(ssid) = info.ssid.as_deref() {
        let mut best: Option<(usize, f64)> = None;
        for (idx, n) in neighbors.iter().enumerate() {
            if band_ok(n) && n.ssid.as_deref() == Some(ssid) {
                let d = info.rssi_dbm.map(|r| (r - n.rssi_dbm).abs()).unwrap_or(0.0);
                if best.is_none_or(|(_, bd)| d < bd) {
                    best = Some((idx, d));
                }
            }
        }
        if let Some((idx, _)) = best {
            neighbors[idx].is_current = true;
            return;
        }
    }
    let Some(r) = info.rssi_dbm else { return };
    let mut best: Option<(usize, f64)> = None;
    for (idx, n) in neighbors.iter().enumerate() {
        if band_ok(n) {
            let d = (r - n.rssi_dbm).abs();
            if d <= 6.0 && best.is_none_or(|(_, bd)| d < bd) {
                best = Some((idx, d));
            }
        }
    }
    if let Some((idx, _)) = best {
        neighbors[idx].is_current = true;
    }
}

/// Use the matched scan entry to fill a missing width and to detect TKIP (CoreWLAN only says
/// "WPA2 Personal"; the beacon's cipher list tells us whether it is AES or TKIP).
pub(crate) fn refine_from_current(info: &mut WifiInfo, neighbors: &[WifiNeighbor]) {
    let Some(cur) = neighbors.iter().find(|n| n.is_current) else { return };
    if info.width_mhz.is_none() && cur.width_mhz > 0 {
        info.width_mhz = Some(cur.width_mhz);
    }
    if info.band.is_none() {
        info.band = Some(cur.band);
    }
    if let Some(scan_sec) = cur.security.as_deref() {
        let weak_in_scan = scan_sec.to_ascii_lowercase().contains("tkip");
        match info.security.as_deref() {
            None => info.security = Some(scan_sec.to_string()),
            Some(s) if weak_in_scan && !s.to_ascii_lowercase().contains("tkip") && !s.contains("WPA3") => {
                info.security = Some(scan_sec.to_string())
            }
            Some(s) if (s == "WPA2" || s == "WPA") && scan_sec.starts_with(s) => info.security = Some(scan_sec.to_string()),
            _ => {}
        }
    }
}

/// Pure mapping of DOT11_AUTH_ALGORITHM / DOT11_CIPHER_ALGORITHM values to a label.
#[allow(dead_code)]
pub(crate) fn security_from_win_algos(auth: i32, cipher: i32) -> String {
    let cipher_name = match cipher {
        0x00 => "",
        0x01 | 0x05 | 0x101 => "WEP",
        0x02 => "TKIP",
        _ => "AES",
    };
    match auth {
        1 if cipher_name == "WEP" => "WEP".into(),
        1 => "Open".into(),
        2 => "WEP".into(),
        3 => format!("WPA-Enterprise{}", if cipher_name == "TKIP" { "-TKIP" } else { "" }),
        4 => format!("WPA-{}", if cipher_name.is_empty() { "TKIP" } else { cipher_name }),
        6 => format!("WPA2-Enterprise{}", if cipher_name == "TKIP" { "-TKIP" } else { "" }),
        7 => format!("WPA2-{}", if cipher_name.is_empty() { "AES" } else { cipher_name }),
        8 | 11 => "WPA3-Enterprise".into(),
        9 => "WPA3".into(),
        10 => "OWE".into(),
        _ => if cipher_name.is_empty() { "Open".into() } else { cipher_name.into() },
    }
}

/// Band from a channel number when the platform does not report it (2.4 for 1–14, else 5).
#[allow(dead_code)]
pub(crate) fn band_guess(channel: u32) -> Band {
    if channel <= 14 {
        Band::B2_4
    } else {
        Band::B5
    }
}

/// "802.11ax" style label from a generation number (4 = n, 5 = ac, 6 = ax, 7 = be).
#[allow(dead_code)]
pub(crate) fn phy_label(code: &str) -> String {
    format!("802.11{code}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nb(ch: u32, rssi: f64, bssid: Option<&str>, ssid: Option<&str>, sec: Option<&str>) -> WifiNeighbor {
        WifiNeighbor {
            ssid: ssid.map(String::from), bssid: bssid.map(String::from), rssi_dbm: rssi, channel: ch,
            band: band_guess(ch), width_mhz: 80, security: sec.map(String::from), is_current: false,
        }
    }

    fn info() -> WifiInfo {
        WifiInfo {
            location_allowed: false, ssid: None, bssid: None, rssi_dbm: Some(-58.0), noise_dbm: Some(-94.0), snr_db: None,
            channel: Some(36), band: Some(Band::B5), width_mhz: None, tx_rate_mbps: Some(866.0), security: Some("WPA2".into()), phy_mode: Some("802.11ac".into()),
        }
    }

    #[test]
    fn match_by_bssid_first() {
        let mut i = info();
        i.bssid = Some("aa:bb:cc:00:11:22".into());
        let mut n = vec![nb(36, -58.0, Some("AA:BB:CC:00:11:99"), None, None), nb(36, -70.0, Some("AA:BB:CC:00:11:22"), None, None)];
        mark_current(&i, &mut n);
        assert!(!n[0].is_current && n[1].is_current);
    }

    #[test]
    fn match_by_channel_and_rssi_when_hidden() {
        let i = info();
        let mut n = vec![nb(36, -75.0, None, None, None), nb(36, -60.0, None, None, None), nb(44, -58.0, None, None, None)];
        mark_current(&i, &mut n);
        assert!(n[1].is_current);
        assert_eq!(n.iter().filter(|x| x.is_current).count(), 1);
        // too far in RSSI -> no match
        let mut n = vec![nb(36, -80.0, None, None, None)];
        mark_current(&i, &mut n);
        assert!(!n[0].is_current);
    }

    #[test]
    fn match_by_ssid() {
        let mut i = info();
        i.ssid = Some("Home".into());
        let mut n = vec![nb(36, -59.0, None, Some("Other"), None), nb(36, -66.0, None, Some("Home"), None)];
        mark_current(&i, &mut n);
        assert!(n[1].is_current);
    }

    #[test]
    fn refine_security_and_width() {
        let mut i = info();
        let mut n = vec![nb(36, -59.0, None, None, Some("WPA2-TKIP"))];
        mark_current(&i, &mut n);
        refine_from_current(&mut i, &n);
        assert_eq!(i.security.as_deref(), Some("WPA2-TKIP"));
        assert_eq!(i.width_mhz, Some(80));

        let mut i = info();
        let n = vec![WifiNeighbor { is_current: true, ..nb(36, -59.0, None, None, Some("WPA2-AES")) }];
        refine_from_current(&mut i, &n);
        assert_eq!(i.security.as_deref(), Some("WPA2-AES"));
    }

    #[test]
    fn finish_scan_computes_snr_and_report() {
        let raw = RawScan { info: Some(info()), neighbors: vec![nb(36, -59.0, None, None, None), nb(40, -70.0, None, None, None)], error: None };
        let s = finish_scan(raw);
        let i = s.info.unwrap();
        assert_eq!(i.snr_db, Some(36.0));
        assert!(s.channel.is_some());
        assert_eq!(s.neighbors[0].rssi_dbm, -59.0);
        assert!(s.neighbors[0].is_current);
        let ch = s.channel.unwrap();
        assert_eq!(ch.overlapping, 1);
    }

    #[test]
    fn windows_algos() {
        assert_eq!(security_from_win_algos(7, 4), "WPA2-AES");
        assert_eq!(security_from_win_algos(7, 2), "WPA2-TKIP");
        assert_eq!(security_from_win_algos(9, 4), "WPA3");
        assert_eq!(security_from_win_algos(1, 0), "Open");
        assert_eq!(security_from_win_algos(1, 0x101), "WEP");
        assert_eq!(security_from_win_algos(4, 2), "WPA-TKIP");
        assert_eq!(security_from_win_algos(6, 4), "WPA2-Enterprise");
    }

    #[test]
    fn error_scan_has_no_report() {
        let s = finish_scan(RawScan::error("no-wifi"));
        assert_eq!(s.error.as_deref(), Some("no-wifi"));
        assert!(s.channel.is_none() && s.info.is_none());
    }
}
