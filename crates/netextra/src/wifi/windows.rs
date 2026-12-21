//! Windows backend: Native Wifi API (wlanapi.dll) + WinRT WiFiAdapter for location consent.

use super::channels::channel_from_frequency_mhz;
use super::ie::parse_ies;
use super::{LocationAuth, RawScan};
use mrtypes::{AppError, WifiInfo, WifiNeighbor};
use std::ffi::c_void;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, HANDLE};
use windows::Win32::NetworkManagement::WiFi::*;

const ERROR_SUCCESS: u32 = 0;

struct Client(HANDLE);
impl Drop for Client {
    fn drop(&mut self) {
        // SAFETY: handle came from WlanOpenHandle and is closed exactly once.
        unsafe {
            WlanCloseHandle(self.0, None);
        }
    }
}

/// Memory allocated by wlanapi, freed with WlanFreeMemory.
struct WlanMem<T>(*mut T);
impl<T> Drop for WlanMem<T> {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: pointer was returned by a Wlan* function that documents WlanFreeMemory.
            unsafe { WlanFreeMemory(self.0 as *const c_void) }
        }
    }
}

fn mac_string(b: &[u8; 6]) -> String {
    b.iter().map(|x| format!("{x:02X}")).collect::<Vec<_>>().join(":")
}

fn ssid_string(s: &DOT11_SSID) -> Option<String> {
    let len = (s.uSSIDLength as usize).min(32);
    if len == 0 {
        return None;
    }
    Some(String::from_utf8_lossy(&s.ucSSID[..len]).into_owned())
}

fn phy_label(p: DOT11_PHY_TYPE) -> Option<String> {
    let l = match p.0 {
        4 => "802.11a",
        5 => "802.11b",
        6 => "802.11g",
        7 => "802.11n",
        8 => "802.11ac",
        9 => "802.11ad",
        10 => "802.11ax",
        11 => "802.11be",
        _ => return None,
    };
    Some(l.into())
}

fn query<T: Copy>(h: HANDLE, guid: &windows_core::GUID, op: WLAN_INTF_OPCODE) -> Result<T, u32> {
    let mut size = 0u32;
    let mut data: *mut c_void = std::ptr::null_mut();
    // SAFETY: out-pointers are valid; returned buffer is freed by WlanMem.
    let rc = unsafe { WlanQueryInterface(h, guid, op, None, &mut size, &mut data, None) };
    let mem = WlanMem(data);
    if rc != ERROR_SUCCESS {
        return Err(rc);
    }
    if mem.0.is_null() || (size as usize) < std::mem::size_of::<T>() {
        return Err(13); // ERROR_INVALID_DATA
    }
    // SAFETY: buffer holds at least size_of::<T>() bytes of the documented structure.
    Ok(unsafe { std::ptr::read_unaligned(mem.0 as *const T) })
}

struct ScanWait {
    done: Mutex<bool>,
    cv: Condvar,
}

unsafe extern "system" fn on_notify(data: *mut L2_NOTIFICATION_DATA, ctx: *mut c_void) {
    if data.is_null() || ctx.is_null() {
        return;
    }
    // SAFETY: ctx points at a ScanWait kept alive until notifications are unregistered.
    let (d, w) = unsafe { (&*data, &*(ctx as *const ScanWait)) };
    if d.NotificationSource == WLAN_NOTIFICATION_SOURCE_ACM
        && (d.NotificationCode == wlan_notification_acm_scan_complete.0 as u32
            || d.NotificationCode == wlan_notification_acm_scan_fail.0 as u32)
    {
        if let Ok(mut g) = w.done.lock() {
            *g = true;
            w.cv.notify_all();
        }
    }
}

/// Trigger a scan and wait up to 4 s for the scan-complete notification.
fn scan_and_wait(h: HANDLE, guid: &windows_core::GUID) -> u32 {
    let wait = Arc::new(ScanWait { done: Mutex::new(false), cv: Condvar::new() });
    let ctx = Arc::as_ptr(&wait) as *const c_void;
    // SAFETY: callback + context stay valid until we unregister below.
    let reg = unsafe { WlanRegisterNotification(h, WLAN_NOTIFICATION_SOURCE_ACM, true, Some(on_notify), Some(ctx), None, None) };
    // SAFETY: valid handle and interface GUID.
    let rc = unsafe { WlanScan(h, guid, None, None, None) };
    if rc == ERROR_SUCCESS {
        if reg == ERROR_SUCCESS {
            if let Ok(g) = wait.done.lock() {
                let _ = wait.cv.wait_timeout_while(g, Duration::from_secs(4), |done| !*done);
            }
        } else {
            std::thread::sleep(Duration::from_secs(4));
        }
    }
    if reg == ERROR_SUCCESS {
        // SAFETY: unregister (waits for in-flight callbacks) before `wait` is dropped.
        unsafe {
            WlanRegisterNotification(h, WLAN_NOTIFICATION_SOURCE_NONE, true, None, None, None, None);
        }
    }
    rc
}

pub(super) fn scan(do_scan: bool) -> RawScan {
    let mut version = 0u32;
    let mut h = HANDLE::default();
    // SAFETY: out-pointers are valid.
    let rc = unsafe { WlanOpenHandle(2, None, &mut version, &mut h) };
    if rc != ERROR_SUCCESS {
        // 1062 = ERROR_SERVICE_NOT_ACTIVE: WLAN AutoConfig not running => no Wi-Fi hardware.
        return RawScan::error("no-wifi");
    }
    let client = Client(h);
    let mut list_ptr: *mut WLAN_INTERFACE_INFO_LIST = std::ptr::null_mut();
    // SAFETY: valid handle and out-pointer.
    let rc = unsafe { WlanEnumInterfaces(client.0, None, &mut list_ptr) };
    let list = WlanMem(list_ptr);
    if rc != ERROR_SUCCESS || list.0.is_null() {
        return RawScan::error("no-wifi");
    }
    // SAFETY: list is a valid WLAN_INTERFACE_INFO_LIST with dwNumberOfItems trailing entries.
    let ifaces: Vec<WLAN_INTERFACE_INFO> = unsafe {
        let n = (*list.0).dwNumberOfItems as usize;
        let first = std::ptr::addr_of!((*list.0).InterfaceInfo) as *const WLAN_INTERFACE_INFO;
        (0..n).map(|i| std::ptr::read_unaligned(first.add(i))).collect()
    };
    let Some(iface) = ifaces
        .iter()
        .find(|i| i.isState == wlan_interface_state_connected)
        .or_else(|| ifaces.first())
        .copied()
    else {
        return RawScan::error("no-wifi");
    };
    let guid = iface.InterfaceGuid;
    let connected = iface.isState == wlan_interface_state_connected;
    let mut denied = false;

    let mut info = WifiInfo {
        location_allowed: true,
        ssid: None,
        bssid: None,
        rssi_dbm: None,
        noise_dbm: None,
        snr_db: None,
        channel: None,
        band: None,
        width_mhz: None,
        tx_rate_mbps: None,
        security: None,
        phy_mode: None,
    };
    if connected {
        match query::<WLAN_CONNECTION_ATTRIBUTES>(client.0, &guid, wlan_intf_opcode_current_connection) {
            Ok(a) => {
                let assoc = a.wlanAssociationAttributes;
                info.ssid = ssid_string(&assoc.dot11Ssid);
                let b = assoc.dot11Bssid;
                if b != [0u8; 6] {
                    info.bssid = Some(mac_string(&b));
                }
                info.phy_mode = phy_label(assoc.dot11PhyType);
                if assoc.ulTxRate > 0 {
                    info.tx_rate_mbps = Some(assoc.ulTxRate as f64 / 1000.0);
                }
                let sec = a.wlanSecurityAttributes;
                info.security = Some(super::security_from_win_algos(sec.dot11AuthAlgorithm.0, sec.dot11CipherAlgorithm.0));
            }
            Err(rc) if rc == ERROR_ACCESS_DENIED.0 => denied = true,
            Err(_) => {}
        }
        if let Ok(rssi) = query::<i32>(client.0, &guid, wlan_intf_opcode_rssi) {
            if rssi < 0 {
                info.rssi_dbm = Some(rssi as f64);
            }
        }
        if let Ok(ch) = query::<u32>(client.0, &guid, wlan_intf_opcode_channel_number) {
            if ch > 0 {
                info.channel = Some(ch);
            }
        }
    }

    if do_scan {
        let rc = scan_and_wait(client.0, &guid);
        if rc == ERROR_ACCESS_DENIED.0 {
            denied = true;
        }
    }

    let mut neighbors = Vec::new();
    let mut bss_ptr: *mut WLAN_BSS_LIST = std::ptr::null_mut();
    // SAFETY: valid handle/guid/out-pointer.
    let rc = unsafe { WlanGetNetworkBssList(client.0, &guid, None, dot11_BSS_type_any, false, None, &mut bss_ptr) };
    let bss = WlanMem(bss_ptr);
    if rc == ERROR_ACCESS_DENIED.0 {
        denied = true;
    } else if rc == ERROR_SUCCESS && !bss.0.is_null() {
        // SAFETY: WLAN_BSS_LIST with dwNumberOfItems entries; IE blobs live inside the same
        // allocation at entry + ulIeOffset (bounded by dwTotalSize).
        unsafe {
            let base = bss.0 as *const u8;
            let total = (*bss.0).dwTotalSize as usize;
            let n = (*bss.0).dwNumberOfItems as usize;
            let first = std::ptr::addr_of!((*bss.0).wlanBssEntries) as *const WLAN_BSS_ENTRY;
            for i in 0..n {
                let ep = first.add(i);
                if (ep as usize + std::mem::size_of::<WLAN_BSS_ENTRY>()) > base as usize + total {
                    break;
                }
                let e = std::ptr::read_unaligned(ep);
                let Some((band, channel)) = channel_from_frequency_mhz(e.ulChCenterFrequency as f64 / 1000.0) else { continue };
                let ie_start = ep as usize + e.ulIeOffset as usize;
                let ie_end = ie_start + e.ulIeSize as usize;
                let ies = if e.ulIeSize > 0 && ie_end <= base as usize + total {
                    parse_ies(std::slice::from_raw_parts(ie_start as *const u8, e.ulIeSize as usize))
                } else {
                    parse_ies(&[])
                };
                let privacy = e.usCapabilityInformation & 0x0010 != 0;
                let bssid = mac_string(&e.dot11Bssid);
                let is_current = info.bssid.as_deref() == Some(bssid.as_str());
                if is_current {
                    info.band = Some(band);
                    info.channel = Some(channel);
                    if let Some(w) = ies.width_mhz(band) {
                        info.width_mhz = Some(w);
                    }
                }
                neighbors.push(WifiNeighbor {
                    ssid: ssid_string(&e.dot11Ssid),
                    bssid: Some(bssid),
                    rssi_dbm: e.lRssi as f64,
                    channel,
                    band,
                    width_mhz: ies.width_mhz(band).unwrap_or(20),
                    security: Some(ies.security_label(Some(privacy))),
                    is_current,
                });
            }
        }
    }
    drop(client);

    if denied && neighbors.is_empty() && info.ssid.is_none() {
        info.location_allowed = false;
        let has_radio_data = info.rssi_dbm.is_some();
        return RawScan {
            info: if has_radio_data { Some(info) } else { None },
            neighbors,
            error: Some("location-denied".into()),
        };
    }
    if denied {
        info.location_allowed = false;
    }
    let error = if !connected { Some("not-connected".to_string()) } else { None };
    RawScan { info: Some(info), neighbors, error }
}

pub(super) fn location_status() -> LocationAuth {
    // A cheap probe: the BSS list call fails with ERROR_ACCESS_DENIED when location is off
    // on Windows 11 24H2+. Older Windows does not gate Wi-Fi data.
    let mut version = 0u32;
    let mut h = HANDLE::default();
    // SAFETY: out-pointers are valid.
    if unsafe { WlanOpenHandle(2, None, &mut version, &mut h) } != ERROR_SUCCESS {
        return LocationAuth::NotNeeded;
    }
    let client = Client(h);
    let mut list_ptr: *mut WLAN_INTERFACE_INFO_LIST = std::ptr::null_mut();
    // SAFETY: as above.
    let rc = unsafe { WlanEnumInterfaces(client.0, None, &mut list_ptr) };
    let list = WlanMem(list_ptr);
    if rc != ERROR_SUCCESS || list.0.is_null() {
        return LocationAuth::NotNeeded;
    }
    // SAFETY: at least one entry when dwNumberOfItems > 0.
    let guid = unsafe {
        if (*list.0).dwNumberOfItems == 0 {
            return LocationAuth::NotNeeded;
        }
        (*list.0).InterfaceInfo[0].InterfaceGuid
    };
    let mut bss_ptr: *mut WLAN_BSS_LIST = std::ptr::null_mut();
    // SAFETY: as above.
    let rc = unsafe { WlanGetNetworkBssList(client.0, &guid, None, dot11_BSS_type_any, false, None, &mut bss_ptr) };
    let _bss = WlanMem(bss_ptr);
    if rc == ERROR_ACCESS_DENIED.0 {
        LocationAuth::Denied
    } else {
        LocationAuth::Allowed
    }
}

pub(super) fn request_access() -> Result<bool, AppError> {
    use windows::Devices::WiFi::{WiFiAccessStatus, WiFiAdapter};
    let op = WiFiAdapter::RequestAccessAsync()
        .map_err(|e| AppError::new("location-failed", format!("Could not ask for Wi-Fi access: {e}")))?;
    let status = op
        .join()
        .map_err(|e| AppError::new("location-failed", format!("Could not ask for Wi-Fi access: {e}")))?;
    if status == WiFiAccessStatus::Allowed {
        Ok(true)
    } else {
        Err(AppError::new(
            "location-denied",
            format!(
                "Windows did not allow Wi-Fi access. Turn on Location for apps in Settings ({}).",
                super::WINDOWS_LOCATION_SETTINGS_URI
            ),
        ))
    }
}
