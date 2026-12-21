//! Tauri commands backed by the platform extras (Wi-Fi, phone test, capture, OCR, LAN,
//! PC apps, Internet Sharing). Contract: shared/contracts/commands.md.

use crate::state::AppState;
use mrtypes::*;
use netextra::capture::{self, AnalyzeOptions, CaptureInterface, CaptureMode, CaptureOptions, CaptureSession, IpInfoLookup, IpOwnerInfo, LookupFuture};
use netextra::phone::{PhoneConfig, PhoneEvent, PhoneMode, PhoneServer};
use serde::Serialize;
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

type Res<T> = Result<T, AppError>;

#[derive(Default)]
pub struct ExtrasState {
    pub phone: tokio::sync::Mutex<Option<PhoneServer>>,
    pub captures: tokio::sync::Mutex<HashMap<String, CaptureSession>>,
    /// Last screen / phone screenshot, kept in memory only (for the report proof image).
    pub last_screenshot: parking_lot::Mutex<Option<Vec<u8>>>,
    /// Last capture result, so a game ping typed afterwards can be attached to its servers.
    pub last_capture: parking_lot::Mutex<Option<(std::time::Instant, CaptureResult)>>,
}

// ------------------------------------------------------------------ found servers (kept locally)

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct FoundRecord {
    server: GameServer,
    rtt_ms: Option<f64>,
    /// how the capture was made (older records have none)
    #[serde(default)]
    setup: Option<ConnectionSetup>,
}

fn found_path(state: &AppState) -> std::path::PathBuf {
    state.dirs.data.join("found_servers.json")
}

fn read_found(state: &AppState) -> Vec<FoundRecord> {
    std::fs::read(found_path(state)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn write_found(state: &AppState, list: &[FoundRecord]) {
    if let Ok(b) = serde_json::to_vec(list) {
        let _ = std::fs::write(found_path(state), b);
    }
}

/// Keep the servers a capture found (newest first, one entry per IP, at most 40).
pub fn remember_found(state: &AppState, result: &CaptureResult) {
    let mut fresh: Vec<FoundRecord> = Vec::new();
    if let Some(m) = &result.match_server {
        fresh.push(FoundRecord { server: m.clone(), rtt_ms: result.flows.iter().find(|f| f.remote_ip == m.ip).and_then(|f| f.rtt_ms), setup: Some(result.setup) });
    }
    for r in &result.region_servers {
        fresh.push(FoundRecord { server: r.server.clone(), rtt_ms: r.rtt_ms, setup: Some(result.setup) });
    }
    if fresh.is_empty() {
        return;
    }
    let mut list = read_found(state);
    list.retain(|o| !fresh.iter().any(|n| n.server.ip == o.server.ip));
    fresh.extend(list);
    fresh.truncate(40);
    write_found(state, &fresh);
}

/// The player's own found servers for checks: confirmed first, then nearest.
pub fn own_servers(state: &AppState) -> Vec<GameServer> {
    let mut list = read_found(state);
    // only servers whose region the player confirmed (or that matched the game's numbers)
    list.retain(|r| r.server.confidence != Confidence::Low);
    let rank = |c: &Confidence| match c {
        Confidence::High => 0,
        Confidence::Medium => 1,
        Confidence::Low => 2,
    };
    list.sort_by(|a, b| rank(&a.server.confidence).cmp(&rank(&b.server.confidence)).then(a.rtt_ms.unwrap_or(f64::MAX).total_cmp(&b.rtt_ms.unwrap_or(f64::MAX))));
    list.into_iter().map(|r| r.server).collect()
}

/// The player said which region a found server is: store it as confirmed.
fn confirm_found(state: &AppState, ip: &str, region: RegionId) {
    let mut list = read_found(state);
    if let Some(i) = list.iter().position(|r| r.server.ip == ip) {
        let mut r = list.remove(i);
        r.server.region_id = region;
        r.server.confidence = Confidence::High;
        list.insert(0, r);
        write_found(state, &list);
    }
}

/// After the player types the ping the game showed, attach it to the servers the last capture
/// (within 30 minutes) found in that region, and share it if sharing is on.
pub async fn attach_game_ping(state: &AppState, reading: &GamePingReading) {
    let recent = state
        .extras
        .last_capture
        .lock()
        .as_ref()
        .filter(|(t, _)| t.elapsed() < std::time::Duration::from_secs(30 * 60))
        .map(|(_, r)| r.clone());
    let Some(result) = recent else { return };
    let mut matched = result.clone();
    matched.region_servers.clear();
    for g in reading.regions.iter().filter(|g| g.ms.is_some()) {
        let game_ms = g.ms.unwrap_or(0.0);
        // 1) a server we already placed in that region
        if let Some(r) = result.region_servers.iter().find(|r| r.region_id == g.region_id && r.confidence != Confidence::Low) {
            matched.region_servers.push(r.clone());
            continue;
        }
        // 2) otherwise the found server whose ping from this computer is closest to the game's
        //    number (within 8 ms or 25%): the player just told us which region it is.
        let tol = (game_ms * 0.25).max(8.0);
        let best = result
            .region_servers
            .iter()
            .filter(|r| r.rtt_ms.map(|x| (x - game_ms).abs() <= tol).unwrap_or(false))
            .min_by(|a, b| {
                let da = (a.rtt_ms.unwrap_or(f64::MAX) - game_ms).abs();
                let db = (b.rtt_ms.unwrap_or(f64::MAX) - game_ms).abs();
                da.total_cmp(&db)
            });
        if let Some(r) = best {
            let mut r = r.clone();
            r.region_id = g.region_id;
            r.server.region_id = g.region_id;
            r.clues.push(format!("The player's game showed {} at {:.0} ms; this server answers in {:.0} ms.", g.region_id.display_name(), game_ms, r.rtt_ms.unwrap_or(0.0)));
            confirm_found(state, &r.server.ip, g.region_id);
            matched.region_servers.push(r);
        }
    }
    if let Some(ms) = &matched.match_server {
        if !reading.regions.iter().any(|g| g.region_id == ms.region_id && g.ms.is_some()) {
            matched.match_server = None;
        }
    }
    if matched.match_server.is_some() || !matched.region_servers.is_empty() {
        share_findings(state, &matched, Some(reading.clone())).await;
    }
}

/// Wi-Fi scanning for the engine's check.
pub struct Wifi;

impl netcore::WifiProvider for Wifi {
    fn scan(&self) -> futures::future::BoxFuture<'static, Option<WifiScan>> {
        Box::pin(async { Some(netextra::wifi::get_wifi().await) })
    }
}

// ------------------------------------------------------------------ Wi-Fi / LAN / apps

#[tauri::command]
pub async fn get_wifi() -> Res<WifiScan> {
    Ok(netextra::wifi::get_wifi().await)
}

#[derive(Serialize)]
pub struct Granted {
    granted: bool,
}

#[tauri::command]
pub async fn request_location() -> Res<Granted> {
    let granted = netextra::wifi::request_location(Duration::from_secs(60)).await?;
    Ok(Granted { granted })
}

#[tauri::command]
pub async fn get_lan_devices() -> Res<Vec<LanDevice>> {
    netextra::lan::get_lan_devices(netextra::lan::LanOptions::default()).await
}

#[tauri::command]
pub async fn get_pc_apps() -> Res<Vec<AppNetUse>> {
    netextra::pcapps::get_pc_apps().await
}

// ------------------------------------------------------------------ phone test

fn stats_builder() -> netextra::phone::StatsBuilder {
    Arc::new(|samples: Vec<Option<f64>>, target: &str, label: &str| {
        let meta = netcore::stats::StatsMeta::new(target, label, ProbeMethod::Ws, 200.0);
        netcore::stats::compute(&samples, &meta)
    })
}

#[tauri::command]
pub async fn phone_session_start<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, mode: String) -> Res<PhoneSession> {
    let mode = PhoneMode::parse(&mode).ok_or_else(|| AppError::new("phone-mode", "Unknown phone test mode."))?;
    // Only one phone session at a time.
    if let Some(old) = state.extras.phone.lock().await.take() {
        old.stop().await;
    }
    let mut cfg = PhoneConfig::new(mode);
    cfg.stats = Some(stats_builder());
    // The wired baseline (PC → router) lets the result say how much the phone's Wi-Fi adds.
    let baseline = state
        .reports
        .lock()
        .values()
        .max_by(|a, b| a.started_at.cmp(&b.started_at))
        .and_then(|r| r.router.as_ref().and_then(|s| s.median_ms));
    if baseline.is_some() {
        cfg.wired_baseline_ms = baseline;
    }
    let (tx, mut rx) = tokio::sync::mpsc::channel::<PhoneEvent>(256);
    let server = PhoneServer::start(cfg, tx).await?;
    let session = server.session().clone();
    *state.extras.phone.lock().await = Some(server);

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(ev) = rx.recv().await {
            match ev {
                PhoneEvent::Joined { device } => {
                    let _ = handle.emit("phone://joined", serde_json::json!({ "device": device }));
                }
                PhoneEvent::Sample(s) => {
                    let _ = handle.emit("phone://sample", s);
                }
                PhoneEvent::Done(r) => {
                    if let Some(st) = handle.try_state::<AppState>() {
                        crate::commands::remember_phone(&st, r.clone());
                    }
                    let _ = handle.emit("phone://done", r);
                }
                PhoneEvent::Screenshot(bytes) => {
                    if let Some(st) = handle.try_state::<AppState>() {
                        *st.extras.last_screenshot.lock() = Some(bytes.clone());
                    }
                    match netextra::ocr::read_image(bytes, "ocr-phone").await {
                        Ok(reading) => {
                            let _ = handle.emit("phone://screenshot", reading);
                        }
                        Err(e) => {
                            let _ = handle.emit("phone://error", e);
                        }
                    }
                }
                PhoneEvent::CaptureFile { bytes, mode } => {
                    let _ = handle.emit("phone://capture-received", serde_json::json!({ "bytes": bytes.len(), "mode": mode }));
                    let Some(st) = handle.try_state::<AppState>() else { continue };
                    match analyze_recording(&st, bytes, &mode).await {
                        Ok(result) => {
                            let _ = handle.emit("phone://capture", result);
                        }
                        Err(e) => {
                            let _ = handle.emit("phone://error", e);
                        }
                    }
                }
                PhoneEvent::Closed { reason } => {
                    let _ = handle.emit("phone://closed", serde_json::json!({ "reason": reason }));
                }
            }
        }
    });
    Ok(session)
}

#[tauri::command]
pub async fn phone_session_stop(state: State<'_, AppState>) -> Res<()> {
    if let Some(server) = state.extras.phone.lock().await.take() {
        server.stop().await;
    }
    Ok(())
}

// ------------------------------------------------------------------ capture (Advanced)

/// IP owner / city lookups through the backend (with RIPE fallback inside the engine).
struct BackendLookup {
    engine: netcore::Engine,
}

impl IpInfoLookup for BackendLookup {
    fn lookup<'a>(&'a self, ip: IpAddr) -> LookupFuture<'a> {
        Box::pin(async move {
            let map = self.engine.ip_info(&[ip]).await;
            let e = map.get(&ip)?;
            Some(IpOwnerInfo {
                owner: e.owner.clone().or_else(|| e.as_name.clone()),
                asn: e.asn,
                city: e.city.clone(),
                country: e.country.clone(),
                lat: e.lat,
                lon: e.lon,
            })
        })
    }
}

#[tauri::command]
pub async fn capture_interfaces() -> Res<Vec<CaptureInterface>> {
    capture::list_interfaces().await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureStarted {
    capture_id: String,
}

#[tauri::command]
pub async fn capture_start<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, mode: String, interface_name: String, setup: ConnectionSetup) -> Res<CaptureStarted> {
    let mode = match mode.as_str() {
        "match" => CaptureMode::Match,
        "server-list" => CaptureMode::ServerList,
        _ => return Err(AppError::new("capture-mode", "Unknown capture mode.")),
    };
    // The PC's own internet adapter never carries the phone's traffic (unless the game runs in
    // an emulator on this PC), so stop here with a clear explanation instead of an empty result.
    let own = state.engine.environment().await.link.interface_name;
    if setup != ConnectionSetup::Emulator && !own.is_empty() && own == interface_name {
        return Err(AppError::new(
            "phone-not-through-pc",
            "Your phone's game traffic doesn't go through this adapter: it's this computer's own internet connection. \
             iPhone: plug it in by cable and pick \"iPhone over USB (rvi0)\". Android without a cable: use the PCAPdroid option. \
             Or connect the phone through this computer with a cable or hotspot first.",
        ));
    }
    if setup == ConnectionSetup::UsbMirror && !interface_name.starts_with("rvi") {
        return Err(AppError::new(
            "pick-iphone-adapter",
            "For an iPhone on a USB cable, pick the adapter \"iPhone over USB (rvi0)\". If it isn't listed, unlock the iPhone, tap Trust, and refresh.",
        ));
    }
    let session = capture::start_capture(CaptureOptions { mode, interface_name, setup, max_secs: None }).await?;
    let id = session.id().to_string();
    state.extras.captures.lock().await.insert(id.clone(), session);

    // live status once a second while the capture exists
    let handle = app.clone();
    let cid = id.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            let Some(st) = handle.try_state::<AppState>() else { break };
            let caps = st.extras.captures.lock().await;
            let Some(sess) = caps.get(&cid) else { break };
            let status = sess.status().await;
            drop(caps);
            let _ = handle.emit("capture://status", status);
        }
    });
    Ok(CaptureStarted { capture_id: id })
}

/// Share what a capture found (anonymous, opt-in) so the community server list grows.
async fn share_findings(state: &AppState, result: &CaptureResult, reading: Option<GamePingReading>) {
    let settings = state.settings.lock().get();
    if !settings.share_anonymous {
        return;
    }
    let isp = state.engine.isp(settings.city.clone(), settings.isp_override.as_deref()).await;
    let mut reports = Vec::new();
    if let Some(s) = &result.match_server {
        let flow = result.flows.iter().find(|f| f.remote_ip == s.ip);
        reports.push((s.clone(), flow.and_then(|f| f.rtt_ms), "match"));
    }
    // never share a region the player hasn't confirmed
    for r in result.region_servers.iter().filter(|r| r.confidence != Confidence::Low) {
        reports.push((r.server.clone(), r.rtt_ms, "region-test"));
    }
    let api = state.engine.api().clone();
    let version = state.app_version.clone();
    let install = settings.install_id.clone();
    let setup = result.setup;
    tauri::async_runtime::spawn(async move {
        for (server, rtt, kind) in reports {
            let game_ms = reading.as_ref().and_then(|g| g.regions.iter().find(|r| r.region_id == server.region_id).and_then(|r| r.ms));
            let rep = netcore::api::ServerReport {
                install_id: install.clone(),
                app_version: version.clone(),
                ip: server.ip.clone(),
                region_id: server.region_id,
                kind: kind.into(),
                mode: server.mode.clone(),
                isp_asn: isp.asn,
                city: isp.city.clone(),
                setup,
                game_ms,
                measured_ms: None,
                rtt_from_capture_ms: rtt,
                at: chrono::Utc::now().to_rfc3339(),
            };
            let _ = api.report_server(&rep).await;
        }
    });
}

/// A server this player found, for the "Your servers" list.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MyServer {
    pub server: GameServer,
    /// region confirmed against the game's own server list
    pub confirmed: bool,
    /// ping when it was found
    pub found_ms: Option<f64>,
    /// ping right now from this computer (confirmed servers only)
    pub live_ms: Option<f64>,
    /// what the game's server list showed for its region, as the player typed it
    pub game_ms: Option<f64>,
}

fn with_known_owner(state: &AppState, mut s: GameServer) -> GameServer {
    if let Ok(ip) = s.ip.parse::<IpAddr>() {
        if let Some(g) = state.engine.config().game_host(ip) {
            s.owner.get_or_insert_with(|| g.owner.clone());
            s.country.get_or_insert_with(|| g.country.clone());
        }
    }
    s
}

fn last_reading(state: &AppState) -> Option<GamePingReading> {
    state.history.lock().recent_readings(1).ok().and_then(|v| v.into_iter().next())
}

#[tauri::command]
pub async fn my_servers(state: State<'_, AppState>) -> Res<Vec<MyServer>> {
    let list = read_found(&state);
    let confirmed_ips: Vec<String> = list.iter().filter(|r| r.server.confidence != Confidence::Low).map(|r| r.server.ip.clone()).collect();
    let live = ping_ips(&state, confirmed_ips).await;
    let reading = last_reading(&state);
    let mut out: Vec<MyServer> = list
        .into_iter()
        .map(|r| {
            let confirmed = r.server.confidence != Confidence::Low;
            let live_ms = r.server.ip.parse::<IpAddr>().ok().and_then(|ip| live.get(&ip).copied());
            let game_ms = confirmed.then(|| reading.as_ref().and_then(|g| g.regions.iter().find(|x| x.region_id == r.server.region_id).and_then(|x| x.ms))).flatten();
            MyServer { server: with_known_owner(&state, r.server), confirmed, found_ms: r.rtt_ms, live_ms, game_ms }
        })
        .collect();
    out.sort_by(|a, b| b.confirmed.cmp(&a.confirmed).then(a.found_ms.unwrap_or(f64::MAX).total_cmp(&b.found_ms.unwrap_or(f64::MAX))));
    Ok(out)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareOutcome {
    pub ip: String,
    pub accepted: bool,
    pub reason: Option<String>,
}

/// Send the player's confirmed servers to the community list. Runs only when the player presses
/// the button (that press is the consent, even with automatic sharing off).
#[tauri::command]
pub async fn share_my_servers(state: State<'_, AppState>) -> Res<Vec<ShareOutcome>> {
    let list: Vec<FoundRecord> = read_found(&state).into_iter().filter(|r| r.server.confidence != Confidence::Low).collect();
    if list.is_empty() {
        return Err(AppError::new("nothing-confirmed", "Confirm your servers first: Find my server, then type what the game's server list shows."));
    }
    let settings = state.settings.lock().get();
    let isp = state.engine.isp(settings.city.clone(), settings.isp_override.as_deref()).await;
    let reading = last_reading(&state);
    let live = ping_ips(&state, list.iter().map(|r| r.server.ip.clone()).collect()).await;
    let api = state.engine.api().clone();
    let futs = list.into_iter().map(|r| {
        let api = api.clone();
        let game_ms = reading.as_ref().and_then(|g| g.regions.iter().find(|x| x.region_id == r.server.region_id).and_then(|x| x.ms));
        let measured_ms = r.server.ip.parse::<IpAddr>().ok().and_then(|ip| live.get(&ip).copied());
        let rep = netcore::api::ServerReport {
            install_id: settings.install_id.clone(),
            app_version: state.app_version.clone(),
            ip: r.server.ip.clone(),
            region_id: r.server.region_id,
            kind: r.server.kind.clone(),
            mode: r.server.mode.clone(),
            isp_asn: isp.asn,
            city: isp.city.clone(),
            setup: r.setup.unwrap_or(ConnectionSetup::None),
            game_ms,
            measured_ms,
            rtt_from_capture_ms: r.rtt_ms,
            at: chrono::Utc::now().to_rfc3339(),
        };
        async move {
            match api.report_server(&rep).await {
                // already sent this hour still means it is on the list
                Ok(a) => ShareOutcome { ip: rep.ip, accepted: a.accepted || a.reason.as_deref() == Some("duplicate"), reason: a.reason },
                Err(e) => ShareOutcome { ip: rep.ip, accepted: false, reason: Some(e.message) },
            }
        }
    });
    Ok(futures::future::join_all(futs).await)
}

/// Ping the given IPs from this computer (ICMP, a few probes each, in parallel).
async fn ping_ips(state: &AppState, mut ips: Vec<String>) -> HashMap<IpAddr, f64> {
    ips.sort();
    ips.dedup();
    let mut tasks = Vec::new();
    for ip in ips.into_iter().take(16) {
        let engine = state.engine.clone();
        tasks.push(tokio::spawn(async move {
            let st = engine.ping(&ip, 8, 120, ProbeMethod::Icmp).await.ok();
            (ip, st.and_then(|s| s.median_ms))
        }));
    }
    let mut got = HashMap::new();
    for t in tasks {
        if let Ok((ip, Some(ms))) = t.await {
            if let Ok(addr) = ip.parse::<IpAddr>() {
                got.insert(addr, (ms * 10.0).round() / 10.0);
            }
        }
    }
    got
}

/// Analyse a recording made on the phone (PCAPdroid) or chosen on this computer.
async fn analyze_recording(state: &AppState, bytes: Vec<u8>, mode: &str) -> Res<CaptureResult> {
    let mode = match mode {
        "server-list" => CaptureMode::ServerList,
        _ => CaptureMode::Match,
    };
    let settings = state.settings.lock().get();
    let reading = state.history.lock().recent_readings(1).ok().and_then(|mut v| v.pop());
    let lookup = BackendLookup { engine: state.engine.clone() };
    let city = settings.city.clone();
    let opts = AnalyzeOptions {
        reading: reading.as_ref(),
        lookup: Some(&lookup),
        user_location: None,
        user_city: city.as_deref(),
        default_region: Some(settings.game_region),
        game_mode: Some("tdm"),
        cities: None,
        rtt_hint: None,
    };
    let result = capture::analyze_bytes(bytes, mode, ConnectionSetup::PhoneCapture, opts).await?;
    *state.extras.last_capture.lock() = Some((std::time::Instant::now(), result.clone()));
    remember_found(state, &result);
    share_findings(state, &result, reading).await;
    Ok(result)
}

/// Import a .pcap / .pcapng recording (PCAPdroid on Android, or any capture tool).
#[tauri::command]
pub async fn capture_import(state: State<'_, AppState>, path: Option<String>, base64: Option<String>, mode: String) -> Res<CaptureResult> {
    let bytes = if let Some(p) = path.filter(|p| !p.is_empty()) {
        let meta = std::fs::metadata(&p).map_err(|_| AppError::new("not-found", "That file is no longer there."))?;
        if meta.len() > netextra::phone::MAX_CAPTURE_BYTES as u64 {
            return Err(AppError::new("too-large", "This recording is too big. Record just one match."));
        }
        std::fs::read(&p).map_err(|e| AppError::new("io", e.to_string()))?
    } else if let Some(b) = base64.filter(|b| !b.is_empty()) {
        netextra::ocr::decode_base64(&b)?
    } else {
        return Err(AppError::new("capture-input", "Choose the recording first."));
    };
    analyze_recording(&state, bytes, &mode).await
}

#[tauri::command]
pub async fn capture_stop(state: State<'_, AppState>, capture_id: String) -> Res<CaptureResult> {
    let session = state
        .extras
        .captures
        .lock()
        .await
        .remove(&capture_id)
        .ok_or_else(|| AppError::new("capture-unknown", "That capture already stopped."))?;
    let settings = state.settings.lock().get();
    let reading = state.history.lock().recent_readings(1).ok().and_then(|mut v| v.pop());
    let lookup = BackendLookup { engine: state.engine.clone() };
    let city = settings.city.clone();
    let opts = AnalyzeOptions {
        reading: reading.as_ref(),
        lookup: Some(&lookup),
        user_location: None,
        user_city: city.as_deref(),
        default_region: Some(settings.game_region),
        game_mode: Some("tdm"),
        cities: None,
        rtt_hint: None,
    };
    let result = if session.options().setup == ConnectionSetup::UsbMirror {
        // iPhone USB mirror: find the servers from the capture, ping exactly those from this
        // computer, then place them in regions using that real ping.
        let iface = session.options().interface_name.clone();
        let mode = session.options().mode;
        let packets = session.stop().await?;
        let first = capture::analyze(packets.clone(), mode, ConnectionSetup::UsbMirror, &iface, opts).await;
        let mut ips: Vec<String> = first.flows.iter().map(|f| f.remote_ip.clone()).collect();
        if let Some(m) = &first.match_server {
            ips.push(m.ip.clone());
        }
        let hints = ping_ips(&state, ips).await;
        let opts2 = AnalyzeOptions { rtt_hint: Some(&hints), ..opts };
        capture::analyze(packets, mode, ConnectionSetup::UsbMirror, &iface, opts2).await
    } else {
        session.stop_and_analyze(opts).await?
    };
    *state.extras.last_capture.lock() = Some((std::time::Instant::now(), result.clone()));
    remember_found(&state, &result);
    share_findings(&state, &result, reading).await;
    Ok(result)
}

/// Pair the regions the player typed (what the game's server list shows) with the servers the
/// last capture found: each region gets the unclaimed server whose ping is closest (within
/// 8 ms or 25%). Matched servers become confirmed; the result is returned for display.
pub fn pair_regions(result: &CaptureResult, reading: &GamePingReading) -> CaptureResult {
    let mut out = result.clone();
    let mut wanted: Vec<(RegionId, f64)> = reading.regions.iter().filter_map(|g| g.ms.map(|m| (g.region_id, m))).collect();
    wanted.sort_by(|a, b| a.1.total_cmp(&b.1));
    let mut taken: Vec<usize> = Vec::new();
    for (region, game_ms) in wanted {
        let tol = (game_ms * 0.25).max(8.0);
        let best = out
            .region_servers
            .iter()
            .enumerate()
            .filter(|(i, r)| !taken.contains(i) && r.rtt_ms.map(|x| (x - game_ms).abs() <= tol).unwrap_or(false))
            .min_by(|a, b| (a.1.rtt_ms.unwrap_or(f64::MAX) - game_ms).abs().total_cmp(&(b.1.rtt_ms.unwrap_or(f64::MAX) - game_ms).abs()))
            .map(|(i, _)| i);
        if let Some(i) = best {
            taken.push(i);
            let r = &mut out.region_servers[i];
            r.region_id = region;
            r.server.region_id = region;
            r.confidence = Confidence::High;
            r.server.confidence = Confidence::High;
            r.clues = vec![format!("Confirmed by you: the game showed {} {:.0} ms and this server answers in {:.0} ms.", region.display_name(), game_ms, r.rtt_ms.unwrap_or(0.0))];
        }
    }
    out
}

#[tauri::command]
pub async fn confirm_regions(state: State<'_, AppState>, reading: GamePingReading) -> Res<CaptureResult> {
    if reading.regions.iter().any(|r| r.ms.map(|m| !(1.0..=999.0).contains(&m)).unwrap_or(false)) {
        return Err(AppError::new("bad-ping", "Game ping must be between 1 and 999 ms."));
    }
    let last = state.extras.last_capture.lock().as_ref().map(|(_, r)| r.clone());
    let Some(result) = last else {
        return Err(AppError::new("no-capture", "Find the servers first, then type what the game shows."));
    };
    state.history.lock().save_reading(&reading)?;
    let updated = pair_regions(&result, &reading);
    for r in updated.region_servers.iter().filter(|r| r.confidence == Confidence::High) {
        confirm_found(&state, &r.server.ip, r.region_id);
    }
    *state.extras.last_capture.lock() = Some((std::time::Instant::now(), updated.clone()));
    remember_found(&state, &updated);
    share_findings(&state, &updated, Some(reading)).await;
    Ok(updated)
}

// ------------------------------------------------------------------ OCR

#[tauri::command]
pub async fn ocr_image(state: State<'_, AppState>, path: Option<String>, base64: Option<String>) -> Res<GamePingReading> {
    if let Some(p) = path.filter(|p| !p.is_empty()) {
        if let Ok(bytes) = std::fs::read(&p) {
            *state.extras.last_screenshot.lock() = Some(bytes);
        }
        return netextra::ocr::read_image_file(std::path::Path::new(&p)).await;
    }
    if let Some(b) = base64.filter(|b| !b.is_empty()) {
        if let Ok(bytes) = netextra::ocr::decode_base64(&b) {
            *state.extras.last_screenshot.lock() = Some(bytes);
        }
        return netextra::ocr::read_image_base64(&b).await;
    }
    Err(AppError::new("ocr-input", "Choose a screenshot first."))
}

#[tauri::command]
pub async fn read_screen(state: State<'_, AppState>) -> Res<GamePingReading> {
    let shot = netextra::ocr::read_screen().await?;
    *state.extras.last_screenshot.lock() = Some(shot.png);
    Ok(shot.reading)
}

// ------------------------------------------------------------------ Internet Sharing

#[tauri::command]
pub async fn sharing_start(from_interface: String, to_interface: String) -> Res<netextra::sharing::SharingStart> {
    netextra::sharing::sharing_start(&from_interface, &to_interface).await
}

#[tauri::command]
pub async fn sharing_stop(undo_token: String) -> Res<()> {
    netextra::sharing::sharing_stop(&undo_token).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(ip: &str) -> GameServer {
        GameServer {
            ip: ip.into(),
            region_id: RegionId::Me,
            kind: "region-test".into(),
            owner: None,
            asn: None,
            city: None,
            country: None,
            verified: false,
            reports: 0,
            last_seen: None,
            confidence: Confidence::Low,
            mode: "unknown".into(),
            status: "new".into(),
        }
    }

    /// Real pings from a live iPhone capture in Pakistan (server list opened 3 times).
    fn live_result() -> CaptureResult {
        let pings = [("43.245.206.222", 15.0), ("156.59.155.82", 16.0), ("43.168.86.14", 18.0), ("128.14.124.6", 34.0), ("43.134.140.151", 106.0), ("43.129.146.154", 123.0), ("162.62.82.246", 151.0), ("159.138.213.165", 338.0)];
        CaptureResult {
            mode: "server-list".into(),
            setup: ConnectionSetup::UsbMirror,
            interface_name: "rvi0".into(),
            duration_sec: 40.0,
            flows: vec![],
            match_server: None,
            region_servers: pings
                .iter()
                .map(|(ip, ms)| RegionServerFinding { region_id: RegionId::Me, server: server(ip), rtt_ms: Some(*ms), confidence: Confidence::Low, clues: vec![] })
                .collect(),
            notes: vec![],
        }
    }

    fn reading(regions: &[(RegionId, f64)]) -> GamePingReading {
        GamePingReading {
            source: "manual".into(),
            at: "2026-12-21T16:00:00Z".into(),
            regions: regions.iter().map(|(r, ms)| GameRegionReading { region_id: *r, ms: Some(*ms), raw_label: String::new() }).collect(),
            raw_text: None,
        }
    }

    #[test]
    fn typed_game_pings_pair_with_the_closest_servers() {
        let out = pair_regions(&live_result(), &reading(&[(RegionId::Me, 17.0), (RegionId::Asia, 110.0), (RegionId::Eu, 148.0), (RegionId::Na, 900.0)]));
        let confirmed: Vec<(RegionId, &str)> = out.region_servers.iter().filter(|r| r.confidence == Confidence::High).map(|r| (r.region_id, r.server.ip.as_str())).collect();
        assert!(confirmed.contains(&(RegionId::Me, "156.59.155.82")), "{confirmed:?}");
        assert!(confirmed.contains(&(RegionId::Asia, "43.134.140.151")), "{confirmed:?}");
        assert!(confirmed.contains(&(RegionId::Eu, "162.62.82.246")), "{confirmed:?}");
        assert_eq!(confirmed.len(), 3, "a 900 ms number matches nothing: {confirmed:?}");
        // nothing is claimed twice, and unmatched servers stay unconfirmed
        assert_eq!(out.region_servers.iter().filter(|r| r.confidence == Confidence::Low).count(), 5);
    }
}
