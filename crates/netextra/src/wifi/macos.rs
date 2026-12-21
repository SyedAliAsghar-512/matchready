//! macOS backend: CoreWLAN for radio data, CoreLocation for the permission that unlocks
//! SSID / BSSID.

use super::ie::parse_ies;
use super::{LocationAuth, RawScan};
use mrtypes::{AppError, Band, WifiInfo, WifiNeighbor};
use objc2::rc::{autoreleasepool, Retained};
use objc2_core_location::{CLAuthorizationStatus, CLLocationManager};
use objc2_core_wlan::{CWChannel, CWChannelBand, CWChannelWidth, CWInterface, CWNetwork, CWPHYMode, CWSecurity, CWWiFiClient};
use std::cell::RefCell;
use std::time::{Duration, Instant};

fn band_of(ch: &CWChannel) -> Option<Band> {
    // SAFETY: plain property getters on a valid CWChannel.
    let b = unsafe { ch.channelBand() };
    if b == CWChannelBand::Band2GHz {
        Some(Band::B2_4)
    } else if b == CWChannelBand::Band5GHz {
        Some(Band::B5)
    } else if b.0 == 3 {
        Some(Band::B6)
    } else {
        None
    }
}

fn width_of(ch: &CWChannel) -> Option<u32> {
    // SAFETY: plain property getter.
    let w = unsafe { ch.channelWidth() };
    match w {
        x if x == CWChannelWidth::Width20MHz => Some(20),
        x if x == CWChannelWidth::Width40MHz => Some(40),
        x if x == CWChannelWidth::Width80MHz => Some(80),
        x if x == CWChannelWidth::Width160MHz => Some(160),
        _ => None,
    }
}

fn security_label(s: CWSecurity) -> Option<String> {
    let l = match s {
        x if x == CWSecurity::None => "Open",
        x if x == CWSecurity::WEP || x == CWSecurity::DynamicWEP => "WEP",
        x if x == CWSecurity::WPAPersonal => "WPA",
        x if x == CWSecurity::WPAPersonalMixed => "WPA/WPA2",
        x if x == CWSecurity::WPA2Personal => "WPA2",
        x if x == CWSecurity::Personal => "WPA2/WPA3",
        x if x == CWSecurity::WPA3Personal => "WPA3",
        x if x == CWSecurity::WPA3Transition => "WPA2/WPA3",
        x if x == CWSecurity::WPAEnterprise || x == CWSecurity::WPAEnterpriseMixed => "WPA-Enterprise",
        x if x == CWSecurity::WPA2Enterprise || x == CWSecurity::Enterprise => "WPA2-Enterprise",
        x if x == CWSecurity::WPA3Enterprise => "WPA3-Enterprise",
        x if x == CWSecurity::OWE || x == CWSecurity::OWETransition => "OWE",
        _ => return None,
    };
    Some(l.to_string())
}

fn phy_label(p: CWPHYMode) -> Option<String> {
    let l = match p.0 {
        1 => "802.11a",
        2 => "802.11b",
        3 => "802.11g",
        4 => "802.11n",
        5 => "802.11ac",
        6 => "802.11ax",
        7 => "802.11be",
        _ => return None,
    };
    Some(l.to_string())
}

fn neighbor_from(net: &CWNetwork) -> Option<WifiNeighbor> {
    // SAFETY: property getters on a CWNetwork returned by CoreWLAN.
    unsafe {
        let ch = net.wlanChannel()?;
        let band = band_of(&ch)?;
        let channel = u32::try_from(ch.channelNumber()).ok()?;
        let ies = net.informationElementData().map(|d| parse_ies(&d.to_vec()));
        let width = width_of(&ch)
            .or_else(|| ies.as_ref().and_then(|i| i.width_mhz(band)))
            .unwrap_or(20);
        let security = match &ies {
            Some(i) if i.has_rsn || i.has_wpa => Some(i.security_label(None)),
            _ => {
                // No beacon IEs (common without location permission): ask CoreWLAN which
                // security modes the network supports, strongest first.
                const ORDER: [(CWSecurity, &str); 10] = [
                    (CWSecurity::WPA3Personal, "WPA3"),
                    (CWSecurity::WPA3Transition, "WPA2/WPA3"),
                    (CWSecurity::WPA3Enterprise, "WPA3-Enterprise"),
                    (CWSecurity::WPA2Enterprise, "WPA2-Enterprise"),
                    (CWSecurity::WPA2Personal, "WPA2"),
                    (CWSecurity::OWE, "OWE"),
                    (CWSecurity::WPAPersonal, "WPA"),
                    (CWSecurity::WPAEnterprise, "WPA-Enterprise"),
                    (CWSecurity::WEP, "WEP"),
                    (CWSecurity::None, "Open"),
                ];
                ORDER.iter().find(|(s, _)| net.supportsSecurity(*s)).map(|(_, l)| l.to_string())
            }
        };
        Some(WifiNeighbor {
            ssid: net.ssid().map(|s| s.to_string()),
            bssid: net.bssid().map(|s| s.to_string().to_uppercase()),
            rssi_dbm: net.rssiValue() as f64,
            channel,
            band,
            width_mhz: width,
            security,
            is_current: false,
        })
    }
}

fn info_from(iface: &CWInterface) -> WifiInfo {
    // SAFETY: property getters on the system Wi-Fi interface.
    unsafe {
        let ch = iface.wlanChannel();
        let rssi = iface.rssiValue();
        let noise = iface.noiseMeasurement();
        let tx = iface.transmitRate();
        let ssid = iface.ssid().map(|s| s.to_string());
        let bssid = iface.bssid().map(|s| s.to_string().to_uppercase());
        let allowed = ssid.is_some() || location_status() == LocationAuth::Allowed;
        WifiInfo {
            location_allowed: allowed,
            ssid,
            bssid,
            rssi_dbm: (rssi != 0).then_some(rssi as f64),
            noise_dbm: (noise != 0).then_some(noise as f64),
            snr_db: None,
            channel: ch.as_ref().and_then(|c| u32::try_from(c.channelNumber()).ok()).filter(|c| *c > 0),
            band: ch.as_ref().and_then(|c| band_of(c)),
            width_mhz: ch.as_ref().and_then(|c| width_of(c)),
            tx_rate_mbps: (tx > 0.0).then_some(tx),
            security: if ch.is_some() { security_label(iface.security()) } else { None },
            phy_mode: phy_label(iface.activePHYMode()),
        }
    }
}

pub(super) fn scan(do_scan: bool) -> RawScan {
    autoreleasepool(|_| {
        // SAFETY: CoreWLAN entry points; all objects are retained and used on this thread.
        unsafe {
            let client = CWWiFiClient::sharedWiFiClient();
            let Some(iface) = client.interface() else {
                return RawScan::error("no-wifi");
            };
            if !iface.powerOn() {
                return RawScan { info: None, neighbors: vec![], error: Some("wifi-off".into()) };
            }
            let info = info_from(&iface);
            let set: Option<Retained<objc2_foundation::NSSet<CWNetwork>>> = if do_scan {
                match iface.scanForNetworksWithName_error(None) {
                    Ok(s) => Some(s),
                    Err(e) => {
                        log::warn!("CoreWLAN scan failed: {}", e.localizedDescription());
                        iface.cachedScanResults()
                    }
                }
            } else {
                iface.cachedScanResults()
            };
            let neighbors: Vec<WifiNeighbor> = set
                .map(|s| s.iter().filter_map(|n| neighbor_from(&n)).collect())
                .unwrap_or_default();
            let error = if info.channel.is_none() { Some("not-connected".to_string()) } else { None };
            RawScan { info: Some(info), neighbors, error }
        }
    })
}

pub(super) fn location_status() -> LocationAuth {
    autoreleasepool(|_| {
        // SAFETY: creating a CLLocationManager and reading its status is allowed on any thread;
        // we never start location updates.
        let status = unsafe { CLLocationManager::new().authorizationStatus() };
        match status {
            s if s == CLAuthorizationStatus::NotDetermined => LocationAuth::NotDetermined,
            s if s == CLAuthorizationStatus::AuthorizedAlways || s == CLAuthorizationStatus::AuthorizedWhenInUse => LocationAuth::Allowed,
            _ => LocationAuth::Denied,
        }
    })
}

thread_local! {
    /// Keeps the main-thread location manager alive while the permission prompt is shown.
    static MAIN_MANAGER: RefCell<Option<Retained<CLLocationManager>>> = const { RefCell::new(None) };
}

pub(super) async fn request_location(timeout: Duration) -> Result<bool, AppError> {
    match location_status() {
        LocationAuth::Allowed | LocationAuth::NotNeeded => return Ok(true),
        LocationAuth::Denied => return Ok(false),
        LocationAuth::NotDetermined => {}
    }
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    dispatch2::DispatchQueue::main().exec_async(move || {
        // Runs on the main thread (main dispatch queue is drained by the AppKit run loop).
        MAIN_MANAGER.with(|slot| {
            // SAFETY: CLLocationManager created and used on the main thread, kept alive in a
            // main-thread thread_local until the answer arrives.
            let mgr = unsafe { CLLocationManager::new() };
            unsafe { mgr.requestWhenInUseAuthorization() };
            *slot.borrow_mut() = Some(mgr);
        });
        let _ = tx.send(());
    });
    if tokio::time::timeout(Duration::from_secs(5), rx).await.is_err() {
        return Err(AppError::new(
            "no-main-run-loop",
            "The main thread is not running an event loop, so the location prompt cannot be shown.",
        ));
    }
    let deadline = Instant::now() + timeout;
    let result = loop {
        tokio::time::sleep(Duration::from_millis(300)).await;
        match location_status() {
            LocationAuth::Allowed | LocationAuth::NotNeeded => break Ok(true),
            LocationAuth::Denied => break Ok(false),
            LocationAuth::NotDetermined if Instant::now() >= deadline => {
                break Err(AppError::new("location-timeout", "No answer to the location prompt."))
            }
            LocationAuth::NotDetermined => {}
        }
    };
    dispatch2::DispatchQueue::main().exec_async(|| {
        MAIN_MANAGER.with(|slot| {
            slot.borrow_mut().take();
        })
    });
    result
}
