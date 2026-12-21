//! MatchReady desktop app: Tauri shell that connects the React UI to the network engine
//! (crates/netcore) and the platform extras (crates/netextra).

mod commands;
mod extras;
mod history;
mod report;
mod settings;
mod sharecard;
mod state;
mod tray;
#[cfg(test)]
mod ipc_tests;

use state::AppState;
use tauri::Manager;

/// Every command the UI can call (shared by the app and the IPC test).
macro_rules! app_handler {
    () => {
        tauri::generate_handler![
            $crate::commands::get_environment,
            $crate::commands::get_settings,
            $crate::commands::set_settings,
            $crate::commands::delete_my_data,
            $crate::commands::start_check,
            $crate::commands::cancel_check,
            $crate::commands::get_check,
            $crate::commands::ping,
            $crate::commands::trace_route,
            $crate::commands::region_pings,
            $crate::commands::run_bufferbloat,
            $crate::commands::get_network_info,
            $crate::commands::get_router_info,
            $crate::commands::get_busy,
            $crate::commands::speed_test,
            $crate::commands::monitor_start,
            $crate::commands::monitor_stop,
            $crate::commands::show_widget,
            $crate::commands::hide_widget,
            $crate::commands::get_servers,
            $crate::commands::history_list,
            $crate::commands::history_get,
            $crate::commands::history_delete,
            $crate::commands::report_build,
            $crate::commands::share_card,
            $crate::commands::open_path,
            $crate::commands::save_game_reading,
            $crate::extras::get_wifi,
            $crate::extras::request_location,
            $crate::extras::get_lan_devices,
            $crate::extras::get_pc_apps,
            $crate::extras::phone_session_start,
            $crate::extras::phone_session_stop,
            $crate::extras::capture_interfaces,
            $crate::extras::capture_start,
            $crate::extras::capture_stop,
            $crate::extras::capture_import,
            $crate::extras::confirm_regions,
            $crate::extras::my_servers,
            $crate::extras::share_my_servers,
            $crate::extras::ocr_image,
            $crate::extras::read_screen,
            $crate::extras::sharing_start,
            $crate::extras::sharing_stop,
            $crate::commands::selftest_result,
            $crate::commands::selftest_log,
        ]
    };
}
#[allow(unused_imports)] // used by the IPC test module
pub(crate) use app_handler;

/// Backend base URL, baked in at build time (`MR_API_BASE`), with the production default.
pub const API_BASE: &str = match option_env!("MR_API_BASE") {
    Some(v) if !v.is_empty() => v,
    _ => "https://matchready-api.aligee512.workers.dev",
};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::show_main(app);
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .setup(|app| {
            let handle = app.handle().clone();
            let state = AppState::new(&handle)?;
            app.manage(state);
            if let Err(e) = tray::setup_tray(&handle) {
                log::warn!("tray setup failed: {e}");
            }
            match app.get_webview_window("main") {
                Some(w) => {
                    if let Err(e) = w.show() {
                        eprintln!("[matchready] could not show the main window: {e}");
                    }
                    let _ = w.set_focus();
                }
                None => eprintln!("[matchready] main window missing"),
            }
            eprintln!("[matchready] started, api {}", API_BASE);
            if std::env::var("MR_SELFTEST").is_ok() {
                let h = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(8)).await;
                    if let Some(w) = h.get_webview_window("main") {
                        // Keep the page running: macOS pauses pages in windows that aren't on screen.
                        let _ = w.set_visible_on_all_workspaces(true);
                        let _ = w.show();
                        let _ = w.set_focus();
                        let fixture = std::env::var("MR_SELFTEST_IMAGE").unwrap_or_default().replace('\\', "/");
                        let js = include_str!("selftest.js").replace("__FIXTURE__", &fixture);
                        eprintln!("[matchready] selftest starting");
                        if let Err(e) = w.eval(&js) {
                            eprintln!("[matchready] selftest could not start: {e}");
                        }
                    }
                });
            }
            state::spawn_background_tasks(handle);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let to_tray = window
                    .app_handle()
                    .try_state::<AppState>()
                    .map(|s| s.settings.lock().get().minimize_to_tray)
                    .unwrap_or(false);
                if to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(app_handler!())
        .run(tauri::generate_context!())
        .expect("error while running MatchReady");
}
