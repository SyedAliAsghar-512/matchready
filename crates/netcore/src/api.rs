//! Typed client for the MatchReady backend (`shared/contracts/api.md`).
//!
//! Every call has a timeout and one retry (network errors, 429 and 5xx). Config and incidents are
//! cached as JSON in the cache directory; when the backend is unreachable the last cached copy is
//! returned, and the engine falls back to the bundled configuration. No call ever panics; an
//! unreachable or unconfigured backend yields `AppError { code: "offline" }`.

use crate::config::{CitiesFile, IspConfig, RegionConfig, StabilityTarget};
use mrtypes::{AppError, CheckKind, ConnectionSetup, GameServer, Incident, RegionId};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const RETRY_DELAY: Duration = Duration::from_millis(400);
/// Batch limit of `POST /v1/ipinfo`.
pub const IPINFO_BATCH: usize = 40;

// ------------------------------------------------------------------ response / request types

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConfig {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub regions: Vec<RegionConfig>,
    #[serde(default)]
    pub isps: Vec<IspConfig>,
    #[serde(default)]
    pub streaming: serde_json::Value,
    #[serde(default)]
    pub cities: Option<CitiesFile>,
    #[serde(default)]
    pub min_app_version: Option<String>,
    #[serde(default)]
    pub latest_app_version: Option<String>,
    #[serde(default)]
    pub incident: Option<Incident>,
    #[serde(default)]
    pub stun: Option<Vec<String>>,
    #[serde(default)]
    pub stability_targets: Option<Vec<StabilityTarget>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub ok: bool,
    #[serde(default)]
    pub version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhoAmI {
    #[serde(default)]
    pub asn: Option<u32>,
    #[serde(default)]
    pub as_name: Option<String>,
    #[serde(default)]
    pub isp_id: Option<String>,
    #[serde(default)]
    pub brand: Option<String>,
    #[serde(default)]
    pub mobile: Option<bool>,
    #[serde(default)]
    pub city: Option<String>,
    #[serde(default)]
    pub country: Option<String>,
    #[serde(default)]
    pub ip: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncidentsResponse {
    #[serde(default)]
    pub active: Vec<Incident>,
    #[serde(default)]
    pub recent: Vec<Incident>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServersResponse {
    #[serde(default)]
    pub servers: Vec<GameServer>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityRegionStats {
    pub region_id: RegionId,
    pub median_ms: Option<f64>,
    #[serde(default)]
    pub p25_ms: Option<f64>,
    #[serde(default)]
    pub p75_ms: Option<f64>,
    #[serde(default)]
    pub samples: u32,
    #[serde(default)]
    pub last30_min_median_ms: Option<f64>,
    #[serde(default)]
    pub by_hour: Vec<Option<f64>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PercentileOf {
    pub region_id: RegionId,
    pub ms: f64,
    pub better_than_pct: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BestTime {
    pub region_id: RegionId,
    pub hour: u32,
    pub median_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityStats {
    pub asn: Option<u32>,
    pub city: Option<String>,
    #[serde(default)]
    pub regions: Vec<CommunityRegionStats>,
    #[serde(default)]
    pub percentile_of: Option<Vec<PercentileOf>>,
    #[serde(default)]
    pub best_time_tonight: Option<BestTime>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RankingIsp {
    pub isp_id: String,
    pub brand: String,
    pub median_ms: Option<f64>,
    pub jitter_ms: Option<f64>,
    pub samples: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rankings {
    pub city: Option<String>,
    pub region: Option<RegionId>,
    #[serde(default)]
    pub isps: Vec<RankingIsp>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IpInfoEntry {
    #[serde(default)]
    pub asn: Option<u32>,
    #[serde(default)]
    pub as_name: Option<String>,
    #[serde(default)]
    pub city: Option<String>,
    #[serde(default)]
    pub country: Option<String>,
    #[serde(default)]
    pub owner: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultRegion {
    pub region_id: RegionId,
    pub median_ms: Option<f64>,
    pub jitter_ms: Option<f64>,
    pub loss_pct: Option<f64>,
    /// "estimate" | "server" | "game"
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultSummary {
    pub install_id: String,
    pub app_version: String,
    pub kind: CheckKind,
    pub isp_asn: Option<u32>,
    pub isp_id: Option<String>,
    pub city: Option<String>,
    pub hour: u32,
    pub weekday: u32,
    pub regions: Vec<ResultRegion>,
    pub bufferbloat_grade: Option<String>,
    pub score: f64,
    pub wired: bool,
    pub at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Accepted {
    pub accepted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerReport {
    pub install_id: String,
    pub app_version: String,
    pub ip: String,
    pub region_id: RegionId,
    /// "match" | "region-test"
    pub kind: String,
    /// "tdm" | "classic" | "arena" | "unknown"
    pub mode: String,
    pub isp_asn: Option<u32>,
    pub city: Option<String>,
    pub setup: ConnectionSetup,
    pub game_ms: Option<f64>,
    pub measured_ms: Option<f64>,
    pub rtt_from_capture_ms: Option<f64>,
    pub at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerReportResponse {
    pub accepted: bool,
    #[serde(default)]
    pub verified: bool,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorReport {
    pub install_id: String,
    pub app_version: String,
    pub os: String,
    pub code: String,
    pub message: String,
    pub context: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OkResponse {
    pub ok: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Feedback {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub install_id: Option<String>,
    pub app_version: String,
    pub os: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostics: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackResponse {
    pub ok: bool,
    #[serde(default)]
    pub id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CertRequest {
    pub install_id: String,
    pub check_summary: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CertResponse {
    pub id: String,
    pub url: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SquadCreateRequest {
    pub nickname: String,
    pub region_ids: Vec<RegionId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SquadCreated {
    pub code: String,
    pub join_url: String,
    pub leader_token: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeedUpResponse {
    pub bytes: u64,
    pub ms: f64,
}

// ------------------------------------------------------------------ client

/// Backend client. Cheap to clone.
#[derive(Clone)]
pub struct ApiClient {
    base: String,
    http: reqwest::Client,
    cache_dir: PathBuf,
}

impl ApiClient {
    pub fn new(api_base: &str, cache_dir: &Path, app_version: &str, user_agent: &str) -> Self {
        let mut headers = reqwest::header::HeaderMap::new();
        if let Ok(v) = reqwest::header::HeaderValue::from_str(&format!("app/{app_version}")) {
            headers.insert("X-MR-Client", v);
        }
        let http = reqwest::Client::builder()
            .user_agent(user_agent.to_string())
            .default_headers(headers)
            .timeout(DEFAULT_TIMEOUT)
            .connect_timeout(CONNECT_TIMEOUT)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self { base: normalise_base(api_base), http, cache_dir: cache_dir.to_path_buf() }
    }

    /// Base URL without trailing slash ("" when no backend is configured).
    pub fn base(&self) -> &str {
        &self.base
    }

    pub fn is_configured(&self) -> bool {
        !self.base.is_empty()
    }

    /// The underlying HTTP client (carries the app's User-Agent and X-MR-Client headers).
    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    pub fn url(&self, path: &str) -> Result<String, AppError> {
        if self.base.is_empty() {
            return Err(AppError::new("offline", "No backend address configured"));
        }
        Ok(format!("{}{}", self.base, path))
    }

    async fn get_json<T: DeserializeOwned>(&self, path: &str, query: &[(&str, String)]) -> Result<T, AppError> {
        let url = self.url(path)?;
        let mut attempt = 0;
        loop {
            attempt += 1;
            let res = self.http.get(&url).query(query).send().await;
            match classify(res).await {
                Ok(body) => return parse_body(&body, path),
                Err((retryable, err)) if retryable && attempt < 2 => {
                    log::debug!("GET {path} failed ({err}); retrying");
                    tokio::time::sleep(RETRY_DELAY).await;
                }
                Err((_, err)) => return Err(err),
            }
        }
    }

    async fn post_json<B: Serialize + ?Sized, T: DeserializeOwned>(&self, path: &str, body: &B) -> Result<T, AppError> {
        let url = self.url(path)?;
        let mut attempt = 0;
        loop {
            attempt += 1;
            let res = self.http.post(&url).json(body).send().await;
            match classify(res).await {
                Ok(text) => return parse_body(&text, path),
                Err((retryable, err)) if retryable && attempt < 2 => {
                    log::debug!("POST {path} failed ({err}); retrying");
                    tokio::time::sleep(RETRY_DELAY).await;
                }
                Err((_, err)) => return Err(err),
            }
        }
    }

    pub async fn health(&self) -> Result<Health, AppError> {
        self.get_json("/v1/health", &[]).await
    }

    /// Quick reachability check with a short timeout.
    pub async fn reachable(&self, timeout: Duration) -> bool {
        if !self.is_configured() {
            return false;
        }
        matches!(tokio::time::timeout(timeout, self.health()).await, Ok(Ok(h)) if h.ok)
    }

    /// Live config; cached on success.
    pub async fn config(&self) -> Result<RemoteConfig, AppError> {
        let cfg: RemoteConfig = self.get_json("/v1/config", &[]).await?;
        self.write_cache("config.json", &cfg);
        Ok(cfg)
    }

    /// Live config, else the last cached copy.
    pub async fn config_or_cached(&self) -> Result<RemoteConfig, AppError> {
        match self.config().await {
            Ok(c) => Ok(c),
            Err(e) => self.read_cache::<RemoteConfig>("config.json").ok_or(e),
        }
    }

    pub fn cached_config(&self) -> Option<RemoteConfig> {
        self.read_cache("config.json")
    }

    pub async fn whoami(&self) -> Result<WhoAmI, AppError> {
        self.get_json("/v1/whoami", &[]).await
    }

    /// Live incidents (cached on success), else the cached copy.
    pub async fn incidents(&self) -> Result<IncidentsResponse, AppError> {
        match self.get_json::<IncidentsResponse>("/v1/incidents", &[]).await {
            Ok(r) => {
                self.write_cache("incidents.json", &r);
                Ok(r)
            }
            Err(e) => self.read_cache::<IncidentsResponse>("incidents.json").ok_or(e),
        }
    }

    pub async fn servers(&self, region: Option<RegionId>) -> Result<Vec<GameServer>, AppError> {
        let q: Vec<(&str, String)> = region.map(|r| vec![("region", r.as_str().to_string())]).unwrap_or_default();
        let r: ServersResponse = self.get_json("/v1/servers", &q).await?;
        Ok(r.servers)
    }

    pub async fn stats(&self, asn: Option<u32>, city: Option<&str>, region: Option<RegionId>) -> Result<CommunityStats, AppError> {
        let mut q: Vec<(&str, String)> = Vec::new();
        if let Some(a) = asn {
            q.push(("asn", a.to_string()));
        }
        if let Some(c) = city {
            q.push(("city", c.to_string()));
        }
        if let Some(r) = region {
            q.push(("region", r.as_str().to_string()));
        }
        self.get_json("/v1/stats", &q).await
    }

    pub async fn rankings(&self, city: Option<&str>, region: Option<RegionId>) -> Result<Rankings, AppError> {
        let mut q: Vec<(&str, String)> = Vec::new();
        if let Some(c) = city {
            q.push(("city", c.to_string()));
        }
        if let Some(r) = region {
            q.push(("region", r.as_str().to_string()));
        }
        self.get_json("/v1/rankings", &q).await
    }

    /// Owner / ASN / city of up to 40 IPs per call (larger lists are split).
    pub async fn ipinfo(&self, ips: &[String]) -> Result<HashMap<String, IpInfoEntry>, AppError> {
        let mut out = HashMap::new();
        for chunk in ips.chunks(IPINFO_BATCH) {
            #[derive(Serialize)]
            struct Req<'a> {
                ips: &'a [String],
            }
            let part: HashMap<String, Option<IpInfoEntry>> = self.post_json("/v1/ipinfo", &Req { ips: chunk }).await?;
            out.extend(part.into_iter().filter_map(|(k, v)| v.map(|v| (k, v))));
        }
        Ok(out)
    }

    pub async fn submit_result(&self, summary: &ResultSummary) -> Result<Accepted, AppError> {
        self.post_json("/v1/results", summary).await
    }

    pub async fn report_server(&self, report: &ServerReport) -> Result<ServerReportResponse, AppError> {
        self.post_json("/v1/servers/report", report).await
    }

    pub async fn report_error(&self, report: &ErrorReport) -> Result<OkResponse, AppError> {
        self.post_json("/v1/errors", report).await
    }

    pub async fn feedback(&self, fb: &Feedback) -> Result<FeedbackResponse, AppError> {
        self.post_json("/v1/feedback", fb).await
    }

    pub async fn cert(&self, req: &CertRequest) -> Result<CertResponse, AppError> {
        self.post_json("/v1/cert", req).await
    }

    pub async fn squad_create(&self, nickname: &str, region_ids: &[RegionId]) -> Result<SquadCreated, AppError> {
        self.post_json("/v1/squad", &SquadCreateRequest { nickname: nickname.to_string(), region_ids: region_ids.to_vec() }).await
    }

    /// URL of the backend download endpoint for `bytes` random bytes.
    pub fn speed_down_url(&self, bytes: u64) -> Result<String, AppError> {
        Ok(format!("{}?bytes={bytes}", self.url("/v1/speed/down")?))
    }

    pub fn speed_up_url(&self) -> Result<String, AppError> {
        self.url("/v1/speed/up")
    }

    // -------------------------------------------------------------- cache

    fn cache_path(&self, name: &str) -> PathBuf {
        self.cache_dir.join(name)
    }

    pub fn write_cache<T: Serialize>(&self, name: &str, value: &T) {
        let Ok(text) = serde_json::to_vec_pretty(value) else { return };
        if std::fs::create_dir_all(&self.cache_dir).is_err() {
            return;
        }
        let tmp = self.cache_path(&format!("{name}.tmp"));
        if std::fs::write(&tmp, &text).is_ok() {
            let _ = std::fs::rename(&tmp, self.cache_path(name));
        }
    }

    pub fn read_cache<T: DeserializeOwned>(&self, name: &str) -> Option<T> {
        let text = std::fs::read(self.cache_path(name)).ok()?;
        serde_json::from_slice(&text).ok()
    }
}

fn normalise_base(base: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    if b.starts_with("http://") || b.starts_with("https://") {
        b.to_string()
    } else {
        String::new()
    }
}

/// Ok(body) for 2xx; Err((retryable, error)) otherwise.
async fn classify(res: Result<reqwest::Response, reqwest::Error>) -> Result<String, (bool, AppError)> {
    match res {
        Err(e) => Err((true, AppError::new("offline", format!("Could not reach the MatchReady server: {e}")))),
        Ok(r) => {
            let status = r.status();
            let body = r.text().await.map_err(|e| (true, AppError::new("offline", format!("Connection dropped: {e}"))))?;
            if status.is_success() {
                Ok(body)
            } else {
                let retry = status.is_server_error() || status.as_u16() == 429;
                let snippet: String = body.chars().take(200).collect();
                Err((retry, AppError::new("backend-error", format!("Server answered {status}: {snippet}"))))
            }
        }
    }
}

fn parse_body<T: DeserializeOwned>(body: &str, path: &str) -> Result<T, AppError> {
    serde_json::from_str(body).map_err(|e| AppError::new("bad-response", format!("Unexpected answer from {path}: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("netcore-api-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn base_normalisation() {
        assert_eq!(normalise_base("https://x.workers.dev/"), "https://x.workers.dev");
        assert_eq!(normalise_base("  http://localhost:8787 "), "http://localhost:8787");
        assert_eq!(normalise_base(""), "");
        assert_eq!(normalise_base("x.workers.dev"), "");
    }

    #[tokio::test]
    async fn unconfigured_backend_fails_gracefully() {
        let c = ApiClient::new("", &tmpdir("unconf"), "1.0.0", "MatchReady/1.0.0");
        assert!(!c.is_configured());
        let e = c.whoami().await.unwrap_err();
        assert_eq!(e.code, "offline");
        assert!(c.config_or_cached().await.is_err());
        assert!(!c.reachable(Duration::from_millis(200)).await);
        assert!(c.speed_down_url(10).is_err());
    }

    #[tokio::test]
    async fn unreachable_backend_uses_cache() {
        let dir = tmpdir("cache");
        // 127.0.0.1:9 (discard) refuses connections quickly.
        let c = ApiClient::new("http://127.0.0.1:9", &dir, "1.0.0", "MatchReady/1.0.0");
        assert!(c.config().await.is_err());
        let cfg = RemoteConfig {
            version: 3,
            regions: vec![],
            isps: vec![],
            streaming: serde_json::Value::Null,
            cities: None,
            min_app_version: Some("1.0.0".into()),
            latest_app_version: None,
            incident: None,
            stun: None,
            stability_targets: None,
        };
        c.write_cache("config.json", &cfg);
        let got = c.config_or_cached().await.unwrap();
        assert_eq!(got.version, 3);
        let inc = IncidentsResponse { active: vec![], recent: vec![] };
        c.write_cache("incidents.json", &inc);
        assert_eq!(c.incidents().await.unwrap(), inc);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn contract_shapes() {
        let s = ResultSummary {
            install_id: "u".into(),
            app_version: "1".into(),
            kind: CheckKind::Full,
            isp_asn: Some(17557),
            isp_id: Some("ptcl".into()),
            city: None,
            hour: 21,
            weekday: 5,
            regions: vec![ResultRegion { region_id: RegionId::Me, median_ms: Some(80.0), jitter_ms: None, loss_pct: Some(0.0), source: "estimate".into() }],
            bufferbloat_grade: Some("A".into()),
            score: 88.0,
            wired: true,
            at: "2026-12-21T00:00:00Z".into(),
        };
        let v = serde_json::to_value(&s).unwrap();
        for k in ["installId", "appVersion", "ispAsn", "ispId", "bufferbloatGrade", "wired"] {
            assert!(v.get(k).is_some(), "{k}");
        }
        assert_eq!(v["regions"][0]["regionId"], "me");
        let stats: CommunityStats = serde_json::from_str(
            r#"{"asn":17557,"city":"Lahore","regions":[{"regionId":"me","medianMs":82,"p25Ms":70,"p75Ms":95,"samples":40,"last30MinMedianMs":85,"byHour":[null,80]}],"bestTimeTonight":null,"updatedAt":"x"}"#,
        )
        .unwrap();
        assert_eq!(stats.regions[0].last30_min_median_ms, Some(85.0));
        let who: WhoAmI = serde_json::from_str(r#"{"asn":17557,"asName":"PTCL","ispId":"ptcl","brand":"PTCL","mobile":false,"city":"Lahore","country":"PK","ip":"1.2.3.4"}"#).unwrap();
        assert_eq!(who.isp_id.as_deref(), Some("ptcl"));
        let info: HashMap<String, Option<IpInfoEntry>> = serde_json::from_str(r#"{"1.1.1.1":{"asn":13335,"asName":"CLOUDFLARENET","city":null,"country":"US","owner":"Cloudflare"},"10.0.0.1":null}"#).unwrap();
        assert_eq!(info["1.1.1.1"].as_ref().unwrap().asn, Some(13335));
    }
}
