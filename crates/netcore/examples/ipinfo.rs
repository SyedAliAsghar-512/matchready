//! Look up owners / locations of IPs (debug helper): cargo run -p netcore --example ipinfo -- 1.1.1.1 8.8.8.8
use netcore::{Engine, EngineConfig};

#[tokio::main]
async fn main() {
    let e = Engine::new(EngineConfig {
        api_base: std::env::var("MR_API_BASE").unwrap_or_default(),
        cache_dir: std::env::temp_dir().join("mr-ipinfo-example"),
        app_version: "dev".into(),
        user_agent: "MatchReady/dev".into(),
    });
    let ips: Vec<std::net::IpAddr> = std::env::args().skip(1).filter_map(|a| a.parse().ok()).collect();
    for (ip, m) in e.ip_info(&ips).await {
        println!("{ip:<16} AS{:<7} {:<28} {:?} {:?}", m.asn.unwrap_or(0), m.owner.unwrap_or_default(), m.city, m.country);
    }
}
