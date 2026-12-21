//! Analyse a capture file from disk (debug helper):
//!   cargo run -p netextra --example analyze_file -- <file.pcap> [match|server-list] [city]
use mrtypes::ConnectionSetup;
use netextra::capture::{analyze_bytes, AnalyzeOptions, CaptureMode};

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let path = args.get(1).expect("usage: analyze_file <file.pcap> [match|server-list] [city]");
    let mode = if args.get(2).map(|s| s.as_str()) == Some("server-list") { CaptureMode::ServerList } else { CaptureMode::Match };
    let city = args.get(3).cloned();
    // optional 4th arg: a file of "ip ms" lines (ping measured from this computer)
    let hints: std::collections::HashMap<std::net::IpAddr, f64> = args
        .get(4)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|t| t.lines().filter_map(|l| { let mut it = l.split_whitespace(); Some((it.next()?.parse().ok()?, it.next()?.parse().ok()?)) }).collect())
        .unwrap_or_default();
    let bytes = std::fs::read(path).expect("read file");
    let packets = netextra::capture::parse_capture(std::io::Cursor::new(bytes.clone())).expect("parse");
    println!("parsed {} packets", packets.len());
    let opts = AnalyzeOptions { user_city: city.as_deref(), rtt_hint: Some(&hints), ..Default::default() };
    let r = analyze_bytes(bytes, mode, ConnectionSetup::UsbMirror, opts).await.expect("analyse");
    println!("{}", serde_json::to_string_pretty(&r).unwrap());
}
