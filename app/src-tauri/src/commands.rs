//! Tauri commands backed by the network engine. Contract: shared/contracts/commands.md.

use crate::history::HistoryItem;
use crate::report::{self, ReportOptions};
use crate::sharecard;
use crate::state::{AppState, MonitorHandle};
use crate::tray;
use mrtypes::*;
use netcore::{CheckContext, EngineEvent, NetworkInfo, SpeedResult};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Runtime, State};
use tokio_util::sync::CancellationToken;

type Res<T> = Result<T, AppError>;

// ------------------------------------------------------------------ environment & settings

#[tauri::command]
pub async fn get_environment(state: State<'_, AppState>) -> Res<Environment> {
    let mut env = state.engine.environment().await;
    env.app_version = state.app_version.clone();
    Ok(env)
}

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> crate::settings::Settings {
    state.settings.lock().get()
}

#[tauri::command]
pub fn set_settings<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, patch: serde_json::Value) -> Res<crate::settings::Settings> {
    let before = state.settings.lock().get();
    let after = state.settings.lock().patch(patch)?;
    if before.start_with_computer != after.start_with_computer {
        use tauri_plugin_autostart::ManagerExt;
        let al = app.autolaunch();
        let _ = if after.start_with_computer { al.enable() } else { al.disable() };
    }
    Ok(after)
}

#[tauri::command]
pub async fn delete_my_data(state: State<'_, AppState>) -> Res<()> {
    let old_id = state.settings.lock().get().install_id;
    state.history.lock().clear()?;
    state.reports.lock().clear();
    state.settings.lock().reset_install_id()?;
    // Ask the backend to forget anything tied to the old anonymous id (best effort).
    if let Ok(url) = state.engine.api().url("/v1/forget") {
        let _ = state
            .engine
            .api()
            .http()
            .post(url)
            .timeout(Duration::from_secs(8))
            .json(&serde_json::json!({ "installId": old_id }))
            .send()
            .await;
    }
    Ok(())
}

// ------------------------------------------------------------------ checks

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckStarted {
    check_id: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct CheckErrorEvent {
    check_id: String,
    code: String,
    message: String,
}

fn build_context(state: &AppState) -> CheckContext {
    let s = state.settings.lock().get();
    let readings = state.history.lock().recent_readings(20).unwrap_or_default();
    let wifi: Option<Arc<dyn netcore::WifiProvider>> = Some(Arc::new(crate::extras::Wifi));
    CheckContext {
        city: s.city.clone(),
        game_region: s.game_region,
        calibration: s.calibration.clone(),
        game_readings: readings,
        phone: state.recent_phone(),
        wifi_provider: wifi,
        isp_override: s.isp_override.clone(),
        package_mbps: s.package_mbps,
        incident: state.incident.lock().clone(),
        share_anonymous: s.share_anonymous,
        install_id: s.install_id.clone(),
        community_medians: HashMap::new(),
        own_servers: crate::extras::own_servers(state),
    }
}

/// Forward engine events to the UI under the given channel prefix ("check" or "monitor").
fn forward_events<R: Runtime>(app: AppHandle<R>, mut rx: tokio::sync::mpsc::UnboundedReceiver<EngineEvent>, check_id: Option<String>, prefix: &'static str) {
    tauri::async_runtime::spawn(async move {
        while let Some(ev) = rx.recv().await {
            match ev {
                EngineEvent::Progress(mut p) => {
                    if let Some(id) = &check_id {
                        p.check_id = id.clone();
                    }
                    let _ = app.emit(&format!("{prefix}://progress"), p);
                }
                EngineEvent::Sample(s) => {
                    let _ = app.emit(&format!("{prefix}://sample"), s);
                }
                EngineEvent::Hop(h) => {
                    let _ = app.emit("trace://hop", h);
                }
            }
        }
    });
}

#[tauri::command]
pub async fn start_check<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, options: CheckOptions) -> Res<CheckStarted> {
    let check_id = uuid::Uuid::new_v4().to_string();
    let cancel = CancellationToken::new();
    state.checks.lock().insert(check_id.clone(), cancel.clone());
    let ctx = build_context(&state);
    let engine = state.engine.clone();
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    forward_events(app.clone(), rx, Some(check_id.clone()), "check");
    let id = check_id.clone();
    tauri::async_runtime::spawn(async move {
        let result = engine.run_check(options, ctx, tx, cancel).await;
        let st = tauri::Manager::state::<AppState>(&app);
        st.checks.lock().remove(&id);
        match result {
            Ok(mut report) => {
                report.id = id.clone();
                report.app_version = st.app_version.clone();
                if let Err(e) = st.history.lock().save(&report) {
                    log::warn!("could not save check to history: {e}");
                }
                st.reports.lock().insert(id.clone(), report.clone());
                let _ = app.emit("check://done", report);
            }
            Err(e) => {
                let _ = app.emit("check://error", CheckErrorEvent { check_id: id, code: e.code, message: e.message });
            }
        }
    });
    Ok(CheckStarted { check_id })
}

#[tauri::command]
pub fn cancel_check(state: State<'_, AppState>, check_id: String) {
    if let Some(c) = state.checks.lock().get(&check_id) {
        c.cancel();
    }
}

#[tauri::command]
pub fn get_check(state: State<'_, AppState>, check_id: String) -> Res<CheckReport> {
    state.report(&check_id)
}

// ------------------------------------------------------------------ individual tools

#[tauri::command]
pub async fn ping(state: State<'_, AppState>, target: String, count: u32, interval_ms: u64, method: Option<ProbeMethod>) -> Res<LatencyStats> {
    state.engine.ping(&target, count.clamp(1, 3000), interval_ms.max(10), method.unwrap_or(ProbeMethod::Icmp)).await
}

#[tauri::command]
pub async fn trace_route<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, target: String) -> Res<RouteTrace> {
    let ctx = build_context(&state);
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    forward_events(app, rx, None, "check");
    state.engine.trace_route_ctx(&target, &ctx, Some(tx), CancellationToken::new()).await
}

#[tauri::command]
pub async fn region_pings(state: State<'_, AppState>, region_ids: Vec<RegionId>) -> Res<Vec<RegionPing>> {
    let ctx = build_context(&state);
    Ok(state.engine.region_pings(&region_ids, &ctx).await)
}

#[tauri::command]
pub async fn run_bufferbloat<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, data_saver: bool) -> Res<BufferbloatResult> {
    let region = state.settings.lock().get().game_region;
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    forward_events(app, rx, None, "check");
    state.engine.bufferbloat_for_region(data_saver, Some(region), Some(tx), CancellationToken::new()).await
}

#[tauri::command]
pub async fn get_network_info(state: State<'_, AppState>) -> Res<NetworkInfo> {
    let mut info = state.engine.network_info().await;
    let s = state.settings.lock().get();
    if s.city.is_some() || s.isp_override.is_some() {
        info.isp = state.engine.isp(s.city.clone(), s.isp_override.as_deref()).await;
    }
    Ok(info)
}

#[tauri::command]
pub async fn get_router_info(state: State<'_, AppState>) -> Res<RouterInfo> {
    let t = Instant::now();
    let r = state.engine.router_info().await;
    if std::env::var("MR_SELFTEST").is_ok() {
        eprintln!("[matchready] selftest: rust get_router_info finished in {:?}", t.elapsed());
    }
    Ok(r)
}

#[tauri::command]
pub async fn get_busy(state: State<'_, AppState>) -> Res<BusyInfo> {
    let pkg = state.settings.lock().get().package_mbps;
    Ok(state.engine.busy_with(pkg).await)
}

#[tauri::command]
pub async fn speed_test(state: State<'_, AppState>, seconds: u32, direction: String) -> Res<SpeedResult> {
    state.engine.speed_test(seconds.clamp(3, 60), direction == "up").await
}

// ------------------------------------------------------------------ live monitor

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorStarted {
    monitor_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorResult {
    stats: LatencyStats,
    route: Option<RouteTrace>,
}

#[tauri::command]
pub fn monitor_start<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, target_ip: String, label: String) -> Res<MonitorStarted> {
    if target_ip.trim().is_empty() {
        return Err(AppError::new("monitor-target", "Pick a server or region to watch first."));
    }
    let monitor_id = uuid::Uuid::new_v4().to_string();
    let cancel = CancellationToken::new();
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    forward_events(app, rx, None, "monitor");
    let engine = state.engine.clone();
    let c = cancel.clone();
    let target = target_ip.clone();
    let task = tauri::async_runtime::spawn(async move { engine.monitor(&target, &label, tx, c).await });
    state.monitors.lock().insert(monitor_id.clone(), MonitorHandle { cancel, task, target: target_ip });
    Ok(MonitorStarted { monitor_id })
}

#[tauri::command]
pub async fn monitor_stop(state: State<'_, AppState>, monitor_id: String) -> Res<MonitorResult> {
    let handle = state.monitors.lock().remove(&monitor_id).ok_or_else(|| AppError::new("monitor-unknown", "That monitor already stopped."))?;
    handle.cancel.cancel();
    let stats = handle.task.await.map_err(|e| AppError::new("monitor", e.to_string()))?;
    // A short route trace afterwards shows where any spikes came from.
    let ctx = build_context(&state);
    let route = tokio::time::timeout(Duration::from_secs(25), state.engine.trace_route_ctx(&handle.target, &ctx, None, CancellationToken::new()))
        .await
        .ok()
        .and_then(|r| r.ok());
    Ok(MonitorResult { stats, route })
}

#[tauri::command]
pub fn show_widget<R: Runtime>(app: AppHandle<R>) -> Res<()> {
    tray::toggle_widget(&app, true).map_err(|e| AppError::new("widget", e.to_string()))
}

#[tauri::command]
pub fn hide_widget<R: Runtime>(app: AppHandle<R>) -> Res<()> {
    tray::toggle_widget(&app, false).map_err(|e| AppError::new("widget", e.to_string()))
}

// ------------------------------------------------------------------ servers

#[tauri::command]
pub async fn get_servers(state: State<'_, AppState>, region_id: Option<RegionId>) -> Res<Vec<ServerPing>> {
    let servers = state.engine.api().servers(region_id).await?;
    let s = state.settings.lock().get();
    let isp = state.engine.isp(s.city.clone(), s.isp_override.as_deref()).await;
    // community medians per region for "Players on your ISP"
    let mut medians: HashMap<RegionId, f64> = HashMap::new();
    if let Ok(stats) = state.engine.api().stats(isp.asn, s.city.as_deref(), region_id).await {
        for r in stats.regions {
            if let Some(m) = r.last30_min_median_ms.or(r.median_ms) {
                medians.insert(r.region_id, m);
            }
        }
    }
    let engine = state.engine.clone();
    let mut tasks = Vec::new();
    for server in servers.into_iter().take(24) {
        let engine = engine.clone();
        let med = medians.get(&server.region_id).copied();
        tasks.push(tokio::spawn(async move {
            let stats = engine.ping(&server.ip, 8, 150, ProbeMethod::Icmp).await.ok();
            let answers = stats.as_ref().map(|s| s.received > 0).unwrap_or(false);
            ServerPing { server, stats, answers_ping: answers, via_hop_ip: None, community_median_ms: med }
        }));
    }
    let mut out = Vec::new();
    for t in tasks {
        if let Ok(p) = t.await {
            out.push(p);
        }
    }
    out.sort_by(|a, b| {
        let am = a.stats.as_ref().and_then(|s| s.median_ms).unwrap_or(f64::MAX);
        let bm = b.stats.as_ref().and_then(|s| s.median_ms).unwrap_or(f64::MAX);
        am.partial_cmp(&bm).unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(out)
}

#[tauri::command]
pub async fn save_game_reading(state: State<'_, AppState>, reading: GamePingReading) -> Res<()> {
    if reading.regions.iter().any(|r| r.ms.map(|m| !(1.0..=999.0).contains(&m)).unwrap_or(false)) {
        return Err(AppError::new("bad-ping", "Game ping must be between 1 and 999 ms."));
    }
    state.history.lock().save_reading(&reading)?;
    crate::extras::attach_game_ping(&state, &reading).await;
    // Update calibration offsets from the latest estimates we have for each region.
    let latest = state.reports.lock().values().max_by(|a, b| a.started_at.cmp(&b.started_at)).cloned();
    if let Some(report) = latest {
        let mut cal = state.settings.lock().get().calibration;
        for r in &reading.regions {
            let Some(game) = r.ms else { continue };
            if let Some(est) = report.regions.iter().find(|p| p.region_id == r.region_id).and_then(|p| p.estimate.as_ref()).and_then(|e| e.median_ms) {
                cal.insert(r.region_id, (game - est).round());
            }
        }
        let _ = state.settings.lock().patch(serde_json::json!({ "calibration": cal }));
    }
    Ok(())
}

// ------------------------------------------------------------------ history & reports

#[tauri::command]
pub fn history_list(state: State<'_, AppState>, limit: Option<u32>) -> Res<Vec<HistoryItem>> {
    state.history.lock().list(limit.unwrap_or(200))
}

#[tauri::command]
pub fn history_get(state: State<'_, AppState>, id: String) -> Res<CheckReport> {
    state.report(&id)
}

#[tauri::command]
pub fn history_delete(state: State<'_, AppState>, id: String) -> Res<()> {
    state.reports.lock().remove(&id);
    state.history.lock().delete(&id)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltReportOut {
    pdf_path: String,
    text: String,
}

#[tauri::command]
pub async fn report_build(state: State<'_, AppState>, check_ids: Vec<String>, options: ReportOptions) -> Res<BuiltReportOut> {
    let mut reports = Vec::new();
    for id in &check_ids {
        reports.push(state.report(id)?);
    }
    reports.sort_by(|a, b| a.started_at.cmp(&b.started_at));
    let s = state.settings.lock().get();
    let mut opt = options;
    if opt.account_id.is_none() {
        opt.account_id = s.account_id.clone();
    }
    if opt.package_mbps.is_none() {
        opt.package_mbps = s.package_mbps;
    }
    if opt.city.is_none() {
        opt.city = s.city.clone();
    }
    if opt.region_id.is_none() {
        opt.region_id = Some(s.game_region);
    }
    if opt.include_screenshot && opt.screenshot_base64.is_none() {
        use base64::Engine as _;
        if let Some(bytes) = state.extras.last_screenshot.lock().clone() {
            opt.screenshot_base64 = Some(base64::engine::general_purpose::STANDARD.encode(bytes));
        }
    }
    let dir = state.dirs.exports.clone();
    let version = state.app_version.clone();
    let built = tokio::task::spawn_blocking(move || report::build_pdf(&reports, &opt, &dir, &version))
        .await
        .map_err(|e| AppError::new("report", e.to_string()))??;
    Ok(BuiltReportOut { pdf_path: built.pdf_path.to_string_lossy().into_owned(), text: built.text })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareCardOut {
    png_path: String,
}

#[tauri::command]
pub async fn share_card(state: State<'_, AppState>, check_id: String) -> Res<ShareCardOut> {
    let report = state.report(&check_id)?;
    let dir = state.dirs.exports.clone();
    let path = tokio::task::spawn_blocking(move || sharecard::render_card(&report, &dir))
        .await
        .map_err(|e| AppError::new("share-card", e.to_string()))??;
    Ok(ShareCardOut { png_path: path.to_string_lossy().into_owned() })
}

#[tauri::command]
pub fn open_path<R: Runtime>(app: AppHandle<R>, path: String) -> Res<()> {
    use tauri_plugin_opener::OpenerExt;
    let p = std::path::PathBuf::from(&path);
    if !p.exists() {
        return Err(AppError::new("not-found", "That file is no longer there."));
    }
    app.opener().reveal_item_in_dir(&p).map_err(|e| AppError::new("open", e.to_string()))
}

/// Used by extras when a phone test finishes so the next check can include it.
pub fn remember_phone(state: &AppState, r: PhoneTestResult) {
    *state.last_phone.lock() = Some((Instant::now(), r));
}

/// Receives the debug self-test results (only when MR_SELFTEST is set).
#[tauri::command]
pub fn selftest_result(state: State<'_, AppState>, json: String) -> Res<()> {
    if std::env::var("MR_SELFTEST").is_err() {
        return Err(AppError::new("not-available", "Self-test is off."));
    }
    let path = state.dirs.cache.join("selftest.json");
    std::fs::write(&path, &json).map_err(|e| AppError::new("io", e.to_string()))?;
    eprintln!("[matchready] SELFTEST DONE -> {}", path.display());
    Ok(())
}

/// Debug self-test progress line (only when MR_SELFTEST is set).
#[tauri::command]
pub fn selftest_log(msg: String) {
    if std::env::var("MR_SELFTEST").is_ok() {
        eprintln!("[matchready] selftest: {msg}");
    }
}
