//! Shared app state and background tasks (incident notifications, config refresh).

use crate::history::History;
use crate::settings::SettingsStore;
use mrtypes::{AppError, CheckReport, Incident, PhoneTestResult};
use netcore::{Engine, EngineConfig};
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Runtime};
use tokio_util::sync::CancellationToken;

#[allow(dead_code)] // data/cache kept for diagnostics and future exports
pub struct Dirs {
    pub data: PathBuf,
    pub cache: PathBuf,
    pub exports: PathBuf,
}

pub struct MonitorHandle {
    pub cancel: CancellationToken,
    pub task: tauri::async_runtime::JoinHandle<mrtypes::LatencyStats>,
    pub target: String,
}

pub struct AppState {
    pub engine: Engine,
    pub settings: Mutex<SettingsStore>,
    pub history: Mutex<History>,
    pub checks: Mutex<HashMap<String, CancellationToken>>,
    pub reports: Mutex<HashMap<String, CheckReport>>,
    pub monitors: Mutex<HashMap<String, MonitorHandle>>,
    pub last_phone: Mutex<Option<(Instant, PhoneTestResult)>>,
    pub incident: Mutex<Option<Incident>>,
    pub extras: crate::extras::ExtrasState,
    pub dirs: Dirs,
    pub app_version: String,
}

impl AppState {
    pub fn new<R: Runtime>(app: &AppHandle<R>) -> Result<Self, Box<dyn std::error::Error>> {
        let paths = app.path();
        let config_dir = paths.app_config_dir()?;
        let data = paths.app_data_dir()?;
        let cache = paths.app_cache_dir()?;
        let exports = paths
            .download_dir()
            .or_else(|_| paths.document_dir())
            .unwrap_or_else(|_| data.clone())
            .join("MatchReady");
        for d in [&config_dir, &data, &cache] {
            std::fs::create_dir_all(d)?;
        }
        let app_version = app.package_info().version.to_string();
        let engine = Engine::new(EngineConfig {
            api_base: crate::API_BASE.to_string(),
            cache_dir: cache.clone(),
            app_version: app_version.clone(),
            user_agent: format!("MatchReady/{app_version} ({})", netcore::os_name()),
        });
        let history = History::open(&data).map_err(|e| e.message)?;
        Ok(Self {
            engine,
            settings: Mutex::new(SettingsStore::load(&config_dir)),
            history: Mutex::new(history),
            checks: Mutex::new(HashMap::new()),
            reports: Mutex::new(HashMap::new()),
            monitors: Mutex::new(HashMap::new()),
            last_phone: Mutex::new(None),
            incident: Mutex::new(None),
            extras: crate::extras::ExtrasState::default(),
            dirs: Dirs { data, cache, exports },
            app_version,
        })
    }

    /// The phone test result if it is recent enough to belong to this check (30 min).
    pub fn recent_phone(&self) -> Option<PhoneTestResult> {
        self.last_phone
            .lock()
            .as_ref()
            .filter(|(t, _)| t.elapsed() < Duration::from_secs(30 * 60))
            .map(|(_, r)| r.clone())
    }

    pub fn report(&self, id: &str) -> Result<CheckReport, AppError> {
        if let Some(r) = self.reports.lock().get(id) {
            return Ok(r.clone());
        }
        self.history.lock().get(id)
    }
}

/// Every 15 minutes: refresh remote config and incidents; notify on new active incidents.
pub fn spawn_background_tasks<R: Runtime>(app: AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        let mut seen: HashSet<String> = HashSet::new();
        let mut first = true;
        loop {
            if let Some(state) = app.try_state::<AppState>() {
                let _ = state.engine.refresh_config().await;
                if let Ok(resp) = state.engine.api().incidents().await {
                    let settings = state.settings.lock().get();
                    let my_isp = settings.isp_override.clone();
                    let relevant = resp.active.iter().find(|i| {
                        i.status == "active" && (i.isps.is_empty() || my_isp.as_ref().map(|m| i.isps.contains(m)).unwrap_or(true))
                    });
                    *state.incident.lock() = relevant.cloned();
                    for inc in resp.active.iter().filter(|i| i.status == "active") {
                        if seen.insert(inc.id.clone()) && !first && settings.notifications.incidents {
                            use tauri_plugin_notification::NotificationExt;
                            let _ = app.notification().builder().title(&inc.title).body(&inc.detail).show();
                        }
                    }
                    first = false;
                }
            }
            tokio::time::sleep(Duration::from_secs(15 * 60)).await;
        }
    });
}
