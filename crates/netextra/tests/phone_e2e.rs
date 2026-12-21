//! End-to-end test of the phone server: a WebSocket client plays the phone (echoes pings),
//! then the caller triggers the under-load phase, uploads a screenshot over HTTP, and checks
//! token protection and shutdown.

use futures_util::{SinkExt, StreamExt};
use mrtypes::Level;
use netextra::phone::{PhoneConfig, PhoneEvent, PhoneMode, PhoneServer};
use std::net::Ipv4Addr;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

async fn http(port: u16, req: Vec<u8>) -> (u16, String) {
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(&req).await.unwrap();
    let mut buf = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut buf)).await;
    let text = String::from_utf8_lossy(&buf).to_string();
    let code = text.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
    (code, text)
}

fn get(path: &str) -> Vec<u8> {
    format!("GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").into_bytes()
}

fn multipart(path: &str, body_file: &[u8]) -> Vec<u8> {
    let boundary = "----mrtestboundary";
    let mut body: Vec<u8> = Vec::new();
    body.extend(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"s.png\"\r\nContent-Type: image/png\r\n\r\n").as_bytes());
    body.extend(body_file);
    body.extend(format!("\r\n--{boundary}--\r\n").as_bytes());
    let mut req = format!(
        "POST {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Type: multipart/form-data; boundary={boundary}\r\nContent-Length: {}\r\n\r\n",
        body.len()
    )
    .into_bytes();
    req.extend(body);
    req
}

async fn next_event(rx: &mut mpsc::Receiver<PhoneEvent>, want: fn(&PhoneEvent) -> bool) -> PhoneEvent {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let ev = tokio::time::timeout_at(deadline, rx.recv()).await.expect("event timeout").expect("channel closed");
        if want(&ev) {
            return ev;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn phone_server_end_to_end() {
    let mut cfg = PhoneConfig::new(PhoneMode::Test);
    cfg.test_secs = 2;
    cfg.test_interval_ms = 100;
    cfg.advertise_ip = Some(Ipv4Addr::LOCALHOST);
    let (tx, mut rx) = mpsc::channel(1024);
    let server = PhoneServer::start(cfg, tx).await.expect("start");
    let session = server.session().clone();
    let port = server.local_addr().port();
    assert!(session.url.starts_with(&format!("http://127.0.0.1:{port}/p/")));
    assert_eq!(session.token.len(), 32);
    assert!(session.qr_svg.contains("<svg"));
    assert!(session.expires_at.ends_with('Z'));

    // page is served with the mode filled in; wrong token is a 404
    let (code, page) = http(port, get(&format!("/p/{}", session.token))).await;
    assert_eq!(code, 200);
    assert!(page.contains("var MODE = \"test\""));
    assert!(page.to_ascii_lowercase().contains("content-security-policy"));
    let (code, _) = http(port, get("/p/00000000000000000000000000000000")).await;
    assert_eq!(code, 404);
    let (code, _) = http(port, get("/")).await;
    assert_eq!(code, 404);

    // the phone
    let ws_url = format!("ws://127.0.0.1:{port}/p/{}/ws", session.token);
    let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url).await.expect("ws connect");
    let hello = ws.next().await.unwrap().unwrap();
    assert!(hello.to_text().unwrap().contains("\"hello\""));
    ws.send(Message::Text(r#"{"type":"hello","model":"SM-A525F","touch":5}"#.into())).await.unwrap();
    match next_event(&mut rx, |e| matches!(e, PhoneEvent::Joined { .. })).await {
        PhoneEvent::Joined { device } => assert_eq!(device, "Phone"),
        _ => unreachable!(),
    }
    ws.send(Message::Text(r#"{"type":"start","connection":"wifi"}"#.into())).await.unwrap();

    // echo task: answer every ping, drop seq 7 to create one loss
    let (mut sink, mut stream) = ws.split();
    let echo = tokio::spawn(async move {
        let mut results = Vec::new();
        while let Some(Ok(msg)) = stream.next().await {
            let Ok(text) = msg.to_text() else { continue };
            let v: serde_json::Value = match serde_json::from_str(text) { Ok(v) => v, Err(_) => continue };
            match v["type"].as_str() {
                Some("ping") => {
                    if v["seq"] == 7 {
                        continue;
                    }
                    let reply = serde_json::json!({"type": "pong", "seq": v["seq"], "t": v["t"]}).to_string();
                    if sink.send(Message::Text(reply.into())).await.is_err() {
                        break;
                    }
                }
                Some("result") => results.push(v.clone()),
                Some("bye") => break,
                _ => {}
            }
        }
        results
    });

    let mut samples = 0;
    let done = loop {
        match next_event(&mut rx, |e| matches!(e, PhoneEvent::Sample(_) | PhoneEvent::Done(_))).await {
            PhoneEvent::Sample(s) => {
                assert_eq!(s.series, "phone");
                samples += 1;
            }
            PhoneEvent::Done(r) => break r,
            _ => unreachable!(),
        }
    };
    assert_eq!(samples, 20, "one sample per ping including the lost one");
    assert_eq!(done.connection, "wifi");
    assert_eq!(done.to_pc.sent, 20);
    assert_eq!(done.to_pc.received, 19);
    assert!((done.to_pc.loss_pct - 5.0).abs() < 0.01);
    assert!(done.to_pc.median_ms.unwrap() < 50.0);
    assert_eq!(done.to_pc.samples[7], None);
    assert!(done.added_by_wifi_ms.is_some());
    assert_eq!(done.verdict, Level::Bad, "5% loss is bad");
    assert!(done.under_load.is_none());

    // caller-triggered under-load phase
    server.run_under_load(Some(5)).await.expect("under load accepted");
    assert_eq!(server.run_under_load(Some(5)).await.unwrap_err().code, "phone-busy");
    let done2 = match next_event(&mut rx, |e| matches!(e, PhoneEvent::Done(_))).await {
        PhoneEvent::Done(r) => r,
        _ => unreachable!(),
    };
    let load = done2.under_load.expect("under load stats");
    assert_eq!(load.sent, 50);
    assert!(load.received >= 49);

    // screenshot upload: a tiny PNG header is enough for the magic check
    let png = [0x89u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4];
    let (code, body) = http(port, multipart(&format!("/p/{}/upload", session.token), &png)).await;
    assert_eq!(code, 200, "{body}");
    match next_event(&mut rx, |e| matches!(e, PhoneEvent::Screenshot(_))).await {
        PhoneEvent::Screenshot(b) => assert_eq!(b, png),
        _ => unreachable!(),
    }
    let (code, _) = http(port, multipart(&format!("/p/{}/upload", session.token), b"<html>not an image")).await;
    assert_eq!(code, 415);
    let (code, _) = http(port, multipart("/p/ffffffffffffffffffffffffffffffff/upload", &png)).await;
    assert_eq!(code, 404);

    // stop: phone gets "bye", caller gets Closed
    server.stop().await;
    match next_event(&mut rx, |e| matches!(e, PhoneEvent::Closed { .. })).await {
        PhoneEvent::Closed { reason } => assert_eq!(reason, "stopped"),
        _ => unreachable!(),
    }
    let results = tokio::time::timeout(Duration::from_secs(5), echo).await.expect("echo ends").unwrap();
    assert_eq!(results.len(), 2);
    assert_eq!(results[0]["phase"], "test");
    assert_eq!(results[1]["phase"], "load");
    assert!(tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_err(), "port closed after stop");
}

#[tokio::test]
async fn under_load_needs_a_phone() {
    let mut cfg = PhoneConfig::new(PhoneMode::SpikeHunter);
    cfg.advertise_ip = Some(Ipv4Addr::LOCALHOST);
    let (tx, _rx) = mpsc::channel(16);
    let server = PhoneServer::start(cfg, tx).await.unwrap();
    assert_eq!(server.run_under_load(None).await.unwrap_err().code, "no-phone");
    server.stop().await;
}

#[tokio::test]
async fn expires_by_itself() {
    let mut cfg = PhoneConfig::new(PhoneMode::UploadScreenshot);
    cfg.advertise_ip = Some(Ipv4Addr::LOCALHOST);
    cfg.lifetime = Duration::from_millis(300);
    let (tx, mut rx) = mpsc::channel(16);
    let _server = PhoneServer::start(cfg, tx).await.unwrap();
    let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await.unwrap().unwrap();
    assert_eq!(ev, PhoneEvent::Closed { reason: "expired".into() });
}
