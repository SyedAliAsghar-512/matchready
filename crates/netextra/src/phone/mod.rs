//! Local phone-test server.
//!
//! The PC shows a QR code; the phone opens `http://<pc-lan-ip>:<random-port>/p/<token>` on the
//! same Wi-Fi. The page connects a WebSocket back to the PC; the PC sends `{type:"ping",seq,t}`
//! every 200 ms for 45 s (test / room) or every 100 ms for 2–5 min (spike hunter), the phone
//! echoes each one immediately, and the round-trip time is measured **on the PC** (phone clocks
//! are never trusted). An optional "under load" phase can be triggered by the caller while it
//! loads the internet connection. The page can also upload a screenshot of the in-game server
//! list (multipart POST, token-checked, max 15 MB) which is handed to the caller.
//!
//! Safety / privacy:
//! * one random 128-bit token in the URL path; every route checks it (constant-time);
//! * binds `0.0.0.0` on a random port, shuts itself down after 15 minutes (configurable);
//! * the page is one self-contained file (no external requests, no cookies, no storage of
//!   personal data); nothing is sent anywhere except back to this PC.
//!
//! On Windows the first start may show a Windows Defender Firewall prompt for private
//! networks; the phone cannot connect until it is allowed.

pub mod stats;
pub mod ua;

use crate::util::{ct_eq, default_route_ipv4, iso_utc, random_hex};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Multipart, Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use mrtypes::{AppError, LatencyStats, Level, LiveSample, PhoneSession, PhoneTestResult, ProbeMethod};
use serde_json::json;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Instant;

pub use stats::{basic_stats, phone_verdict, DEFAULT_WIRED_BASELINE_MS};
pub use ua::device_label;

/// The phone page (dark, self-contained). `__MR_MODE__` is replaced when served.
pub const PAGE_HTML: &str = include_str!("../../assets/phone.html");
/// Largest screenshot accepted from the phone.
pub const MAX_UPLOAD_BYTES: usize = 15 * 1024 * 1024;
/// Largest traffic recording accepted from the phone.
pub const MAX_CAPTURE_BYTES: usize = 80 * 1024 * 1024;
/// A ping without an echo after this long counts as lost.
const LOSS_TIMEOUT: Duration = Duration::from_millis(1000);

/// What the phone page is opened for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PhoneMode {
    /// 45 s ping loop at 5 Hz.
    Test,
    /// 2–5 min ping loop at 10 Hz to catch periodic spikes.
    SpikeHunter,
    /// Named-spot tests ("Bedroom", "Lounge") to rank rooms.
    Room,
    /// Only the screenshot upload.
    UploadScreenshot,
    /// Only the capture-file upload (PCAPdroid recording from an Android phone).
    UploadCapture,
}

impl PhoneMode {
    /// Wire name (`"test"`, `"spike-hunter"`, `"room"`, `"upload-screenshot"`).
    pub fn as_str(&self) -> &'static str {
        match self {
            PhoneMode::Test => "test",
            PhoneMode::SpikeHunter => "spike-hunter",
            PhoneMode::Room => "room",
            PhoneMode::UploadScreenshot => "upload-screenshot",
            PhoneMode::UploadCapture => "upload-capture",
        }
    }
    /// Parse a wire name.
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "test" => Some(PhoneMode::Test),
            "spike-hunter" => Some(PhoneMode::SpikeHunter),
            "room" => Some(PhoneMode::Room),
            "upload-screenshot" => Some(PhoneMode::UploadScreenshot),
            "upload-capture" => Some(PhoneMode::UploadCapture),
            _ => None,
        }
    }
}

/// Caller-supplied statistics builder: `(samples, target, label) -> LatencyStats`
/// (normally netcore's). `None` samples are losses.
pub type StatsBuilder = Arc<dyn Fn(Vec<Option<f64>>, &str, &str) -> LatencyStats + Send + Sync>;

/// Phone server settings. Start from [`PhoneConfig::new`].
#[derive(Clone)]
pub struct PhoneConfig {
    /// Page mode.
    pub mode: PhoneMode,
    /// Normal test length (default 45 s) and ping interval (default 200 ms).
    pub test_secs: u64,
    /// Ping interval for test / room / under-load phases.
    pub test_interval_ms: u64,
    /// Spike hunter length (default 180 s, clamped to 120–300 s) and interval (100 ms).
    pub spike_secs: u64,
    /// Ping interval for the spike hunter.
    pub spike_interval_ms: u64,
    /// Room tester length per spot (default 20 s).
    pub room_secs: u64,
    /// Default under-load length (default 30 s).
    pub under_load_secs: u64,
    /// Server lifetime (default 15 minutes).
    pub lifetime: Duration,
    /// Measured wired baseline for "added by Wi-Fi" (default [`DEFAULT_WIRED_BASELINE_MS`]).
    pub wired_baseline_ms: Option<f64>,
    /// Statistics builder; `None` uses [`basic_stats`].
    pub stats: Option<StatsBuilder>,
    /// Address to bind (default 0.0.0.0).
    pub bind_ip: IpAddr,
    /// Port (0 = random).
    pub port: u16,
    /// IP to put in the URL (default: LAN IP of the default-route interface).
    pub advertise_ip: Option<Ipv4Addr>,
}

impl PhoneConfig {
    /// Defaults for a mode.
    pub fn new(mode: PhoneMode) -> Self {
        Self {
            mode,
            test_secs: 45,
            test_interval_ms: 200,
            spike_secs: 180,
            spike_interval_ms: 100,
            room_secs: 20,
            under_load_secs: 30,
            lifetime: Duration::from_secs(15 * 60),
            wired_baseline_ms: None,
            stats: None,
            bind_ip: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            port: 0,
            advertise_ip: None,
        }
    }
}

impl std::fmt::Debug for PhoneConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PhoneConfig")
            .field("mode", &self.mode)
            .field("test_secs", &self.test_secs)
            .field("spike_secs", &self.spike_secs)
            .field("lifetime", &self.lifetime)
            .field("custom_stats", &self.stats.is_some())
            .finish()
    }
}

/// Events sent to the caller (the Tauri layer forwards them as `phone://…` events).
/// `Done` is large but rare (a few per session), so it is not boxed.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq)]
pub enum PhoneEvent {
    /// A phone opened the page ("iPhone", "Android phone (SM-A525F)").
    Joined {
        /// Device label.
        device: String,
    },
    /// One RTT sample (`series`: "phone", "phone-spike", "phone-room", "phone-load").
    Sample(LiveSample),
    /// A phase finished; the result is cumulative for this phone.
    Done(PhoneTestResult),
    /// A screenshot uploaded from the phone (PNG / JPEG / HEIC / WebP bytes).
    Screenshot(Vec<u8>),
    /// A traffic recording uploaded from the phone (pcap / pcapng), with what it contains:
    /// `"match"` or `"server-list"`.
    CaptureFile {
        /// File bytes.
        bytes: Vec<u8>,
        /// "match" | "server-list".
        mode: String,
    },
    /// The server stopped (`"expired"`, `"stopped"` or `"server-error"`).
    Closed {
        /// Why it stopped.
        reason: String,
    },
}

enum SessionCmd {
    UnderLoad { secs: u64, reply: oneshot::Sender<Result<(), AppError>> },
}

struct Shared {
    token: String,
    cfg: PhoneConfig,
    events: mpsc::Sender<PhoneEvent>,
    current: Mutex<Option<mpsc::Sender<SessionCmd>>>,
    shutdown: watch::Receiver<bool>,
}

impl Shared {
    async fn emit(&self, ev: PhoneEvent) {
        let _ = tokio::time::timeout(Duration::from_secs(2), self.events.send(ev)).await;
    }
}

/// A running phone server. Dropping it without [`PhoneServer::stop`] still shuts it down
/// (the stop channel closes).
pub struct PhoneServer {
    session: PhoneSession,
    addr: SocketAddr,
    shared: Arc<Shared>,
    stop_tx: Option<oneshot::Sender<()>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

/// Render `text` as a QR code SVG (black on white, quiet zone included).
pub fn qr_svg(text: &str) -> Result<String, AppError> {
    let code = qrcode::QrCode::new(text.as_bytes())
        .map_err(|e| AppError::new("qr-failed", format!("Could not make the QR code: {e}")))?;
    Ok(code
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(240, 240)
        .dark_color(qrcode::render::svg::Color("#000000"))
        .light_color(qrcode::render::svg::Color("#ffffff"))
        .quiet_zone(true)
        .build())
}

impl PhoneServer {
    /// Start the server and return the session (URL, QR SVG, token, expiry, LAN IP).
    pub async fn start(cfg: PhoneConfig, events: mpsc::Sender<PhoneEvent>) -> Result<PhoneServer, AppError> {
        let lan_ip = cfg.advertise_ip.or_else(default_route_ipv4).ok_or_else(|| {
            AppError::new("no-network", "This PC is not connected to a network, so the phone cannot reach it.")
        })?;
        let token = random_hex(16)?;
        let listener = tokio::net::TcpListener::bind((cfg.bind_ip, cfg.port))
            .await
            .map_err(|e| AppError::new("bind-failed", format!("Could not open the phone test port: {e}")))?;
        let addr = listener
            .local_addr()
            .map_err(|e| AppError::new("bind-failed", format!("Could not read the phone test port: {e}")))?;
        let url = format!("http://{lan_ip}:{}/p/{token}", addr.port());
        let session = PhoneSession {
            qr_svg: qr_svg(&url)?,
            url,
            token: token.clone(),
            expires_at: iso_utc(SystemTime::now() + cfg.lifetime),
            local_ip: lan_ip.to_string(),
        };
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let lifetime = cfg.lifetime;
        let shared = Arc::new(Shared { token, cfg, events, current: Mutex::new(None), shutdown: shutdown_rx.clone() });
        let app = router(shared.clone());
        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        let sh = shared.clone();
        let task = tokio::spawn(async move {
            let mut srx = shutdown_rx;
            let server = axum::serve(listener, app).with_graceful_shutdown(async move {
                let _ = srx.wait_for(|v| *v).await;
            });
            let server_fut = std::future::IntoFuture::into_future(server);
            tokio::pin!(server_fut);
            let reason = tokio::select! {
                _ = tokio::time::sleep(lifetime) => "expired",
                _ = stop_rx => "stopped",
                res = &mut server_fut => {
                    if let Err(e) = res { log::warn!("phone server error: {e}"); }
                    "server-error"
                }
            };
            let _ = shutdown_tx.send(true);
            if reason != "server-error" {
                let _ = tokio::time::timeout(Duration::from_secs(3), &mut server_fut).await;
            }
            sh.emit(PhoneEvent::Closed { reason: reason.to_string() }).await;
        });
        Ok(PhoneServer { session, addr, shared, stop_tx: Some(stop_tx), task: Some(task) })
    }

    /// Session info for the UI (`PhoneSession`).
    pub fn session(&self) -> &PhoneSession {
        &self.session
    }

    /// The bound socket address (port is random).
    pub fn local_addr(&self) -> SocketAddr {
        self.addr
    }

    /// Ask the connected phone to run the "under load" phase now (the caller loads the
    /// connection meanwhile). Requires a finished normal test; the result arrives as
    /// [`PhoneEvent::Done`] with `under_load` filled.
    pub async fn run_under_load(&self, secs: Option<u64>) -> Result<(), AppError> {
        let tx = self
            .shared
            .current
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .ok_or_else(|| AppError::new("no-phone", "No phone is connected."))?;
        let (reply, rx) = oneshot::channel();
        let secs = secs.unwrap_or(self.shared.cfg.under_load_secs).clamp(5, 120);
        tx.send(SessionCmd::UnderLoad { secs, reply })
            .await
            .map_err(|_| AppError::new("no-phone", "No phone is connected."))?;
        rx.await.map_err(|_| AppError::new("no-phone", "The phone disconnected."))?
    }

    /// Stop the server (also closes phone connections).
    pub async fn stop(mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
        if let Some(task) = self.task.take() {
            let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
        }
    }
}

impl Drop for PhoneServer {
    fn drop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
    }
}

fn router(shared: Arc<Shared>) -> Router {
    Router::new()
        .route("/p/{token}", get(page))
        .route("/p/{token}/ws", get(ws_handler))
        .route("/p/{token}/upload", post(upload).layer(DefaultBodyLimit::max(MAX_CAPTURE_BYTES + 64 * 1024)))
        .fallback(not_found)
        .with_state(shared)
}

fn security_headers(resp: &mut Response) {
    let h = resp.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
}

async fn not_found() -> Response {
    let mut r = (
        StatusCode::NOT_FOUND,
        [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
        "This link has expired. Scan the new QR code on your PC.",
    )
        .into_response();
    security_headers(&mut r);
    r
}

fn json_response(status: StatusCode, v: serde_json::Value) -> Response {
    let mut r = (status, [(header::CONTENT_TYPE, "application/json")], v.to_string()).into_response();
    security_headers(&mut r);
    r
}

async fn page(State(sh): State<Arc<Shared>>, Path(token): Path<String>) -> Response {
    if !ct_eq(&token, &sh.token) {
        return not_found().await;
    }
    let html = PAGE_HTML.replace("__MR_MODE__", sh.cfg.mode.as_str());
    let mut r = ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], html).into_response();
    security_headers(&mut r);
    r.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; base-uri 'none'; form-action 'self'",
        ),
    );
    r
}

async fn ws_handler(State(sh): State<Arc<Shared>>, Path(token): Path<String>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    if !ct_eq(&token, &sh.token) {
        return not_found().await;
    }
    let ua = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    ws.max_message_size(64 * 1024).on_upgrade(move |socket| session_loop(socket, sh, ua))
}

/// Recognise the picture formats the phone may send.
pub fn image_kind(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("png")
    } else if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpeg")
    } else if b.len() >= 12 && &b[4..8] == b"ftyp" && [&b"heic"[..], b"heix", b"hevc", b"mif1", b"msf1", b"heim"].contains(&&b[8..12]) {
        Some("heic")
    } else if b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

async fn upload(State(sh): State<Arc<Shared>>, Path(token): Path<String>, mut mp: Multipart) -> Response {
    if !ct_eq(&token, &sh.token) {
        return not_found().await;
    }
    let mut file: Option<Vec<u8>> = None;
    let mut kind = String::from("match");
    loop {
        let field = match mp.next_field().await {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(e) => {
                let too_big = e.status() == StatusCode::PAYLOAD_TOO_LARGE;
                return json_response(
                    if too_big { StatusCode::PAYLOAD_TOO_LARGE } else { StatusCode::BAD_REQUEST },
                    json!({"ok": false, "error": if too_big { "too-large" } else { "bad-upload" }}),
                );
            }
        };
        if field.name() == Some("kind") {
            if let Ok(t) = field.text().await {
                if t == "server-list" || t == "match" {
                    kind = t;
                }
            }
            continue;
        }
        if field.name() != Some("file") && field.file_name().is_none() {
            continue;
        }
        match field.bytes().await {
            Ok(b) => file = Some(b.to_vec()),
            Err(e) => {
                let too_big = e.status() == StatusCode::PAYLOAD_TOO_LARGE;
                return json_response(
                    if too_big { StatusCode::PAYLOAD_TOO_LARGE } else { StatusCode::BAD_REQUEST },
                    json!({"ok": false, "error": if too_big { "too-large" } else { "bad-upload" }}),
                );
            }
        }
    }
    let Some(bytes) = file else {
        return json_response(StatusCode::BAD_REQUEST, json!({"ok": false, "error": "no-file"}));
    };
    if image_kind(&bytes).is_some() {
        if bytes.len() > MAX_UPLOAD_BYTES {
            return json_response(StatusCode::PAYLOAD_TOO_LARGE, json!({"ok": false, "error": "too-large"}));
        }
        sh.emit(PhoneEvent::Screenshot(bytes)).await;
        return json_response(StatusCode::OK, json!({"ok": true, "kind": "image"}));
    }
    if crate::capture::capture_kind(&bytes).is_some() {
        if bytes.len() > MAX_CAPTURE_BYTES {
            return json_response(StatusCode::PAYLOAD_TOO_LARGE, json!({"ok": false, "error": "too-large"}));
        }
        sh.emit(PhoneEvent::CaptureFile { bytes, mode: kind }).await;
        return json_response(StatusCode::OK, json!({"ok": true, "kind": "capture"}));
    }
    json_response(StatusCode::UNSUPPORTED_MEDIA_TYPE, json!({"ok": false, "error": "not-an-image"}))
}


#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PhaseKind {
    Test,
    Spike,
    Room,
    Load,
}

impl PhaseKind {
    fn series(&self) -> &'static str {
        match self {
            PhaseKind::Test => "phone",
            PhaseKind::Spike => "phone-spike",
            PhaseKind::Room => "phone-room",
            PhaseKind::Load => "phone-load",
        }
    }
    fn wire(&self) -> &'static str {
        match self {
            PhaseKind::Test => "test",
            PhaseKind::Spike => "spike-hunter",
            PhaseKind::Room => "room",
            PhaseKind::Load => "load",
        }
    }
}

struct Phase {
    kind: PhaseKind,
    interval: Duration,
    total: u32,
    started: Instant,
    started_wall: SystemTime,
    next_seq: u32,
    sent_at: Vec<Option<Instant>>,
    rtts: Vec<Option<f64>>,
    resolved: Vec<bool>,
}

impl Phase {
    fn new(kind: PhaseKind, secs: u64, interval_ms: u64) -> Self {
        let interval_ms = interval_ms.max(20);
        let total = ((secs.max(1) * 1000) / interval_ms).max(1) as u32;
        Phase {
            kind,
            interval: Duration::from_millis(interval_ms),
            total,
            started: Instant::now(),
            started_wall: SystemTime::now(),
            next_seq: 0,
            sent_at: vec![None; total as usize],
            rtts: vec![None; total as usize],
            resolved: vec![false; total as usize],
        }
    }
    fn next_ping_at(&self) -> Option<Instant> {
        (self.next_seq < self.total).then(|| self.started + self.interval * self.next_seq)
    }
    fn oldest_unresolved(&self) -> Option<Instant> {
        (0..self.next_seq as usize)
            .filter(|&i| !self.resolved[i])
            .filter_map(|i| self.sent_at[i])
            .min()
    }
    fn next_wake(&self) -> Option<Instant> {
        let a = self.next_ping_at();
        let b = self.oldest_unresolved().map(|t| t + LOSS_TIMEOUT);
        match (a, b) {
            (Some(x), Some(y)) => Some(x.min(y)),
            (x, y) => x.or(y),
        }
    }
    fn finished(&self) -> bool {
        self.next_seq >= self.total && self.resolved.iter().all(|r| *r)
    }
    fn t_ms(&self, at: Instant) -> u64 {
        at.saturating_duration_since(self.started).as_millis() as u64
    }
}

#[derive(Default)]
struct PhoneState {
    device: String,
    joined: bool,
    connection: String,
    room: Option<String>,
    to_pc: Option<LatencyStats>,
    spike: Option<LatencyStats>,
    under_load: Option<LatencyStats>,
    rooms_tested: u32,
}

async fn send_json(socket: &mut WebSocket, v: serde_json::Value) -> bool {
    socket.send(Message::Text(v.to_string().into())).await.is_ok()
}

async fn session_loop(mut socket: WebSocket, sh: Arc<Shared>, ua: String) {
    let (cmd_tx, mut cmd_rx) = mpsc::channel::<SessionCmd>(4);
    if let Ok(mut g) = sh.current.lock() {
        *g = Some(cmd_tx.clone());
    }
    let mut shutdown = sh.shutdown.clone();
    let mut st = PhoneState { device: device_label(&ua, None, None), connection: "wifi".into(), ..Default::default() };
    let mut phase: Option<Phase> = None;
    let cfg = sh.cfg.clone();
    let _ = send_json(
        &mut socket,
        json!({"type": "hello", "mode": cfg.mode.as_str(), "testSecs": cfg.test_secs, "spikeSecs": cfg.spike_secs.clamp(120, 300), "roomSecs": cfg.room_secs}),
    )
    .await;

    loop {
        let wake = phase.as_ref().and_then(|p| p.next_wake());
        tokio::select! {
            msg = socket.recv() => {
                let text = match msg {
                    Some(Ok(Message::Text(t))) => t.as_str().to_string(),
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => continue,
                };
                let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
                match v.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                    "pong" => {
                        let Some(p) = phase.as_mut() else { continue };
                        let Some(seq) = v.get("seq").and_then(|s| s.as_u64()) else { continue };
                        let i = seq as usize;
                        if i >= p.total as usize || p.resolved[i] { continue; }
                        let Some(sent) = p.sent_at[i] else { continue };
                        let now = Instant::now();
                        let rtt = (now - sent).as_secs_f64() * 1000.0;
                        let rtt = (rtt * 100.0).round() / 100.0;
                        p.rtts[i] = Some(rtt);
                        p.resolved[i] = true;
                        let _ = sh.events.try_send(PhoneEvent::Sample(LiveSample { series: p.kind.series().into(), t: p.t_ms(sent), rtt_ms: Some(rtt) }));
                        let _ = send_json(&mut socket, json!({"type": "rtt", "seq": seq, "ms": rtt})).await;
                        if p.finished() {
                            if let Some(done) = phase.take() { finish_phase(&mut socket, &sh, &mut st, done).await; }
                        }
                    }
                    "hello" => {
                        let model = v.get("model").and_then(|m| m.as_str());
                        let touch = v.get("touch").and_then(|m| m.as_u64()).map(|t| t as u32);
                        st.device = device_label(&ua, model, touch);
                        if !st.joined {
                            st.joined = true;
                            sh.emit(PhoneEvent::Joined { device: st.device.clone() }).await;
                        }
                    }
                    "start" => {
                        if phase.is_some() {
                            let _ = send_json(&mut socket, json!({"type": "busy"})).await;
                            continue;
                        }
                        if let Some(c) = v.get("connection").and_then(|c| c.as_str()) {
                            st.connection = if c == "ethernet" { "ethernet".into() } else { "wifi".into() };
                        }
                        if !st.joined {
                            st.joined = true;
                            sh.emit(PhoneEvent::Joined { device: st.device.clone() }).await;
                        }
                        let requested = v.get("phase").and_then(|p| p.as_str()).and_then(PhoneMode::parse).unwrap_or(cfg.mode);
                        let (kind, secs, interval) = match requested {
                            PhoneMode::Test => (PhaseKind::Test, cfg.test_secs, cfg.test_interval_ms),
                            PhoneMode::SpikeHunter => (PhaseKind::Spike, cfg.spike_secs.clamp(120, 300), cfg.spike_interval_ms),
                            PhoneMode::Room => (PhaseKind::Room, cfg.room_secs, cfg.test_interval_ms),
                            PhoneMode::UploadScreenshot | PhoneMode::UploadCapture => {
                                let _ = send_json(&mut socket, json!({"type": "error", "error": "upload-only"})).await;
                                continue;
                            }
                        };
                        if kind == PhaseKind::Room {
                            st.rooms_tested += 1;
                            let name: String = v.get("room").and_then(|r| r.as_str()).unwrap_or("").trim().chars().take(40).collect();
                            st.room = Some(if name.is_empty() { format!("Spot {}", st.rooms_tested) } else { name });
                        }
                        let p = Phase::new(kind, secs, interval);
                        let _ = send_json(&mut socket, json!({"type": "phase", "phase": kind.wire(), "seconds": secs, "intervalMs": interval, "total": p.total, "room": st.room})).await;
                        phase = Some(p);
                    }
                    "stop" if phase.is_some() => {
                        phase = None;
                        let _ = send_json(&mut socket, json!({"type": "cancelled"})).await;
                    }
                    _ => {}
                }
            }
            _ = async { if let Some(w) = wake { tokio::time::sleep_until(w).await } else { std::future::pending::<()>().await } } => {
                let Some(p) = phase.as_mut() else { continue };
                let now = Instant::now();
                // time out old pings
                for i in 0..p.next_seq as usize {
                    if !p.resolved[i] && p.sent_at[i].is_some_and(|s| now.saturating_duration_since(s) >= LOSS_TIMEOUT) {
                        p.resolved[i] = true;
                        let t = p.sent_at[i].map(|s| p.t_ms(s)).unwrap_or(0);
                        let _ = sh.events.try_send(PhoneEvent::Sample(LiveSample { series: p.kind.series().into(), t, rtt_ms: None }));
                    }
                }
                // send due ping
                if let Some(at) = p.next_ping_at() {
                    if now >= at {
                        let seq = p.next_seq;
                        let t = p.t_ms(now);
                        p.sent_at[seq as usize] = Some(Instant::now());
                        p.next_seq += 1;
                        if !send_json(&mut socket, json!({"type": "ping", "seq": seq, "t": t})).await {
                            break;
                        }
                    }
                }
                if p.finished() {
                    if let Some(done) = phase.take() { finish_phase(&mut socket, &sh, &mut st, done).await; }
                }
            }
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(SessionCmd::UnderLoad { secs, reply }) => {
                        if phase.is_some() {
                            let _ = reply.send(Err(AppError::new("phone-busy", "The phone is still running a test.")));
                        } else if st.to_pc.is_none() {
                            let _ = reply.send(Err(AppError::new("no-phone-result", "Run the normal phone test first.")));
                        } else {
                            let p = Phase::new(PhaseKind::Load, secs, cfg.test_interval_ms);
                            let _ = send_json(&mut socket, json!({"type": "phase", "phase": "load", "seconds": secs, "intervalMs": cfg.test_interval_ms, "total": p.total})).await;
                            phase = Some(p);
                            let _ = reply.send(Ok(()));
                        }
                    }
                    None => {}
                }
            }
            _ = async { let _ = shutdown.wait_for(|v| *v).await; } => {
                let _ = send_json(&mut socket, json!({"type": "bye", "reason": "closed"})).await;
                let _ = socket.send(Message::Close(None)).await;
                break;
            }
        }
    }
    if let Ok(mut g) = sh.current.lock() {
        if g.as_ref().is_some_and(|tx| tx.same_channel(&cmd_tx)) {
            *g = None;
        }
    }
}

fn build_stats(cfg: &PhoneConfig, samples: Vec<Option<f64>>, label: &str, interval_ms: u64, started: SystemTime, dur_ms: u64) -> LatencyStats {
    let mut s = match &cfg.stats {
        Some(b) => b(samples.clone(), "phone", label),
        None => basic_stats(&samples, "phone", label, interval_ms),
    };
    s.method = ProbeMethod::Ws;
    if s.started_at.is_empty() {
        s.started_at = iso_utc(started);
    }
    if s.duration_ms == 0 {
        s.duration_ms = dur_ms;
    }
    if s.samples.is_empty() {
        s.samples = samples;
    }
    s
}

/// Combine phase results into the public result (pure; unit-tested).
fn compose_result(st: &PhoneState, baseline_ms: f64) -> Option<PhoneTestResult> {
    let to_pc = st.to_pc.clone()?;
    let added = if st.connection == "ethernet" {
        None
    } else {
        to_pc.median_ms.map(|m| ((m - baseline_ms).max(0.0) * 100.0).round() / 100.0)
    };
    let mut verdict = phone_verdict(&to_pc, added);
    if let Some(sp) = &st.spike {
        let v2 = phone_verdict(sp, added);
        verdict = worse(verdict, v2);
    }
    Some(PhoneTestResult {
        device: Some(st.device.clone()),
        connection: st.connection.clone(),
        room: st.room.clone(),
        to_pc,
        under_load: st.under_load.clone(),
        spike_hunter: st.spike.clone(),
        added_by_wifi_ms: added,
        verdict,
    })
}

fn worse(a: Level, b: Level) -> Level {
    let rank = |l: Level| match l {
        Level::Bad => 3,
        Level::Okay => 2,
        Level::Good => 1,
        Level::Info => 0,
    };
    if rank(b) > rank(a) {
        b
    } else {
        a
    }
}

fn summary_text(r: &PhoneTestResult, kind: PhaseKind) -> String {
    let s = match kind {
        PhaseKind::Spike => r.spike_hunter.as_ref().unwrap_or(&r.to_pc),
        PhaseKind::Load => r.under_load.as_ref().unwrap_or(&r.to_pc),
        _ => &r.to_pc,
    };
    if s.received == 0 {
        return "No replies reached your PC. Check that the phone is on the same Wi-Fi as the PC.".into();
    }
    if s.periodic_spike.is_some() {
        return "Your phone's Wi-Fi has regular lag spikes. This is usually the phone scanning for networks.".into();
    }
    if s.loss_pct >= 1.0 {
        return "Some packets were lost between your phone and PC. Move closer to the router or use 5 GHz.".into();
    }
    match r.verdict {
        Level::Good => "Your phone's connection to the PC is good.".into(),
        Level::Okay => "Your phone's Wi-Fi adds some delay. Move closer to the router or switch to 5 GHz.".into(),
        _ => "Your phone's Wi-Fi is causing lag. See the fixes on your PC.".into(),
    }
}

async fn finish_phase(socket: &mut WebSocket, sh: &Arc<Shared>, st: &mut PhoneState, p: Phase) {
    let cfg = &sh.cfg;
    let conn_label = if st.connection == "ethernet" { "Ethernet adapter" } else { "Wi-Fi" };
    let label = match p.kind {
        PhaseKind::Test => format!("Phone to PC ({conn_label})"),
        PhaseKind::Spike => format!("Phone spike hunter ({conn_label})"),
        PhaseKind::Room => format!("Phone in {} ({conn_label})", st.room.clone().unwrap_or_default()),
        PhaseKind::Load => format!("Phone to PC under load ({conn_label})"),
    };
    let dur = p.started.elapsed().as_millis() as u64;
    let stats = build_stats(cfg, p.rtts.clone(), &label, p.interval.as_millis() as u64, p.started_wall, dur);
    match p.kind {
        PhaseKind::Test | PhaseKind::Room => st.to_pc = Some(stats.clone()),
        PhaseKind::Spike => {
            st.spike = Some(stats.clone());
            if st.to_pc.is_none() {
                st.to_pc = Some(stats.clone());
            }
        }
        PhaseKind::Load => st.under_load = Some(stats.clone()),
    }
    let baseline = cfg.wired_baseline_ms.unwrap_or(DEFAULT_WIRED_BASELINE_MS);
    if let Some(result) = compose_result(st, baseline) {
        let text = summary_text(&result, p.kind);
        let _ = send_json(
            socket,
            json!({
                "type": "result",
                "phase": p.kind.wire(),
                "room": st.room,
                "medianMs": stats.median_ms,
                "p95Ms": stats.p95_ms,
                "maxMs": stats.max_ms,
                "lossPct": stats.loss_pct,
                "jitterMs": stats.jitter_ms,
                "spikes": stats.spike_count,
                "periodicSec": stats.periodic_spike.as_ref().map(|x| x.period_sec),
                "addedMs": result.added_by_wifi_ms,
                "verdict": result.verdict.as_str(),
                "text": text,
            }),
        )
        .await;
        sh.emit(PhoneEvent::Done(result)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modes_round_trip() {
        for m in [PhoneMode::Test, PhoneMode::SpikeHunter, PhoneMode::Room, PhoneMode::UploadScreenshot, PhoneMode::UploadCapture] {
            assert_eq!(PhoneMode::parse(m.as_str()), Some(m));
            assert_eq!(serde_json::to_value(m).unwrap(), serde_json::Value::String(m.as_str().into()));
        }
        assert_eq!(PhoneMode::parse("x"), None);
    }

    #[test]
    fn image_magic() {
        assert_eq!(image_kind(&[0x89, b'P', b'N', b'G', 0, 0]), Some("png"));
        assert_eq!(image_kind(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("jpeg"));
        assert_eq!(image_kind(b"\0\0\0\x18ftypheic\0\0\0\0"), Some("heic"));
        assert_eq!(image_kind(b"RIFF\0\0\0\0WEBPVP8 "), Some("webp"));
        assert_eq!(image_kind(b"<html>"), None);
        assert_eq!(image_kind(b""), None);
    }

    #[test]
    fn qr_is_svg() {
        let s = qr_svg("http://192.168.1.5:50123/p/0123456789abcdef0123456789abcdef").unwrap();
        assert!(s.contains("<svg") && s.contains("</svg>"));
    }

    #[test]
    fn phase_counts_and_wakeups() {
        let p = Phase::new(PhaseKind::Test, 45, 200);
        assert_eq!(p.total, 225);
        let p = Phase::new(PhaseKind::Spike, 180, 100);
        assert_eq!(p.total, 1800);
        assert!(p.next_wake().is_some());
        assert!(!p.finished());
    }

    #[test]
    fn compose_wifi_vs_ethernet() {
        let stats = basic_stats(&vec![Some(14.0); 50], "phone", "x", 200);
        let mut st = PhoneState { device: "iPhone".into(), connection: "wifi".into(), to_pc: Some(stats.clone()), ..Default::default() };
        let r = compose_result(&st, 2.0).unwrap();
        assert_eq!(r.added_by_wifi_ms, Some(12.0));
        assert_eq!(r.verdict, Level::Okay);
        st.connection = "ethernet".into();
        let r = compose_result(&st, 2.0).unwrap();
        assert_eq!(r.added_by_wifi_ms, None);
        assert_eq!(r.verdict, Level::Good);
        // spike hunter with periodic spikes makes the verdict bad
        let spikes: Vec<Option<f64>> = (0..400).map(|i| Some(if i % 40 == 5 { 150.0 } else { 3.0 })).collect();
        st.spike = Some(basic_stats(&spikes, "phone", "x", 100));
        assert_eq!(compose_result(&st, 2.0).unwrap().verdict, Level::Bad);
        st.to_pc = None;
        assert!(compose_result(&st, 2.0).is_none());
    }
}
