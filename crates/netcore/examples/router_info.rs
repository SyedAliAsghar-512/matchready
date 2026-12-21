//! Times the router-info and busy checks (debug helper). Mirrors how the app uses the engine:
//! the engine is created outside the async runtime, then used by several calls in a row.
use netcore::{Engine, EngineConfig};
use std::time::{Duration, Instant};

fn main() {
    let e = Engine::new(EngineConfig {
        api_base: "https://matchready-api.aligee512.workers.dev".into(),
        cache_dir: std::env::temp_dir().join("mr-router-example"),
        app_version: "dev".into(),
        user_agent: "MatchReady/dev".into(),
    });
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    rt.block_on(async move {
        let t = Instant::now();
        let env = tokio::time::timeout(Duration::from_secs(40), e.environment()).await.is_ok();
        println!("environment {env} after {:?}", t.elapsed());
        let t = Instant::now();
        let n = tokio::time::timeout(Duration::from_secs(60), e.network_info()).await.is_ok();
        println!("network_info {n} after {:?}", t.elapsed());
        let t = Instant::now();
        let r = tokio::time::timeout(Duration::from_secs(40), e.router_info()).await;
        println!("router_info after {:?}: {:?}", t.elapsed(), r.map(|x| (x.reachable, x.model)));
        let t = Instant::now();
        let b = tokio::time::timeout(Duration::from_secs(40), e.busy()).await;
        println!("busy after {:?}: {:?}", t.elapsed(), b.map(|x| (x.method, x.busy)));
    });
}
