//! MatchReady shared data model.
//! Mirrors `shared/contracts/types.ts` exactly (camelCase JSON). Do not change field names
//! without changing the TypeScript contract too.
#![allow(clippy::large_enum_variant)]

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

macro_rules! str_enum {
    ($name:ident { $($variant:ident => $s:literal),+ $(,)? }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
        pub enum $name { $( #[serde(rename = $s)] $variant ),+ }
        impl $name {
            pub fn as_str(&self) -> &'static str { match self { $( $name::$variant => $s ),+ } }
        }
    };
}

str_enum!(Level { Good => "good", Okay => "okay", Bad => "bad", Info => "info" });
str_enum!(Severity { Critical => "critical", Warning => "warning", Note => "note", Good => "good" });
str_enum!(Zone { Phone => "phone", Wifi => "wifi", Pc => "pc", Router => "router", Isp => "isp", International => "international", Server => "server" });
str_enum!(RegionId { Me => "me", Asia => "asia", Eu => "eu", Krjp => "krjp", Na => "na", Sa => "sa", Af => "af" });
str_enum!(ProbeMethod { Icmp => "icmp", Tcp => "tcp", Udp => "udp", Http => "http", Ws => "ws", Capture => "capture" });
str_enum!(CheckKind { Quick => "quick", Full => "full", Deep => "deep" });
str_enum!(Verdict { Ready => "ready", Playable => "playable", NotRecommended => "not-recommended" });
str_enum!(Band { B2_4 => "2.4", B5 => "5", B6 => "6" });
str_enum!(Confidence { High => "high", Medium => "medium", Low => "low" });
str_enum!(ConnectionSetup { WiredThroughPc => "wired-through-pc", Hotspot => "hotspot", UsbMirror => "usb-mirror", Emulator => "emulator", PhoneCapture => "phone-capture", None => "none" });
str_enum!(StageId { Link => "link", Router => "router", Stability => "stability", Servers => "servers", Load => "load", Route => "route", Network => "network", Phone => "phone", Wifi => "wifi", Done => "done" });
str_enum!(Grade { APlus => "A+", A => "A", B => "B", C => "C", D => "D", F => "F" });

impl RegionId {
    pub const ALL: [RegionId; 7] = [RegionId::Me, RegionId::Asia, RegionId::Eu, RegionId::Krjp, RegionId::Na, RegionId::Sa, RegionId::Af];
    pub fn display_name(&self) -> &'static str {
        match self {
            RegionId::Me => "Middle East", RegionId::Asia => "Asia", RegionId::Eu => "Europe",
            RegionId::Krjp => "KRJP", RegionId::Na => "North America", RegionId::Sa => "South America",
            RegionId::Af => "Africa",
        }
    }
}

// ------------------------------------------------------------------ latency
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodicSpike { pub period_sec: f64, pub confidence: f64, pub count: u32 }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LatencyStats {
    pub target: String,
    pub label: String,
    pub method: ProbeMethod,
    pub sent: u32,
    pub received: u32,
    pub loss_pct: f64,
    pub min_ms: Option<f64>,
    pub median_ms: Option<f64>,
    pub mean_ms: Option<f64>,
    pub p95_ms: Option<f64>,
    pub max_ms: Option<f64>,
    pub jitter_ms: Option<f64>,
    pub jitter_rfc3550_ms: Option<f64>,
    pub longest_loss_burst: u32,
    pub spike_count: u32,
    pub periodic_spike: Option<PeriodicSpike>,
    pub samples: Vec<Option<f64>>,
    pub started_at: String,
    pub duration_ms: u64,
}

// ------------------------------------------------------------------ link / wifi
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OtherInterface { pub name: String, pub kind: String, pub up: bool }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkInfo {
    /// "ethernet" | "wifi" | "other" | "none"
    pub kind: String,
    pub interface_name: String,
    pub display_name: String,
    pub connected: bool,
    pub speed_mbps: Option<f64>,
    /// "full" | "half"
    pub duplex: Option<String>,
    pub local_ip: Option<String>,
    pub gateway: Option<String>,
    pub errors_in: Option<u64>,
    pub errors_out: Option<u64>,
    pub other_interfaces: Vec<OtherInterface>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WifiInfo {
    pub location_allowed: bool,
    pub ssid: Option<String>,
    pub bssid: Option<String>,
    pub rssi_dbm: Option<f64>,
    pub noise_dbm: Option<f64>,
    pub snr_db: Option<f64>,
    pub channel: Option<u32>,
    pub band: Option<Band>,
    pub width_mhz: Option<u32>,
    pub tx_rate_mbps: Option<f64>,
    pub security: Option<String>,
    pub phy_mode: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WifiNeighbor {
    pub ssid: Option<String>,
    pub bssid: Option<String>,
    pub rssi_dbm: f64,
    pub channel: u32,
    pub band: Band,
    pub width_mhz: u32,
    pub security: Option<String>,
    pub is_current: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BestChannel { pub band: Band, pub channel: u32, pub score: f64 }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelReport {
    pub band: Option<Band>,
    pub channel: Option<u32>,
    pub same_channel: u32,
    pub overlapping: u32,
    pub congestion_score: f64,
    pub level: Level,
    pub best_channels: Vec<BestChannel>,
    pub dfs: bool,
    pub weak_security: bool,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WifiScan {
    pub info: Option<WifiInfo>,
    pub neighbors: Vec<WifiNeighbor>,
    pub channel: Option<ChannelReport>,
    pub error: Option<String>,
}

// ------------------------------------------------------------------ route
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hop {
    pub ttl: u32,
    pub ip: Option<String>,
    pub host: Option<String>,
    pub asn: Option<u32>,
    pub asn_name: Option<String>,
    pub city: Option<String>,
    pub country: Option<String>,
    pub zone: Zone,
    pub label: String,
    pub stats: LatencyStats,
    pub loss_carries_forward: bool,
    pub delay_starts_here: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Detour { pub via: String, pub extra_ms: f64 }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteTrace {
    pub target: String,
    pub target_label: String,
    pub hops: Vec<Hop>,
    pub reached: bool,
    pub problem_hop: Option<u32>,
    pub detour: Option<Detour>,
    pub started_at: String,
}

// ------------------------------------------------------------------ load
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadPhase {
    pub mbps: Option<f64>,
    pub loaded: LatencyStats,
    pub added_ms: Option<f64>,
    pub router_added_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BufferbloatResult {
    pub idle: LatencyStats,
    pub download: LoadPhase,
    pub upload: LoadPhase,
    pub grade: Grade,
    /// "home" | "isp" | "none" | "unknown"
    #[serde(rename = "where")]
    pub where_: String,
    pub bytes_used: u64,
}

// ------------------------------------------------------------------ network info
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NatInfo {
    pub local_ip: Option<String>,
    pub gateway_ip: Option<String>,
    pub wan_ip: Option<String>,
    pub public_ip: Option<String>,
    pub public_ipv6: Option<String>,
    /// "yes" | "no" | "likely" | "unknown"
    pub cgnat: String,
    pub double_nat: Option<bool>,
    pub upnp: bool,
    /// "open" | "moderate" | "strict" | "unknown"
    pub nat_type: String,
    /// "endpoint-independent" | "address-dependent" | "address-port-dependent" | "unknown"
    pub mapping: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IspContact {
    /// "phone" | "whatsapp" | "sms" | "email" | "web"
    pub kind: String,
    pub value: String,
    pub verified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IspInfo {
    pub asn: Option<u32>,
    pub as_name: Option<String>,
    pub id: Option<String>,
    pub brand: String,
    pub mobile: bool,
    pub city: Option<String>,
    pub contacts: Vec<IspContact>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DnsTiming { pub resolver: String, pub label: String, pub median_ms: Option<f64>, pub ok: bool }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ipv6Status {
    /// "working" | "not-provided" | "broken"
    pub status: String,
    pub address: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MtuResult { pub path_mtu: Option<u32>, pub ok: bool, pub note: String }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnInfo { pub active: bool, pub name: Option<String>, pub added_ms_estimate: Option<f64> }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouterInfo {
    pub reachable: bool,
    pub manufacturer: Option<String>,
    pub model: Option<String>,
    pub friendly_name: Option<String>,
    pub guide_id: Option<String>,
    pub admin_url: Option<String>,
    pub uptime_sec: Option<u64>,
    pub bytes_in: Option<u64>,
    pub bytes_out: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BusyInfo {
    /// "upnp-counters" | "router-ping" | "unavailable"
    pub method: String,
    pub down_mbps: Option<f64>,
    pub up_mbps: Option<f64>,
    pub busy: bool,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanDevice {
    pub ip: String,
    pub mac: Option<String>,
    pub vendor: Option<String>,
    pub hostname: Option<String>,
    /// "phone" | "computer" | "tv" | "router" | "console" | "iot" | "unknown"
    pub kind: String,
    pub is_this_pc: bool,
    pub is_router: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppNetUse {
    pub name: String,
    pub pid: Option<u32>,
    pub connections: u32,
    pub note: Option<String>,
    pub settings_hint: Option<String>,
}

// ------------------------------------------------------------------ servers
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameServer {
    pub ip: String,
    pub region_id: RegionId,
    /// "match" | "region-test"
    pub kind: String,
    pub owner: Option<String>,
    pub asn: Option<u32>,
    pub city: Option<String>,
    pub country: Option<String>,
    pub verified: bool,
    pub reports: u32,
    pub last_seen: Option<String>,
    pub confidence: Confidence,
    /// "tdm" | "classic" | "arena" | "unknown"
    pub mode: String,
    /// "active" | "new" | "stale"
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerPing {
    pub server: GameServer,
    pub stats: Option<LatencyStats>,
    pub answers_ping: bool,
    pub via_hop_ip: Option<String>,
    pub community_median_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionTarget {
    pub provider: String,
    pub host: String,
    pub port: u16,
    pub city: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default)]
    pub verify: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionPing {
    pub region_id: RegionId,
    pub name: String,
    pub likely_city: Option<String>,
    pub estimate: Option<LatencyStats>,
    pub per_target: Vec<LatencyStats>,
    pub calibrated_ms: Option<f64>,
    pub game_ms: Option<f64>,
    pub game_ms_at: Option<String>,
    pub community_median_ms: Option<f64>,
    pub physics_min_ms: Option<f64>,
    pub level: Level,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameRegionReading { pub region_id: RegionId, pub ms: Option<f64>, pub raw_label: String }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GamePingReading {
    /// "ocr-file" | "ocr-phone" | "ocr-screen" | "manual" | "capture"
    pub source: String,
    pub at: String,
    pub regions: Vec<GameRegionReading>,
    pub raw_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedFlow {
    pub remote_ip: String,
    pub remote_port: u16,
    /// "udp" | "tcp"
    pub protocol: String,
    pub packets_out: u32,
    pub packets_in: u32,
    pub pps_in: f64,
    pub duration_sec: f64,
    pub rtt_ms: Option<f64>,
    pub jitter_ms: Option<f64>,
    pub loss_bursts: u32,
    pub first_seen_sec: f64,
    pub score: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionServerFinding {
    pub region_id: RegionId,
    pub server: GameServer,
    pub rtt_ms: Option<f64>,
    pub confidence: Confidence,
    pub clues: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureResult {
    /// "match" | "server-list"
    pub mode: String,
    pub setup: ConnectionSetup,
    pub interface_name: String,
    pub duration_sec: f64,
    pub flows: Vec<CapturedFlow>,
    pub match_server: Option<GameServer>,
    pub region_servers: Vec<RegionServerFinding>,
    pub notes: Vec<String>,
}

// ------------------------------------------------------------------ phone
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneSession { pub url: String, pub qr_svg: String, pub token: String, pub expires_at: String, pub local_ip: String }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneTestResult {
    pub device: Option<String>,
    /// "wifi" | "ethernet" | "unknown"
    pub connection: String,
    pub room: Option<String>,
    pub to_pc: LatencyStats,
    pub under_load: Option<LatencyStats>,
    pub spike_hunter: Option<LatencyStats>,
    pub added_by_wifi_ms: Option<f64>,
    pub verdict: Level,
}

// ------------------------------------------------------------------ issues / report
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub id: String,
    pub severity: Severity,
    pub zone: Zone,
    pub title: String,
    pub detail: String,
    pub fix_id: Option<String>,
    pub technical: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncidentSource { pub title: String, pub url: String, pub publisher: String }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Incident {
    pub id: String,
    /// "cable" | "isp" | "game" | "national" | "other"
    pub kind: String,
    /// "active" | "possible" | "resolved"
    pub status: String,
    pub title: String,
    pub detail: String,
    pub isps: Vec<String>,
    pub regions: Vec<RegionId>,
    pub started_at: String,
    pub resolved_at: Option<String>,
    pub sources: Vec<IncidentSource>,
    pub added_ms_estimate: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckReport {
    pub id: String,
    pub kind: CheckKind,
    pub app_version: String,
    pub os: String,
    pub started_at: String,
    pub finished_at: String,
    pub score: f64,
    pub verdict: Verdict,
    pub zones: BTreeMap<String, Level>,
    pub link: LinkInfo,
    pub router: Option<LatencyStats>,
    pub first_hop: Option<LatencyStats>,
    pub internet: Option<LatencyStats>,
    pub regions: Vec<RegionPing>,
    pub servers: Vec<ServerPing>,
    pub bufferbloat: Option<BufferbloatResult>,
    pub route: Option<RouteTrace>,
    pub wifi: Option<WifiScan>,
    pub nat: Option<NatInfo>,
    pub isp: Option<IspInfo>,
    pub dns: Option<Vec<DnsTiming>>,
    pub ipv6: Option<Ipv6Status>,
    pub mtu: Option<MtuResult>,
    pub vpn: Option<VpnInfo>,
    pub router_info: Option<RouterInfo>,
    pub busy: Option<BusyInfo>,
    pub phone: Option<PhoneTestResult>,
    pub incident: Option<Incident>,
    pub issues: Vec<Issue>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckProgress {
    pub check_id: String,
    pub stage: StageId,
    pub stage_index: u32,
    pub stage_count: u32,
    pub message: String,
    pub pct: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSample { pub series: String, pub t: u64, pub rtt_ms: Option<f64> }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckOptions {
    pub kind: CheckKind,
    pub region_ids: Vec<RegionId>,
    pub include_load: bool,
    pub include_route: bool,
    pub include_wifi: bool,
    pub data_saver: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Environment {
    /// "macos" | "windows"
    pub os: String,
    pub os_version: String,
    pub arch: String,
    pub app_version: String,
    pub is_admin: bool,
    pub has_wifi_radio: bool,
    pub link: LinkInfo,
}

/// Error type returned by every command: `{ code, message }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppError { pub code: String, pub message: String }

impl AppError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self { Self { code: code.into(), message: message.into() } }
}
impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { write!(f, "{}: {}", self.code, self.message) }
}
impl std::error::Error for AppError {}

/// Small helper used across crates to build an empty LatencyStats.
impl LatencyStats {
    pub fn empty(target: &str, label: &str, method: ProbeMethod) -> Self {
        Self {
            target: target.into(), label: label.into(), method, sent: 0, received: 0, loss_pct: 0.0,
            min_ms: None, median_ms: None, mean_ms: None, p95_ms: None, max_ms: None,
            jitter_ms: None, jitter_rfc3550_ms: None, longest_loss_burst: 0, spike_count: 0,
            periodic_spike: None, samples: vec![], started_at: String::new(), duration_ms: 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn enums_serialize_like_typescript() {
        assert_eq!(serde_json::to_string(&Verdict::NotRecommended).unwrap(), "\"not-recommended\"");
        assert_eq!(serde_json::to_string(&Grade::APlus).unwrap(), "\"A+\"");
        assert_eq!(serde_json::to_string(&Band::B2_4).unwrap(), "\"2.4\"");
        assert_eq!(serde_json::to_string(&ConnectionSetup::WiredThroughPc).unwrap(), "\"wired-through-pc\"");
    }
    #[test]
    fn camel_case_fields() {
        let s = LatencyStats::empty("1.1.1.1", "Cloudflare", ProbeMethod::Icmp);
        let v = serde_json::to_value(&s).unwrap();
        assert!(v.get("lossPct").is_some());
        assert!(v.get("jitterRfc3550Ms").is_some());
        assert!(v.get("longestLossBurst").is_some());
        let b = BufferbloatResult { idle: s.clone(), download: LoadPhase { mbps: None, loaded: s.clone(), added_ms: None, router_added_ms: None }, upload: LoadPhase { mbps: None, loaded: s, added_ms: None, router_added_ms: None }, grade: Grade::A, where_: "none".into(), bytes_used: 0 };
        let v = serde_json::to_value(&b).unwrap();
        assert!(v.get("where").is_some());
        assert!(v["download"].get("routerAddedMs").is_some());
    }
}
