//! Tray / menu-bar icon and the floating always-on-top ping widget window.

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};

pub const WIDGET_LABEL: &str = "widget";

pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

pub fn setup_tray<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open MatchReady", true, None::<&str>)?;
    let quick = MenuItem::with_id(app, "quick", "Run a quick check", true, None::<&str>)?;
    let widget = MenuItem::with_id(app, "widget", "Show ping widget", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quick, &widget, &sep, &quit])?;

    if let Some(tray) = app.tray_by_id("main-tray") {
        tray.set_menu(Some(menu))?;
        tray.on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "quick" => {
                show_main(app);
                let _ = app.emit("tray://quick-check", ());
            }
            "widget" => {
                let _ = toggle_widget(app, true);
            }
            "quit" => app.exit(0),
            _ => {}
        });
        tray.on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main(tray.app_handle());
            }
        });
    }
    Ok(())
}

/// Show or hide the compact always-on-top ping widget.
pub fn toggle_widget<R: Runtime>(app: &AppHandle<R>, show: bool) -> tauri::Result<()> {
    if let Some(w) = app.get_webview_window(WIDGET_LABEL) {
        if show {
            w.show()?;
            w.set_focus()?;
        } else {
            w.hide()?;
        }
        return Ok(());
    }
    if !show {
        return Ok(());
    }
    let w = WebviewWindowBuilder::new(app, WIDGET_LABEL, WebviewUrl::App("index.html#/widget".into()))
        .title("MatchReady ping")
        .inner_size(232.0, 72.0)
        .min_inner_size(200.0, 64.0)
        .resizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible_on_all_workspaces(true)
        .shadow(true)
        .background_color(tauri::window::Color(13, 15, 20, 255))
        .build()?;
    // place it near the top-right corner of the main screen
    if let Ok(Some(monitor)) = w.current_monitor() {
        let size = monitor.size();
        let scale = monitor.scale_factor();
        let x = (size.width as f64 / scale) - 232.0 - 24.0;
        let _ = w.set_position(tauri::LogicalPosition::new(x.max(0.0), 48.0));
    }
    Ok(())
}
