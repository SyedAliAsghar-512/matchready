//! Manual probe: `cargo run -p netextra --example probe -- wifi|lan|lan-sweep|apps|ifaces|ocr <png>|phone <mode> [secs]`
//! Prints JSON so results can be checked on a real machine.

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let what = args.first().map(String::as_str).unwrap_or("wifi");
    match what {
        "wifi" => {
            let s = netextra::wifi::get_wifi().await;
            println!("{}", serde_json::to_string_pretty(&s).unwrap_or_default());
            println!("location: {:?}", netextra::wifi::location_status());
        }
        "lan" => {
            // `lan` reads the neighbour table only; `lan-sweep` also touches every /24 address.
            let opts = netextra::lan::LanOptions { sweep: false, ..Default::default() };
            match netextra::lan::get_lan_devices(opts).await {
                Ok(d) => println!("{}", serde_json::to_string_pretty(&d).unwrap_or_default()),
                Err(e) => eprintln!("error: {e}"),
            }
        }
        "lan-sweep" => match netextra::lan::get_lan_devices(Default::default()).await {
            Ok(d) => println!("{}", serde_json::to_string_pretty(&d).unwrap_or_default()),
            Err(e) => eprintln!("error: {e}"),
        },
        "apps" => match netextra::pcapps::get_pc_apps().await {
            Ok(a) => println!("{}", serde_json::to_string_pretty(&a).unwrap_or_default()),
            Err(e) => eprintln!("error: {e}"),
        },
        "ifaces" => match netextra::capture::list_interfaces().await {
            Ok(i) => println!("{}", serde_json::to_string_pretty(&i).unwrap_or_default()),
            Err(e) => eprintln!("error: {e}"),
        },
        "ocr" => {
            let path = args.get(1).map(std::path::PathBuf::from).unwrap_or_default();
            match netextra::ocr::read_image_file(&path).await {
                Ok(r) => println!("{}", serde_json::to_string_pretty(&r).unwrap_or_default()),
                Err(e) => eprintln!("error: {e}"),
            }
        }
        "phone" => {
            use netextra::phone::{PhoneConfig, PhoneEvent, PhoneMode, PhoneServer};
            let mode = args.get(1).and_then(|m| PhoneMode::parse(m)).unwrap_or(PhoneMode::Test);
            let secs: u64 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(10);
            let mut cfg = PhoneConfig::new(mode);
            cfg.test_secs = secs;
            cfg.room_secs = secs;
            cfg.lifetime = std::time::Duration::from_secs(600);
            let (tx, mut rx) = tokio::sync::mpsc::channel(4096);
            let server = match PhoneServer::start(cfg, tx).await {
                Ok(s) => s,
                Err(e) => return eprintln!("error: {e}"),
            };
            let port = server.local_addr().port();
            println!("LAN URL: {}", server.session().url);
            println!("LOCAL URL: http://localhost:{port}/p/{}", server.session().token);
            let mut under_load_done = false;
            while let Some(ev) = rx.recv().await {
                match ev {
                    PhoneEvent::Sample(_) => {}
                    PhoneEvent::Done(r) => {
                        println!(
                            "DONE: device={:?} conn={} median={:?} p95={:?} loss={} added={:?} verdict={:?} underLoad={}",
                            r.device, r.connection, r.to_pc.median_ms, r.to_pc.p95_ms, r.to_pc.loss_pct, r.added_by_wifi_ms, r.verdict,
                            r.under_load.is_some()
                        );
                        if mode == PhoneMode::Test && !under_load_done {
                            under_load_done = true;
                            println!("under load: {:?}", server.run_under_load(Some(5)).await);
                        }
                    }
                    PhoneEvent::Screenshot(b) => println!("SCREENSHOT: {} bytes", b.len()),
                    other => println!("EVENT: {other:?}"),
                }
            }
        }
        other => eprintln!("unknown probe {other}"),
    }
}
