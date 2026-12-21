//! Run a Pre-Match Check and print the JSON report.
//!
//! ```text
//! cargo run -p netcore --example quick                 # quick check (~20 s), no load test
//! cargo run -p netcore --example quick -- --full       # full check with load test (data saver)
//! cargo run -p netcore --example quick -- --region asia --city Lahore
//! ```
//! Env: `MR_API_BASE` (backend URL; works without it), `MR_CITY`, `MR_REGION`.
//! Progress goes to stderr, the report JSON to stdout. Ctrl+C cancels.

use netcore::mrtypes::{CheckKind, CheckOptions, RegionId};
use netcore::{CheckContext, Engine, EngineConfig, EngineEvent};
use tokio_util::sync::CancellationToken;

fn region_from(s: &str) -> Option<RegionId> {
    RegionId::ALL.into_iter().find(|r| r.as_str().eq_ignore_ascii_case(s))
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let arg_value = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let full = args.iter().any(|a| a == "--full");
    let deep = args.iter().any(|a| a == "--deep");
    let city = arg_value("--city").or_else(|| std::env::var("MR_CITY").ok());
    let region = arg_value("--region").or_else(|| std::env::var("MR_REGION").ok()).and_then(|r| region_from(&r)).unwrap_or(RegionId::Me);

    let engine = Engine::new(EngineConfig {
        api_base: std::env::var("MR_API_BASE").unwrap_or_default(),
        cache_dir: std::env::temp_dir().join("matchready-example-cache"),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        user_agent: format!("MatchReady/{}", env!("CARGO_PKG_VERSION")),
    });

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let printer = tokio::spawn(async move {
        while let Some(ev) = rx.recv().await {
            match ev {
                EngineEvent::Progress(p) => eprintln!("[{:>5.1}%] {}", p.pct, p.message),
                EngineEvent::Hop(h) => eprintln!("         hop {:>2} {:<16} {}", h.ttl, h.ip.unwrap_or_else(|| "*".into()), h.label),
                EngineEvent::Sample(_) => {}
            }
        }
    });

    let cancel = CancellationToken::new();
    let c2 = cancel.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            eprintln!("cancelling…");
            c2.cancel();
        }
    });

    let kind = if deep {
        CheckKind::Deep
    } else if full {
        CheckKind::Full
    } else {
        CheckKind::Quick
    };
    let opts = CheckOptions { kind, region_ids: vec![], include_load: full || deep, include_route: true, include_wifi: false, data_saver: true };
    let ctx = CheckContext { city, game_region: region, ..Default::default() };

    let result = engine.run_check(opts, ctx, tx, cancel).await;
    let _ = printer.await;
    match result {
        Ok(report) => match serde_json::to_string_pretty(&report) {
            Ok(json) => println!("{json}"),
            Err(e) => {
                eprintln!("could not serialise report: {e}");
                std::process::exit(1);
            }
        },
        Err(e) => {
            eprintln!("check failed: {e}");
            std::process::exit(1);
        }
    }
}
