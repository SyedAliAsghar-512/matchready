//! Advanced packet capture ("Find my server" / "Read server list"). Needs admin rights, asked
//! for each time with an explanation.
//!
//! * macOS: `/usr/sbin/tcpdump -i <iface> -n -s 96 -U -w <tmp> 'udp or tcp'` run through
//!   `osascript … with administrator privileges`. The admin script starts tcpdump in the
//!   background and runs a watchdog loop that stops it when our sentinel file disappears or
//!   after `max_secs`, so the capture always ends even if the app crashes.
//! * Windows: an elevated PowerShell (`Start-Process -Verb RunAs`, one UAC prompt) runs
//!   `pktmon start --capture --comp nics --pkt-size 128 --file-name x.etl`, the same sentinel /
//!   time-limit watchdog, then `pktmon stop` and `pktmon etl2pcap x.etl --out x.pcapng`.
//!
//! Only IP/UDP/TCP headers and timestamps are read (snap length 96 / 128 bytes; payload is
//! never parsed), and every temporary file is deleted right after analysis. Nothing is ever
//! sent to the game server.

pub mod analysis;
pub mod packets;
pub mod regions;
mod winscript;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

pub use analysis::{build_flows, score_flows, server_list_scan, EXCLUDED_PORTS};
pub use packets::{parse_capture, parse_capture_file, PacketMeta};
pub use regions::{
    builtin_cities, builtin_region_anchors, infer_distance, reading_inferences, region_anchor, CitiesConfig, CityPoint, DistanceInference,
    IpInfoLookup, IpOwnerInfo, LookupFuture, RegionAnchor,
};

#[cfg(target_os = "macos")]
pub use macos::{connected_iphones, ensure_iphone_mirror, rvictl_instructions, rvictl_start, rvictl_stop, udid_from_serial};

use crate::util::{now_iso, random_hex, round_to};
use mrtypes::{AppError, CaptureResult, CapturedFlow, Confidence, ConnectionSetup, GamePingReading, GameServer, RegionId, RegionServerFinding};
use std::net::IpAddr;
use std::time::{Duration, Instant};

/// A network interface the capture can listen on.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureInterface {
    /// System name ("bridge100", "rvi0", "Ethernet 2").
    pub name: String,
    /// Friendly label.
    pub display_name: String,
    /// "sharing" | "usb-mirror" | "ics" | "hotspot" | "ethernet" | "wifi" | "other".
    pub kind: String,
    /// Best guess for the phone's traffic.
    pub suggested: bool,
}

/// What the capture is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CaptureMode {
    /// During a match: find the match server and its packet timing.
    Match,
    /// While the user opens the in-game server list twice.
    ServerList,
}

impl CaptureMode {
    /// Wire name used in [`CaptureResult::mode`].
    pub fn as_str(&self) -> &'static str {
        match self {
            CaptureMode::Match => "match",
            CaptureMode::ServerList => "server-list",
        }
    }
    fn default_max_secs(&self) -> u64 {
        match self {
            CaptureMode::Match => 30 * 60,
            CaptureMode::ServerList => 5 * 60,
        }
    }
}

/// Options for [`start_capture`].
#[derive(Debug, Clone)]
pub struct CaptureOptions {
    /// Match or server-list.
    pub mode: CaptureMode,
    /// Interface to listen on (from [`list_interfaces`]).
    pub interface_name: String,
    /// How the phone is connected through this PC.
    pub setup: ConnectionSetup,
    /// Hard time limit (default 30 min for match, 5 min for server list; max 60 min).
    pub max_secs: Option<u64>,
}

/// Live progress for `capture://status`.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureStatus {
    /// Session id.
    pub capture_id: String,
    /// Seconds since start.
    pub seconds: u64,
    /// Packets so far (0 where the platform cannot read a running capture, e.g. pktmon).
    pub packets: u64,
    /// Remote endpoints so far.
    pub flows: u64,
    /// The capture already has what it needs (server-list pings or a steady match stream),
    /// so the app can stop it now instead of waiting.
    #[serde(default)]
    pub ready: bool,
}

/// Is a running capture already good enough to stop?
/// Server list: 4+ game ping servers (UDP 8030) answered and none new for 4 s.
/// Match: a steady game stream has run for 20 s.
pub fn capture_ready(mode: CaptureMode, packets: &[PacketMeta]) -> bool {
    if packets.is_empty() {
        return false;
    }
    let start = packets.iter().map(|p| p.ts).fold(f64::MAX, f64::min);
    let end = packets.iter().map(|p| p.ts).fold(f64::MIN, f64::max);
    let flows = build_flows(packets);
    match mode {
        CaptureMode::ServerList => {
            let scan = server_list_scan(&flows, start);
            let ping: Vec<&analysis::ListCandidate> = scan.candidates.iter().filter(|c| c.key.port == analysis::PUBG_PING_PORT).collect();
            let newest = ping.iter().map(|c| start + c.first_seen).fold(f64::MIN, f64::max);
            ping.len() >= 4 && end - newest >= 4.0
        }
        CaptureMode::Match => {
            let scores = score_flows(&flows, start, (end - start).max(0.0));
            scores.first().map(|t| t.score >= 0.5 && t.key.proto == 17 && t.duration >= 20.0).unwrap_or(false)
        }
    }
}

/// Header-only packets from a finished capture.
#[derive(Debug, Clone)]
pub struct CapturedPackets {
    /// Packet headers.
    pub packets: Vec<PacketMeta>,
    /// Wall-clock capture length (s).
    pub duration_sec: f64,
    /// pktmon logs a packet once per NIC: de-duplicate before analysis.
    pub may_duplicate: bool,
}

/// A running capture. Dropping it stops the capture (the sentinel file disappears) and
/// deletes its temporary files.
pub struct CaptureSession {
    id: String,
    opts: CaptureOptions,
    started: Instant,
    #[cfg(any(target_os = "macos", windows))]
    platform: PlatformCapture,
}

#[cfg(target_os = "macos")]
type PlatformCapture = macos::Platform;
#[cfg(windows)]
type PlatformCapture = windows::Platform;

/// Interfaces worth capturing on, with a suggestion (Internet Sharing bridge, iPhone USB
/// mirror, Windows ICS / Mobile Hotspot adapter, else the main adapter).
pub async fn list_interfaces() -> Result<Vec<CaptureInterface>, AppError> {
    #[cfg(target_os = "macos")]
    {
        // A plugged-in iPhone needs a fresh Apple USB mirror (rviN) before it can be captured.
        let fresh = macos::ensure_iphone_mirror().await;
        macos::list_interfaces_with(fresh.as_deref()).await
    }
    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(windows::list_interfaces)
            .await
            .map_err(|e| AppError::new("capture-failed", e.to_string()))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        Ok(vec![])
    }
}

fn valid_iface(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && name.chars().all(|c| c.is_ascii_alphanumeric() || " -_.*()#".contains(c))
}

/// Start a capture. Shows the system admin prompt (macOS password / Windows UAC) and returns
/// once the capture is really running. Errors: `admin-declined`, `capture-failed`,
/// `capture-timeout`, `bad-interface`.
pub async fn start_capture(opts: CaptureOptions) -> Result<CaptureSession, AppError> {
    if !valid_iface(&opts.interface_name) {
        return Err(AppError::new("bad-interface", "That network adapter name is not valid."));
    }
    let max = opts.max_secs.unwrap_or(opts.mode.default_max_secs()).clamp(10, 3600);
    let id = format!("cap-{}", random_hex(6)?);
    #[cfg(any(target_os = "macos", windows))]
    {
        #[cfg(target_os = "macos")]
        let platform = macos::Platform::start(&opts.interface_name, max).await?;
        #[cfg(windows)]
        let platform = windows::Platform::start(&opts.interface_name, max).await?;
        Ok(CaptureSession { id, opts, started: Instant::now(), platform })
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (max, id);
        Err(AppError::new("unsupported", "Packet capture is not available on this system."))
    }
}

impl CaptureSession {
    /// Session id (`captureId`).
    pub fn id(&self) -> &str {
        &self.id
    }

    /// Options the capture was started with.
    pub fn options(&self) -> &CaptureOptions {
        &self.opts
    }

    /// Progress for the UI. On macOS the growing pcap file is read; on Windows only the time.
    pub async fn status(&self) -> CaptureStatus {
        let seconds = self.started.elapsed().as_secs();
        #[cfg(target_os = "macos")]
        let (packets, flows, ready) = {
            let pk = self.platform.snapshot().await;
            let n = build_flows(&pk).len() as u64;
            let ready = capture_ready(self.opts.mode, &pk);
            (pk.len() as u64, n, ready)
        };
        #[cfg(windows)]
        let (packets, flows, ready) = {
            let (p, f) = self.platform.progress().await;
            (p, f, false)
        };
        #[cfg(not(any(target_os = "macos", windows)))]
        let (packets, flows, ready) = (0u64, 0u64, false);
        CaptureStatus { capture_id: self.id.clone(), seconds, packets, flows, ready }
    }

    /// Stop capturing and return the packet headers. Temporary files are deleted.
    pub async fn stop(self) -> Result<CapturedPackets, AppError> {
        let duration_sec = self.started.elapsed().as_secs_f64();
        #[cfg(any(target_os = "macos", windows))]
        {
            let (packets, may_duplicate) = self.platform.stop().await?;
            Ok(CapturedPackets { packets, duration_sec, may_duplicate })
        }
        #[cfg(not(any(target_os = "macos", windows)))]
        {
            Ok(CapturedPackets { packets: vec![], duration_sec, may_duplicate: false })
        }
    }

    /// Stop and analyse in one step.
    pub async fn stop_and_analyze(self, a: AnalyzeOptions<'_>) -> Result<CaptureResult, AppError> {
        let opts = self.opts.clone();
        let packets = self.stop().await?;
        Ok(analyze(packets, opts.mode, opts.setup, &opts.interface_name, a).await)
    }
}

/// Extra inputs for the analysis.
#[derive(Clone, Copy, Default)]
pub struct AnalyzeOptions<'a> {
    /// The game's own ping numbers (OCR or typed) for server-list matching.
    pub reading: Option<&'a GamePingReading>,
    /// Owner / city lookup for IPs.
    pub lookup: Option<&'a dyn IpInfoLookup>,
    /// User's coordinates for the physics check. If `None`, `user_city` is looked up in
    /// cities.json (Pakistani cities and data centers).
    pub user_location: Option<(f64, f64)>,
    /// User's city name ("Lahore"), used when `user_location` is not given.
    pub user_city: Option<&'a str>,
    /// Region to report for the match server when no location is known (user's game region).
    pub default_region: Option<RegionId>,
    /// Game mode label for the match server ("tdm", "classic", "arena", "unknown").
    pub game_mode: Option<&'a str>,
    /// cities.json to use (default: the bundled copy).
    pub cities: Option<&'a CitiesConfig>,
    /// Round-trip times measured from this computer to the captured IPs. Used instead of
    /// capture timing when the capture can't time round trips (iPhone USB mirror).
    pub rtt_hint: Option<&'a std::collections::HashMap<IpAddr, f64>>,
}

async fn lookup_info(lookup: Option<&dyn IpInfoLookup>, ip: IpAddr) -> Option<IpOwnerInfo> {
    let l = lookup?;
    tokio::time::timeout(Duration::from_secs(5), l.lookup(ip)).await.ok().flatten()
}

fn to_captured(s: &analysis::FlowScore) -> CapturedFlow {
    CapturedFlow {
        remote_ip: s.key.ip.to_string(),
        remote_port: s.key.port,
        protocol: if s.key.proto == 6 { "tcp".into() } else { "udp".into() },
        packets_out: s.packets_out,
        packets_in: s.packets_in,
        pps_in: s.pps_in,
        duration_sec: round_to(s.duration, 1),
        rtt_ms: s.rtt_ms,
        jitter_ms: s.jitter_ms,
        loss_bursts: s.loss_bursts,
        first_seen_sec: round_to(s.first_seen, 1),
        score: s.score,
    }
}

fn server_from(ip: IpAddr, region: RegionId, kind: &str, info: Option<&IpOwnerInfo>, confidence: Confidence, mode: &str) -> GameServer {
    GameServer {
        ip: ip.to_string(),
        region_id: region,
        kind: kind.into(),
        owner: info.and_then(|i| i.owner.clone()),
        asn: info.and_then(|i| i.asn),
        city: info.and_then(|i| i.city.clone()),
        country: info.and_then(|i| i.country.clone()),
        verified: false,
        reports: 0,
        last_seen: Some(now_iso()),
        confidence,
        mode: mode.into(),
        status: "new".into(),
    }
}

/// Addresses on a home or carrier network (private, CGNAT, link-local): the devices on this side.
fn is_local_address(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let o = v.octets();
            v.is_private() || v.is_link_local() || (o[0] == 100 && (64..128).contains(&o[1]))
        }
        IpAddr::V6(v) => {
            let s = v.segments()[0];
            (s & 0xfe00) == 0xfc00 || (s & 0xffc0) == 0xfe80
        }
    }
}

/// Recognise capture files: classic pcap (µs or ns, either byte order) and pcapng.
pub fn capture_kind(b: &[u8]) -> Option<&'static str> {
    if b.len() < 24 {
        return None;
    }
    match &b[0..4] {
        [0xd4, 0xc3, 0xb2, 0xa1] | [0xa1, 0xb2, 0xc3, 0xd4] | [0x4d, 0x3c, 0xb2, 0xa1] | [0xa1, 0xb2, 0x3c, 0x4d] => Some("pcap"),
        [0x0a, 0x0d, 0x0d, 0x0a] => Some("pcapng"),
        _ => None,
    }
}

/// Analyse a capture file recorded somewhere else — for example by PCAPdroid on an Android
/// phone (no cable needed). Only headers and timing are read; the bytes are dropped after.
pub async fn analyze_bytes(bytes: Vec<u8>, mode: CaptureMode, setup: ConnectionSetup, a: AnalyzeOptions<'_>) -> Result<CaptureResult, AppError> {
    if capture_kind(&bytes).is_none() {
        return Err(AppError::new(
            "capture-format",
            "That file isn't a traffic recording. In PCAPdroid choose Settings › Traffic dump › PCAP file, record again and send the .pcap file.",
        ));
    }
    let packets = tokio::task::spawn_blocking(move || parse_capture(std::io::Cursor::new(bytes)))
        .await
        .map_err(|e| AppError::new("capture-parse", e.to_string()))??;
    let cap = CapturedPackets { packets, duration_sec: 0.0, may_duplicate: false };
    Ok(analyze(cap, mode, setup, "phone", a).await)
}

/// Analyse captured headers into a [`CaptureResult`].
pub async fn analyze(mut cap: CapturedPackets, mode: CaptureMode, setup: ConnectionSetup, interface_name: &str, a: AnalyzeOptions<'_>) -> CaptureResult {
    if cap.may_duplicate {
        analysis::dedupe(&mut cap.packets);
    }
    cap.packets.sort_by(|x, y| x.ts.total_cmp(&y.ts));
    let start = cap.packets.first().map(|p| p.ts).unwrap_or(0.0);
    let end = cap.packets.last().map(|p| p.ts).unwrap_or(0.0);
    let duration = cap.duration_sec.max(end - start);
    let flows = build_flows(&cap.packets);
    let local_devices: std::collections::HashSet<IpAddr> =
        cap.packets.iter().flat_map(|p| [p.src, p.dst]).filter(is_local_address).collect();
    let cities: &CitiesConfig = match a.cities {
        Some(c) => c,
        None => builtin_cities(),
    };
    let mut notes: Vec<String> = Vec::new();
    let mut result = CaptureResult {
        mode: mode.as_str().into(),
        setup,
        interface_name: interface_name.into(),
        duration_sec: round_to(duration, 1),
        flows: vec![],
        match_server: None,
        region_servers: vec![],
        notes: vec![],
    };
    if cap.packets.is_empty() {
        notes.push("No traffic was seen on this adapter. Check that the phone's internet really goes through this PC, then try again.".into());
        result.notes = notes;
        return result;
    }
    match mode {
        CaptureMode::Match => {
            let scores = score_flows(&flows, start, duration);
            result.flows = scores.iter().filter(|s| s.score > 0.0).take(20).map(to_captured).collect();
            match scores.first().filter(|s| s.score >= 0.5 && s.key.proto == 17) {
                Some(top) => {
                    let info = lookup_info(a.lookup, top.key.ip).await;
                    let region = info
                        .as_ref()
                        .and_then(|i| i.city.as_deref().and_then(regions::region_for_city).or_else(|| i.country.as_deref().and_then(regions::region_for_country)))
                        .or(a.default_region)
                        .unwrap_or(RegionId::Me);
                    let conf = if top.score >= 0.8 { Confidence::High } else if top.score >= 0.65 { Confidence::Medium } else { Confidence::Low };
                    result.match_server = Some(server_from(top.key.ip, region, "match", info.as_ref(), conf, a.game_mode.unwrap_or("unknown")));
                    notes.push(format!(
                        "Match server: {} (steady game traffic, about {} packets a second for {} min).",
                        top.key.ip,
                        top.pps_in.round() as i64,
                        (top.duration / 60.0).round().max(1.0) as i64
                    ));
                    if let Some(j) = top.jitter_ms {
                        notes.push(format!(
                            "Game packets arrived with {} ms jitter and {} short gap{} (possible packet loss).",
                            round_to(j, 1),
                            top.loss_bursts,
                            if top.loss_bursts == 1 { "" } else { "s" }
                        ));
                    }
                    if duration < 60.0 {
                        notes.push("The capture was short. For a reliable result keep it running for the whole match.".into());
                    }
                }
                None => notes.push(
                    "No steady game traffic was found. Start the capture before the match begins and stop it after the match ends.".into(),
                ),
            }
        }
        CaptureMode::ServerList => {
            let scan = server_list_scan(&flows, start);
            let mut measured = Vec::new();
            for c in &scan.candidates {
                let hint = a.rtt_hint.and_then(|h| h.get(&c.key.ip).copied());
                measured.push(regions::Measured {
                    ip: c.key.ip,
                    rtt_ms: if setup == ConnectionSetup::UsbMirror { hint } else { c.rtt_ms.or(hint) },
                    both_rounds: c.rounds.len() >= 2,
                    info: lookup_info(a.lookup, c.key.ip).await,
                });
            }
            let user = a.user_location.or_else(|| a.user_city.and_then(|c| cities.coords(c)));
            let placements = regions::place_servers(&measured, a.reading, user, cities);
            for p in &placements {
                let m = measured.iter().find(|m| m.ip == p.ip);
                let mut server = server_from(p.ip, p.region, "region-test", m.and_then(|m| m.info.as_ref()), p.confidence, "unknown");
                // estimated location from the ping radius when the lookup had none / an impossible one
                match p.likely_city.as_deref() {
                    Some("Pakistan") => {
                        server.city = None;
                        server.country = Some("PK".into());
                    }
                    Some(c) => {
                        server.city = Some(c.to_string());
                        let pk = cities.pakistan.iter().any(|x| x.name.eq_ignore_ascii_case(c));
                        server.country = if pk { Some("PK".into()) } else { regions::country_for_city(c).map(str::to_string) };
                    }
                    None => {}
                }
                result.region_servers.push(RegionServerFinding {
                    region_id: p.region,
                    server,
                    rtt_ms: m.and_then(|m| m.rtt_ms),
                    confidence: p.confidence,
                    clues: p.clues.clone(),
                });
            }
            // Servers we couldn't place still matter: list them with a best guess from their ping
            // (from Pakistan: <45 ms Pakistan/Gulf, <170 ms Asia, <260 ms KRJP/Europe, else Americas),
            // marked low confidence so the player confirms with the game's own list.
            let from_pk = a.user_city.map(|c| cities.pakistan.iter().any(|x| x.name.eq_ignore_ascii_case(c))).unwrap_or(true);
            for m in &measured {
                if placements.iter().any(|p| p.ip == m.ip) {
                    continue;
                }
                let by_country = m.info.as_ref().and_then(|i| i.country.as_deref()).and_then(regions::region_for_country);
                let by_ping = m.rtt_ms.filter(|_| from_pk).map(|ms| {
                    if ms < 45.0 { RegionId::Me } else if ms < 170.0 { RegionId::Asia } else if ms < 260.0 { RegionId::Krjp } else { RegionId::Na }
                });
                let Some(region) = by_country.or(by_ping) else { continue };
                let mut server = server_from(m.ip, region, "region-test", m.info.as_ref(), Confidence::Low, "unknown");
                if server.country.is_none() && m.rtt_ms.map(|x| x < 30.0).unwrap_or(false) && from_pk {
                    server.country = Some("PK".into());
                }
                let mut clues = Vec::new();
                match (by_country.is_some(), m.rtt_ms) {
                    (true, _) => clues.push("Region guessed from the server's country. Confirm with the game's server list.".to_string()),
                    (false, Some(ms)) => clues.push(format!("Region guessed from its {ms:.0} ms ping. Confirm with the game's server list.")),
                    _ => {}
                }
                result.region_servers.push(RegionServerFinding { region_id: region, server, rtt_ms: m.rtt_ms, confidence: Confidence::Low, clues });
            }
            // guesses after the confident matches, nearest first
            let confident = result.region_servers.iter().filter(|r| r.confidence != Confidence::Low).count();
            result.region_servers[confident..].sort_by(|a, b| a.rtt_ms.unwrap_or(f64::MAX).total_cmp(&b.rtt_ms.unwrap_or(f64::MAX)));
            result.flows = scan
                .candidates
                .iter()
                .map(|c| CapturedFlow {
                    remote_ip: c.key.ip.to_string(),
                    remote_port: c.key.port,
                    protocol: "udp".into(),
                    packets_out: c.packets_out,
                    packets_in: c.packets_in,
                    pps_in: 0.0,
                    duration_sec: 0.0,
                    rtt_ms: c.rtt_ms,
                    jitter_ms: None,
                    loss_bursts: 0,
                    first_seen_sec: round_to(c.first_seen, 1),
                    score: round_to((0.5 + 0.25 * c.rounds.len().min(2) as f64).min(1.0), 2),
                })
                .collect();
            match scan.rounds {
                0 => notes.push("No server-list pings were found. Open the server list in the game while the capture is running.".into()),
                1 => notes.push("The server list was opened once. Open it a second time so each server can be confirmed.".into()),
                n => notes.push(format!("The server list was opened {n} times; {} servers answered every time.", scan.candidates.len())),
            }
            let unplaced = scan.candidates.len().saturating_sub(placements.len());
            if unplaced > 0 {
                notes.push(format!(
                    "{unplaced} server{} could not be matched to a region. Add the game's ping numbers (a screenshot of the server list) to match them.",
                    if unplaced == 1 { "" } else { "s" }
                ));
            }
        }
    }
    // The iPhone USB mirror hands packets to the Mac in batches, so its timestamps can't time
    // round trips or jitter. Keep the servers it found and use ping from this computer instead.
    if setup == ConnectionSetup::UsbMirror {
        let hint = |ip: &str| ip.parse::<IpAddr>().ok().and_then(|ip| a.rtt_hint.and_then(|h| h.get(&ip).copied()));
        for f in result.flows.iter_mut() {
            f.rtt_ms = hint(&f.remote_ip);
            f.jitter_ms = None;
        }
        for r in result.region_servers.iter_mut() {
            r.rtt_ms = hint(&r.server.ip);
        }
        if !result.flows.is_empty() {
            notes.push("The iPhone USB mirror shows which servers the game uses but not exact timing, so ping is measured from this computer to the same servers.".into());
        }
    }
    // Servers inside Pakistan: say so plainly and ask the player to confirm the in-game region.
    let pk: Vec<String> = result
        .region_servers
        .iter()
        .map(|r| &r.server)
        .chain(result.match_server.iter())
        .filter(|s| s.country.as_deref() == Some("PK"))
        .map(|s| format!("{}{}", s.ip, s.city.as_deref().map(|c| format!(" ({c})")).unwrap_or_default()))
        .collect();
    if !pk.is_empty() {
        notes.push(format!(
            "Found a game server inside Pakistan: {}. Check which region the game lists it under and type that region and its ping below.",
            pk.join(", ")
        ));
    }
    if result.match_server.is_none() && result.region_servers.is_empty() && !cap.packets.is_empty() {
        notes.push(format!("Recorded {} packets.", cap.packets.len()));
        let one_device_expected = matches!(setup, ConnectionSetup::UsbMirror | ConnectionSetup::PhoneCapture | ConnectionSetup::Emulator);
        if local_devices.len() <= 1 && result.flows.is_empty() && !one_device_expected {
            notes.push(
                "Only one device's traffic was seen, so the phone's game traffic did not pass through this adapter. \
                 iPhone: plug it in by cable and choose \"iPhone over USB (rvi0)\". Android without a cable: use the PCAPdroid option. \
                 Or connect the phone through this computer with a cable or hotspot."
                    .into(),
            );
        }
    }
    result.notes = notes;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::analysis::tests::{match_capture, server_list_capture};
    use mrtypes::GameRegionReading;

    struct FakeLookup;
    impl IpInfoLookup for FakeLookup {
        fn lookup<'a>(&'a self, ip: IpAddr) -> LookupFuture<'a> {
            Box::pin(async move {
                let city = match ip.to_string().as_str() {
                    "43.1.1.1" => "Dubai",
                    "43.3.3.3" => "Frankfurt",
                    "43.155.10.20" => "Riyadh",
                    _ => return None,
                };
                Some(IpOwnerInfo { owner: Some("Tencent Cloud".into()), asn: Some(132203), city: Some(city.into()), country: None, lat: None, lon: None })
            })
        }
    }

    #[tokio::test]
    async fn analyze_match_mode() {
        let cap = CapturedPackets { packets: match_capture(180.0), duration_sec: 180.0, may_duplicate: false };
        let opts = AnalyzeOptions { lookup: Some(&FakeLookup), default_region: Some(RegionId::Eu), game_mode: Some("tdm"), ..Default::default() };
        let r = analyze(cap, CaptureMode::Match, ConnectionSetup::WiredThroughPc, "bridge100", opts).await;
        assert_eq!(r.mode, "match");
        let s = r.match_server.clone().expect("match server");
        assert_eq!(s.ip, "43.155.10.20");
        assert_eq!(s.region_id, RegionId::Me, "Riyadh from the lookup beats the default region");
        assert_eq!(s.kind, "match");
        assert_eq!(s.mode, "tdm");
        assert_eq!(s.confidence, Confidence::High);
        assert_eq!(r.flows[0].remote_ip, "43.155.10.20");
        assert!(r.notes[0].starts_with("Match server: 43.155.10.20"));
        let json = serde_json::to_value(&r).unwrap();
        assert!(json.get("matchServer").is_some() && json.get("regionServers").is_some());
    }

    #[tokio::test]
    async fn analyze_server_list_mode() {
        let cap = CapturedPackets { packets: server_list_capture(), duration_sec: 70.0, may_duplicate: false };
        let reading = GamePingReading {
            source: "ocr-phone".into(),
            at: now_iso(),
            regions: vec![
                GameRegionReading { region_id: RegionId::Me, ms: Some(52.0), raw_label: "Middle East".into() },
                GameRegionReading { region_id: RegionId::Asia, ms: Some(98.0), raw_label: "Asia".into() },
                GameRegionReading { region_id: RegionId::Eu, ms: Some(150.0), raw_label: "Europe".into() },
                GameRegionReading { region_id: RegionId::Krjp, ms: Some(183.0), raw_label: "KRJP".into() },
            ],
            raw_text: None,
        };
        let karachi = builtin_cities().coords("Karachi");
        let opts = AnalyzeOptions { reading: Some(&reading), lookup: Some(&FakeLookup), user_location: karachi, ..Default::default() };
        let r = analyze(cap, CaptureMode::ServerList, ConnectionSetup::Hotspot, "Local Area Connection* 10", opts).await;
        assert_eq!(r.mode, "server-list");
        // confident matches first; anything else is listed as a low-confidence guess
        let regions: Vec<RegionId> = r.region_servers.iter().filter(|f| f.confidence != Confidence::Low).map(|f| f.region_id).collect();
        assert_eq!(regions, vec![RegionId::Me, RegionId::Asia, RegionId::Eu, RegionId::Krjp]);
        assert!(r.region_servers.iter().skip(4).all(|f| f.confidence == Confidence::Low));
        let me = &r.region_servers[0];
        assert_eq!(me.server.ip, "43.1.1.1");
        assert_eq!(me.confidence, Confidence::High);
        assert_eq!(me.server.kind, "region-test");
        assert_eq!(me.server.city.as_deref(), Some("Dubai"));
        assert!((me.rtt_ms.unwrap() - 52.0).abs() < 0.5);
        assert_eq!(r.flows.len(), 5);
        assert!(r.notes.iter().any(|n| n.contains("opened 2 times")));
        assert!(r.notes.iter().any(|n| n.contains("1 server could not be matched")), "{:?}", r.notes);
    }

    #[tokio::test]
    async fn analyze_empty_capture() {
        let cap = CapturedPackets { packets: vec![], duration_sec: 12.0, may_duplicate: true };
        let r = analyze(cap, CaptureMode::Match, ConnectionSetup::UsbMirror, "rvi0", AnalyzeOptions::default()).await;
        assert!(r.match_server.is_none());
        assert!(r.notes[0].starts_with("No traffic"));
    }

    #[test]
    fn iface_names() {
        assert!(valid_iface("bridge100"));
        assert!(valid_iface("Local Area Connection* 10"));
        assert!(valid_iface("Ethernet 2"));
        assert!(!valid_iface("en0; rm -rf /"));
        assert!(!valid_iface("a'b"));
        assert!(!valid_iface(""));
    }
}

#[cfg(test)]
mod import_tests {
    use super::*;
    use crate::capture::packets::tests::{eth_udp, pcap};

    /// A phone-side recording (like PCAPdroid): the phone's VPN address talks to a game server
    /// at ~30 packets a second each way for 60 s, plus a little DNS noise.
    fn phone_match_capture() -> Vec<u8> {
        let phone = [10, 215, 173, 1];
        let server = [43, 155, 1, 2];
        let mut frames = Vec::new();
        let mut id = 0u16;
        for i in 0..1800 {
            let t = 1000.0 + i as f64 / 30.0;
            id = id.wrapping_add(1);
            frames.push((t, eth_udp(phone, server, 40000, 17500, 60, id)));
            frames.push((t + 0.014, eth_udp(server, phone, 17500, 40000, 120, id)));
        }
        frames.push((1001.0, eth_udp(phone, [8, 8, 8, 8], 5353, 53, 40, 1)));
        pcap(&frames, 1)
    }

    #[test]
    fn ready_when_server_list_pings_settle() {
        use crate::capture::analysis::tests::pkt;
        let phone = "10.90.22.90";
        let servers = ["156.59.155.102", "162.62.64.224", "119.28.157.14", "101.44.196.69", "43.134.140.151"];
        let mut v = Vec::new();
        for i in 0..3 {
            for (n, s) in servers.iter().enumerate() {
                let t = 10.0 + i as f64 + n as f64 * 0.01;
                v.push(pkt(t, phone, s, 50000 + n as u16, 8030, 50));
                v.push(pkt(t + 0.02, s, phone, 8030, 50000 + n as u16, 50));
            }
        }
        assert!(!capture_ready(CaptureMode::ServerList, &v), "too soon: the last server just appeared");
        v.push(pkt(16.0, phone, "8.8.8.8", 5353, 443, 60));
        assert!(capture_ready(CaptureMode::ServerList, &v), "5 servers, nothing new for 4 s");
        assert!(!capture_ready(CaptureMode::Match, &v));
    }

    #[tokio::test]
    async fn imports_a_phone_recording_and_finds_the_match_server() {
        let r = analyze_bytes(phone_match_capture(), CaptureMode::Match, ConnectionSetup::PhoneCapture, AnalyzeOptions::default())
            .await
            .expect("analysis");
        assert_eq!(r.setup, ConnectionSetup::PhoneCapture);
        let s = r.match_server.expect("match server found");
        assert_eq!(s.ip, "43.155.1.2");
        assert!(r.duration_sec > 50.0);
    }

    #[tokio::test]
    async fn rejects_files_that_are_not_recordings() {
        let e = analyze_bytes(b"PK\x03\x04 this is a zip, not a pcap file at all".to_vec(), CaptureMode::Match, ConnectionSetup::PhoneCapture, AnalyzeOptions::default())
            .await
            .unwrap_err();
        assert_eq!(e.code, "capture-format");
        assert!(capture_kind(&phone_match_capture()).is_some());
    }
}
