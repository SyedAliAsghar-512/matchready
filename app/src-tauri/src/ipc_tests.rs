//! End-to-end test of every command through Tauri's real IPC layer (argument names, JSON
//! shapes, error format) against the real network. Run with:
//!   cargo test -p matchready ipc_tests -- --ignored --nocapture --test-threads=1

use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::{Manager, WebviewWindow};

fn call(w: &WebviewWindow<MockRuntime>, cmd: &str, body: Value) -> Result<Value, Value> {
    let req = InvokeRequest {
        cmd: cmd.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" }.parse().unwrap(),
        body: InvokeBody::Json(body),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.to_string(),
    };
    get_ipc_response(w, req).map(|b| b.deserialize::<Value>().unwrap_or(Value::Null))
}

fn ok(w: &WebviewWindow<MockRuntime>, cmd: &str, body: Value) -> Value {
    let t = Instant::now();
    let r = call(w, cmd, body);
    let ms = t.elapsed().as_millis();
    match r {
        Ok(v) => {
            let s = v.to_string();
            println!("OK   {cmd:<20} {ms:>6} ms  {}", &s[..s.len().min(140)]);
            v
        }
        Err(e) => panic!("{cmd} failed after {ms} ms: {e}"),
    }
}

#[test]
#[ignore = "uses the real network and backend"]
fn every_command_through_ipc() {
    let app = mock_builder()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(crate::app_handler!())
        .build(mock_context(noop_assets()))
        .expect("mock app");
    app.manage(crate::state::AppState::new(app.handle()).expect("app state"));
    let w = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().expect("webview");

    let env = ok(&w, "get_environment", json!({}));
    assert!(env["os"].is_string() && env["link"].is_object());
    ok(&w, "get_settings", json!({}));
    let s = ok(&w, "set_settings", json!({ "patch": { "city": "Lahore", "gameRegion": "me" } }));
    assert_eq!(s["city"], "Lahore");
    let bad = call(&w, "set_settings", json!({ "patch": { "gameRegion": "mars" } }));
    assert!(bad.is_err(), "invalid settings must be rejected");
    println!("OK   set_settings rejects bad input: {}", bad.unwrap_err());

    let net = ok(&w, "get_network_info", json!({}));
    assert!(net["nat"].is_object() && net["isp"]["brand"].is_string());
    ok(&w, "get_router_info", json!({}));
    ok(&w, "get_busy", json!({}));
    let wifi = ok(&w, "get_wifi", json!({}));
    assert!(wifi.get("neighbors").is_some());
    ok(&w, "get_lan_devices", json!({}));
    ok(&w, "get_pc_apps", json!({}));
    let p = ok(&w, "ping", json!({ "target": "1.1.1.1", "count": 10, "intervalMs": 50 }));
    assert!(p["received"].as_u64().unwrap_or(0) > 0, "1.1.1.1 should answer");
    let tr = ok(&w, "trace_route", json!({ "target": "1.1.1.1" }));
    assert!(tr["hops"].as_array().map(|h| !h.is_empty()).unwrap_or(false));
    let rp = ok(&w, "region_pings", json!({ "regionIds": ["me", "asia"] }));
    assert_eq!(rp.as_array().unwrap().len(), 2);
    ok(&w, "get_servers", json!({}));
    ok(&w, "capture_interfaces", json!({}));

    let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/../../crates/netextra/tests/fixtures/server_list_low.png");
    let reading = ok(&w, "ocr_image", json!({ "path": fixture }));
    let found = reading["regions"].as_array().unwrap().iter().filter(|r| r["ms"].is_number()).count();
    assert!(found >= 3, "OCR should read at least 3 regions, got {reading}");
    ok(&w, "save_game_reading", json!({ "reading": reading }));

    let phone = ok(&w, "phone_session_start", json!({ "mode": "test" }));
    assert!(phone["url"].as_str().unwrap().starts_with("http://"));
    assert!(phone["qrSvg"].as_str().unwrap().contains("<svg"));
    ok(&w, "phone_session_stop", json!({}));

    let m = ok(&w, "monitor_start", json!({ "targetIp": "1.1.1.1", "label": "Cloudflare" }));
    std::thread::sleep(Duration::from_secs(4));
    let mr = ok(&w, "monitor_stop", json!({ "monitorId": m["monitorId"] }));
    assert!(mr["stats"]["sent"].as_u64().unwrap_or(0) >= 2);

    let sp = ok(&w, "speed_test", json!({ "seconds": 3, "direction": "down" }));
    assert!(sp["mbps"].as_f64().unwrap_or(0.0) > 0.0);
    let bb = ok(&w, "run_bufferbloat", json!({ "dataSaver": true }));
    assert!(bb["grade"].is_string());

    let started = ok(&w, "start_check", json!({ "options": { "kind": "quick", "regionIds": ["me", "asia"], "includeLoad": false, "includeRoute": true, "includeWifi": true, "dataSaver": true } }));
    let id = started["checkId"].as_str().unwrap().to_string();
    let t0 = Instant::now();
    let report = loop {
        if let Ok(r) = call(&w, "get_check", json!({ "checkId": id })) {
            break r;
        }
        assert!(t0.elapsed() < Duration::from_secs(150), "check did not finish in time");
        std::thread::sleep(Duration::from_secs(2));
    };
    println!(
        "OK   check finished in {:?}: score {} ({}), issues {:?}",
        t0.elapsed(),
        report["score"],
        report["verdict"],
        report["issues"].as_array().unwrap().iter().map(|i| i["id"].as_str().unwrap_or("")).collect::<Vec<_>>()
    );
    assert!(report["score"].as_f64().is_some());

    let list = ok(&w, "history_list", json!({ "limit": 5 }));
    assert!(list.as_array().unwrap().iter().any(|i| i["id"] == id));
    ok(&w, "history_get", json!({ "id": id }));
    let built = ok(&w, "report_build", json!({ "checkIds": [id], "options": { "hideIps": true, "includeScreenshot": true, "request": "Please check the route to the Middle East." } }));
    let pdf = built["pdfPath"].as_str().unwrap().to_string();
    assert!(std::fs::read(&pdf).unwrap().starts_with(b"%PDF"));
    assert!(built["text"].as_str().unwrap().contains("Internet quality report"));
    let card = ok(&w, "share_card", json!({ "checkId": id }));
    let png = card["pngPath"].as_str().unwrap().to_string();
    assert!(std::path::Path::new(&png).exists());
    let _ = std::fs::remove_file(&pdf);
    let _ = std::fs::remove_file(&png);
    ok(&w, "history_delete", json!({ "id": id }));

    let missing = call(&w, "get_check", json!({ "checkId": "does-not-exist" }));
    let err = missing.expect_err("unknown check must be an error");
    assert!(err["code"].is_string() && err["message"].is_string(), "errors must be {{code, message}}: {err}");
    println!("OK   errors are {{code, message}}: {err}");
}
