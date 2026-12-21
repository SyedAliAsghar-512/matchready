//! Who owns an IP (ASN, network name) and roughly where it is.
//! Order: in-memory cache → backend `POST /v1/ipinfo` (batches of 40) → RIPEstat
//! (`prefix-overview` for ASN/holder, `maxmind-geo-lite` for city/country). Offline → empty.
//! Private / non-routable addresses are never sent anywhere.

use crate::api::ApiClient;
use crate::config::NetConfig;
use crate::util::is_non_public;
use futures::stream::{self, StreamExt};
use serde::Deserialize;
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::Duration;

const RIPE_TIMEOUT: Duration = Duration::from_secs(8);
const RIPE_CONCURRENCY: usize = 8;

/// What we know about one address.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct IpMeta {
    pub asn: Option<u32>,
    pub as_name: Option<String>,
    pub owner: Option<String>,
    pub city: Option<String>,
    pub country: Option<String>,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
}

impl IpMeta {
    pub fn is_empty(&self) -> bool {
        self.asn.is_none() && self.city.is_none() && self.country.is_none()
    }
}

pub struct IpInfoResolver {
    cache: Mutex<HashMap<IpAddr, IpMeta>>,
}

impl Default for IpInfoResolver {
    fn default() -> Self {
        Self::new()
    }
}

impl IpInfoResolver {
    pub fn new() -> Self {
        Self { cache: Mutex::new(HashMap::new()) }
    }

    /// Look up many IPs; unknown ones are simply missing from the result.
    pub async fn lookup(&self, api: &ApiClient, http: &reqwest::Client, cfg: &NetConfig, ips: &[IpAddr]) -> HashMap<IpAddr, IpMeta> {
        let mut out: HashMap<IpAddr, IpMeta> = HashMap::new();
        let mut missing: Vec<IpAddr> = Vec::new();
        {
            let cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            for ip in ips {
                if is_non_public(*ip) || out.contains_key(ip) || missing.contains(ip) {
                    continue;
                }
                match cache.get(ip) {
                    Some(m) => {
                        out.insert(*ip, m.clone());
                    }
                    None => missing.push(*ip),
                }
            }
        }
        if missing.is_empty() {
            return out;
        }
        // 1) backend
        if api.is_configured() {
            let list: Vec<String> = missing.iter().map(|i| i.to_string()).collect();
            if let Ok(map) = api.ipinfo(&list).await {
                for (k, v) in map {
                    if let Ok(ip) = k.parse::<IpAddr>() {
                        let (lat, lon) = v.city.as_deref().and_then(|c| cfg.city_coords(c)).map(|(a, b)| (Some(a), Some(b))).unwrap_or((None, None));
                        let meta = IpMeta { asn: v.asn, as_name: v.as_name, owner: v.owner, city: v.city, country: v.country, lat, lon };
                        if !meta.is_empty() {
                            out.insert(ip, meta);
                        }
                    }
                }
            }
        }
        // 2) RIPEstat for whatever is still unknown
        let still: Vec<IpAddr> = missing.iter().copied().filter(|ip| !out.contains_key(ip)).collect();
        if !still.is_empty() {
            let results: Vec<(IpAddr, IpMeta)> = stream::iter(still)
                .map(|ip| async move { (ip, ripe_lookup(http, ip).await) })
                .buffer_unordered(RIPE_CONCURRENCY)
                .collect()
                .await;
            for (ip, meta) in results {
                if !meta.is_empty() {
                    out.insert(ip, meta);
                }
            }
        }
        // 3) Team Cymru (DNS over HTTPS) for addresses RIPEstat has no route for, e.g. Zenlayer
        let still: Vec<IpAddr> = missing.iter().copied().filter(|ip| out.get(ip).map(|m| m.asn.is_none()).unwrap_or(true)).collect();
        if !still.is_empty() {
            let results: Vec<(IpAddr, Option<(u32, Option<String>)>)> = stream::iter(still)
                .map(|ip| async move { (ip, cymru_lookup(http, ip).await) })
                .buffer_unordered(RIPE_CONCURRENCY)
                .collect()
                .await;
            for (ip, found) in results {
                if let Some((asn, holder)) = found {
                    let e = out.entry(ip).or_default();
                    e.asn = Some(asn);
                    e.owner = known_owner(asn).map(str::to_string).or_else(|| holder.as_deref().map(owner_from_holder));
                    e.as_name = holder;
                }
            }
        }
        // 4) known game-server ranges with no public owner still get a name and country
        for ip in &missing {
            if let Some(g) = cfg.game_host(*ip) {
                let e = out.entry(*ip).or_default();
                e.owner.get_or_insert_with(|| g.owner.clone());
                e.country.get_or_insert_with(|| g.country.clone());
            }
        }
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        for (ip, m) in &out {
            cache.insert(*ip, m.clone());
        }
        out
    }

    /// ASN + holder only (used for ISP detection from the public IP).
    pub async fn asn_of(&self, api: &ApiClient, http: &reqwest::Client, cfg: &NetConfig, ip: IpAddr) -> Option<IpMeta> {
        self.lookup(api, http, cfg, &[ip]).await.remove(&ip)
    }
}

#[derive(Deserialize)]
struct RipeEnvelope<T> {
    data: T,
}

#[derive(Deserialize)]
struct PrefixOverview {
    #[serde(default)]
    asns: Vec<RipeAsn>,
}

#[derive(Deserialize)]
struct RipeAsn {
    asn: u32,
    #[serde(default)]
    holder: Option<String>,
}

#[derive(Deserialize)]
struct GeoLite {
    #[serde(default)]
    located_resources: Vec<GeoResource>,
}

#[derive(Deserialize)]
struct GeoResource {
    #[serde(default)]
    locations: Vec<GeoLocation>,
}

#[derive(Deserialize)]
struct GeoLocation {
    #[serde(default)]
    country: Option<String>,
    #[serde(default)]
    city: Option<String>,
    #[serde(default)]
    latitude: Option<f64>,
    #[serde(default)]
    longitude: Option<f64>,
    #[serde(default)]
    covered_percentage: Option<f64>,
}

async fn ripe_lookup(http: &reqwest::Client, ip: IpAddr) -> IpMeta {
    let pfx_url = format!("https://stat.ripe.net/data/prefix-overview/data.json?resource={ip}&sourceapp=matchready");
    let geo_url = format!("https://stat.ripe.net/data/maxmind-geo-lite/data.json?resource={ip}&sourceapp=matchready");
    let (pfx, geo) = tokio::join!(fetch_json::<RipeEnvelope<PrefixOverview>>(http, &pfx_url), fetch_json::<RipeEnvelope<GeoLite>>(http, &geo_url));
    let mut meta = IpMeta::default();
    if let Some(p) = pfx {
        if let Some(a) = p.data.asns.first() {
            meta.asn = Some(a.asn);
            meta.as_name = a.holder.clone();
            meta.owner = known_owner(a.asn).map(str::to_string).or_else(|| a.holder.as_deref().map(owner_from_holder));
        }
    }
    if let Some(g) = geo {
        if let Some(loc) = best_location(&g.data) {
            meta.country = loc.country.clone().filter(|c| c.len() == 2 && c != "?");
            meta.city = loc.city.clone().filter(|c| !c.trim().is_empty());
            match (loc.latitude, loc.longitude) {
                (Some(la), Some(lo)) if !(la == 0.0 && lo == 0.0) && meta.country.is_some() => {
                    meta.lat = Some(la);
                    meta.lon = Some(lo);
                }
                _ => {}
            }
        }
    }
    meta
}

#[derive(Deserialize)]
struct DohAnswer {
    #[serde(default, rename = "Answer")]
    answer: Vec<DohRecord>,
}

#[derive(Deserialize)]
struct DohRecord {
    #[serde(default)]
    data: String,
}

async fn doh_txt(http: &reqwest::Client, name: &str) -> Option<String> {
    let url = format!("https://cloudflare-dns.com/dns-query?name={name}&type=TXT");
    let resp = tokio::time::timeout(RIPE_TIMEOUT, http.get(&url).header("accept", "application/dns-json").send()).await.ok()?.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = tokio::time::timeout(RIPE_TIMEOUT, resp.bytes()).await.ok()?.ok()?;
    let a: DohAnswer = serde_json::from_slice(&bytes).ok()?;
    a.answer.into_iter().map(|r| r.data.trim_matches('"').replace("\" \"", "")).find(|d| !d.is_empty())
}

/// Team Cymru IP-to-ASN: (asn, AS description). IPv4 only.
async fn cymru_lookup(http: &reqwest::Client, ip: IpAddr) -> Option<(u32, Option<String>)> {
    let IpAddr::V4(v4) = ip else { return None };
    let o = v4.octets();
    let origin = doh_txt(http, &format!("{}.{}.{}.{}.origin.asn.cymru.com", o[3], o[2], o[1], o[0])).await?;
    let asn = parse_cymru_origin(&origin)?;
    let desc = doh_txt(http, &format!("AS{asn}.asn.cymru.com")).await.and_then(|l| l.rsplit('|').next().map(|x| x.trim().to_string())).filter(|x| !x.is_empty());
    Some((asn, desc))
}

/// "21859 | 156.59.155.0/24 | SG | apnic | 1991-12-09" → 21859
pub fn parse_cymru_origin(line: &str) -> Option<u32> {
    line.split('|').next()?.split_whitespace().next()?.parse().ok()
}

fn best_location(g: &GeoLite) -> Option<&GeoLocation> {
    g.located_resources
        .iter()
        .flat_map(|r| r.locations.iter())
        .max_by(|a, b| a.covered_percentage.unwrap_or(0.0).total_cmp(&b.covered_percentage.unwrap_or(0.0)))
}

async fn fetch_json<T: serde::de::DeserializeOwned>(http: &reqwest::Client, url: &str) -> Option<T> {
    let resp = tokio::time::timeout(RIPE_TIMEOUT, http.get(url).send()).await.ok()?.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = tokio::time::timeout(RIPE_TIMEOUT, resp.bytes()).await.ok()?.ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// "CLOUDFLARENET - Cloudflare, Inc." → "Cloudflare, Inc."; "PTCL-AS-AP Pakistan Telecom..." → unchanged.
/// Friendly names for cloud / edge networks game servers run on.
pub fn known_owner(asn: u32) -> Option<&'static str> {
    Some(match asn {
        132203 | 45090 | 132591 | 133929 => "Tencent Cloud",
        139341 => "ACE (Tencent edge)",
        21859 => "Zenlayer",
        136907 => "Huawei Cloud",
        16509 | 14618 => "AWS",
        45102 | 37963 => "Alibaba Cloud",
        15169 | 396982 => "Google Cloud",
        8075 => "Microsoft Azure",
        63949 => "Akamai (Linode)",
        20940 | 16625 => "Akamai",
        13335 => "Cloudflare",
        31898 => "Oracle Cloud",
        28885 => "Omantel",
        _ => return None,
    })
}

pub fn owner_from_holder(holder: &str) -> String {
    match holder.split_once(" - ") {
        Some((_, rest)) if !rest.trim().is_empty() => rest.trim().to_string(),
        _ => holder.trim().to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cymru_origin_parsing() {
        assert_eq!(parse_cymru_origin("21859 | 156.59.155.0/24 | SG | apnic | 1991-12-09"), Some(21859));
        assert_eq!(parse_cymru_origin("132203 4134 | 1.2.3.0/24 | CN | apnic | 2010-01-01"), Some(132203));
        assert_eq!(parse_cymru_origin(""), None);
    }

    #[test]
    fn holder_parsing() {
        assert_eq!(owner_from_holder("CLOUDFLARENET - Cloudflare, Inc."), "Cloudflare, Inc.");
        assert_eq!(owner_from_holder("PTCL-AS-AP Pakistan Telecommuication company limited"), "PTCL-AS-AP Pakistan Telecommuication company limited");
        assert_eq!(owner_from_holder("X - "), "X -");
    }

    #[test]
    fn geo_parsing() {
        let g: RipeEnvelope<GeoLite> = serde_json::from_str(
            r#"{"data":{"located_resources":[{"resource":"x","locations":[{"country":"PK","city":"Karachi","latitude":24.9,"longitude":67.0,"covered_percentage":60.0},{"country":"AE","city":"Dubai","latitude":25.2,"longitude":55.3,"covered_percentage":40.0}]}]}}"#,
        )
        .unwrap();
        let loc = best_location(&g.data).unwrap();
        assert_eq!(loc.city.as_deref(), Some("Karachi"));
        let p: RipeEnvelope<PrefixOverview> = serde_json::from_str(r#"{"data":{"asns":[{"asn":17557,"holder":"PKTELECOM-AS-PK Pakistan Telecommunication Company Limited"}]}}"#).unwrap();
        assert_eq!(p.data.asns[0].asn, 17557);
    }

    #[tokio::test]
    async fn private_addresses_are_never_looked_up() {
        let r = IpInfoResolver::new();
        let api = ApiClient::new("", &std::env::temp_dir(), "1", "t");
        let http = reqwest::Client::new();
        let cfg = NetConfig::bundled();
        let out = r.lookup(&api, &http, &cfg, &["192.168.1.1".parse().unwrap(), "100.64.1.1".parse().unwrap(), "10.0.0.1".parse().unwrap()]).await;
        assert!(out.is_empty());
    }
}
