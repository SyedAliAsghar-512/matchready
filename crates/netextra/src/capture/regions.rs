//! Region assignment for server-list captures, from independent clues:
//! 1. the game's own ping numbers (OCR / typed) — closest-RTT unique matching;
//! 2. owner + city of the IP (caller-provided lookup);
//! 3. physics: light in fibre needs at least `distance_km / 100` ms round trip, so a server
//!    that answers faster than `distance/100 − 2 ms` cannot be in that city;
//! 4. seen in both rounds of the server list.
//!
//! Low pings: an RTT of `r` ms puts the server within about `r × 100` km. When a measured RTT
//! (or the game's own number) is below the physics minimum for the region's usual city (e.g.
//! 14 ms "Middle East" from Lahore is impossible for Riyadh), a clue explains where the server
//! can be and the nearest known data center inside that radius (or the IP lookup's city) is
//! preferred. City coordinates come from both lists in `shared/config/cities.json`
//! (Pakistani cities and data centers), so a server inside Pakistan passes the physics check.

use crate::util::haversine_km;
use mrtypes::{Confidence, GamePingReading, RegionId};
use serde::Deserialize;
use std::future::Future;
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::OnceLock;

/// What a lookup service knows about an IP (owner, network, location).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct IpOwnerInfo {
    /// Network owner, e.g. "Tencent Cloud".
    pub owner: Option<String>,
    /// Autonomous system number.
    pub asn: Option<u32>,
    /// City, e.g. "Frankfurt".
    pub city: Option<String>,
    /// ISO country code, e.g. "DE".
    pub country: Option<String>,
    /// Latitude, when known.
    pub lat: Option<f64>,
    /// Longitude, when known.
    pub lon: Option<f64>,
}

/// Boxed future returned by [`IpInfoLookup::lookup`].
pub type LookupFuture<'a> = Pin<Box<dyn Future<Output = Option<IpOwnerInfo>> + Send + 'a>>;

/// Caller-provided IP information source (backend `whois` endpoint, cache, ...).
pub trait IpInfoLookup: Send + Sync {
    /// Look up one IP. Return `None` when unknown.
    fn lookup<'a>(&'a self, ip: IpAddr) -> LookupFuture<'a>;
}

/// A city with coordinates.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct CityPoint {
    /// Name ("Karachi", "Frankfurt").
    #[serde(alias = "city")]
    pub name: String,
    /// Latitude.
    pub lat: f64,
    /// Longitude.
    pub lon: f64,
}

/// `shared/config/cities.json`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CitiesConfig {
    /// Pakistani cities the user can choose.
    #[serde(default)]
    pub pakistan: Vec<CityPoint>,
    /// Known game / cloud data-center cities.
    #[serde(default)]
    pub data_centers: Vec<CityPoint>,
}

static BUILTIN: OnceLock<CitiesConfig> = OnceLock::new();

/// The bundled copy of `shared/config/cities.json` (compiled in).
pub fn builtin_cities() -> &'static CitiesConfig {
    BUILTIN.get_or_init(|| {
        serde_json::from_str(include_str!("../../../../shared/config/cities.json"))
            .unwrap_or(CitiesConfig { pakistan: vec![], data_centers: vec![] })
    })
}

/// A region's assumed location (`shared/config/regions.json`: id, likelyCity, lat, lon).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionAnchor {
    /// Region.
    pub id: RegionId,
    /// "Middle East".
    #[serde(default)]
    pub name: String,
    /// Free-text likely city from the config.
    #[serde(default)]
    pub likely_city: Option<String>,
    /// Latitude of the assumed city.
    pub lat: f64,
    /// Longitude of the assumed city.
    pub lon: f64,
}

#[derive(Deserialize)]
struct RegionsFile {
    regions: Vec<RegionAnchor>,
}

static ANCHORS: OnceLock<Vec<RegionAnchor>> = OnceLock::new();

/// Region anchors from the bundled `shared/config/regions.json` (fallback: built-in table).
pub fn builtin_region_anchors() -> &'static [RegionAnchor] {
    ANCHORS.get_or_init(|| {
        let parsed: Option<RegionsFile> = serde_json::from_str(include_str!("../../../../shared/config/regions.json")).ok();
        match parsed {
            Some(f) if !f.regions.is_empty() => f.regions,
            _ => [
                (RegionId::Me, 24.71, 46.68),
                (RegionId::Asia, 1.35, 103.82),
                (RegionId::Eu, 50.11, 8.68),
                (RegionId::Krjp, 37.57, 126.98),
                (RegionId::Na, 38.95, -77.45),
                (RegionId::Sa, -23.55, -46.63),
                (RegionId::Af, -26.2, 28.05),
            ]
            .iter()
            .map(|(id, lat, lon)| RegionAnchor { id: *id, name: id.display_name().into(), likely_city: None, lat: *lat, lon: *lon })
            .collect(),
        }
    })
}

/// Name and coordinates of the city a region is usually assumed to be in. The name is the
/// data-center city at those coordinates (e.g. "Riyadh"), else the config's likely city.
pub fn region_anchor(region: RegionId, cities: &CitiesConfig) -> Option<(String, (f64, f64))> {
    let a = builtin_region_anchors().iter().find(|a| a.id == region)?;
    let at = (a.lat, a.lon);
    let name = cities
        .data_centers
        .iter()
        .map(|c| (haversine_km(at, (c.lat, c.lon)), c))
        .filter(|(d, _)| *d <= 50.0)
        .min_by(|x, y| x.0.total_cmp(&y.0))
        .map(|(_, c)| c.name.clone())
        .or_else(|| a.likely_city.clone())
        .unwrap_or_else(|| region.display_name().to_string());
    Some((name, at))
}

/// What a too-low ping says about where a server can be.
#[derive(Debug, Clone, PartialEq)]
pub struct DistanceInference {
    /// The ping used (ms).
    pub rtt_ms: f64,
    /// Furthest the server can be from the user (km) = rtt × 100.
    pub max_km: f64,
    /// The city ruled out (e.g. "Riyadh").
    pub ruled_out: String,
    /// Known data centers inside the radius: this region's first (nearest first), then those
    /// inside Pakistan.
    pub nearby: Vec<String>,
    /// A Pakistani city is inside the radius.
    pub inside_pakistan: bool,
    /// Best guess: the nearest known data center in the radius, else "Pakistan".
    pub likely: Option<String>,
    /// Plain-English clue.
    pub clue: String,
}

fn fmt_km(km: f64) -> String {
    let r = ((km / 100.0).round() * 100.0).max(100.0) as u64;
    let s = r.to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// If `rtt_ms` is below the physics minimum from `user` to the assumed city (`assumed`, with
/// 2 ms tolerance), explain where the server must be instead. `region` restricts suggested
/// data centers to that region.
pub fn infer_distance(rtt_ms: f64, user: (f64, f64), assumed: (&str, (f64, f64)), region: Option<RegionId>, cities: &CitiesConfig) -> Option<DistanceInference> {
    if !rtt_ms.is_finite() || rtt_ms <= 0.0 {
        return None;
    }
    let min = physics_min_ms(user, assumed.1);
    if rtt_ms >= min - 2.0 {
        return None;
    }
    let max_km = rtt_ms * 100.0;
    let is_pk = |name: &str| cities.pakistan.iter().any(|p| p.name.eq_ignore_ascii_case(name));
    let within = |list: Vec<&CityPoint>| -> Vec<(f64, String)> {
        let mut v: Vec<(f64, String)> = list
            .into_iter()
            .filter(|c| !c.name.eq_ignore_ascii_case(assumed.0))
            .map(|c| (haversine_km(user, (c.lat, c.lon)), c.name.clone()))
            .filter(|(d, _)| *d <= max_km)
            .collect();
        v.sort_by(|a, b| a.0.total_cmp(&b.0));
        v.dedup_by(|a, b| a.1 == b.1);
        v
    };
    // data centers of this region, and data centers inside Pakistan (possible for any region)
    let region_dcs = within(
        cities
            .data_centers
            .iter()
            .filter(|c| !is_pk(&c.name) && (region.is_none() || region_for_city(&c.name) == region))
            .collect(),
    );
    let pk_dcs = within(cities.data_centers.iter().filter(|c| is_pk(&c.name)).collect());
    let inside_pakistan = !pk_dcs.is_empty() || cities.pakistan.iter().any(|c| haversine_km(user, (c.lat, c.lon)) <= max_km);
    let mut where_ = region_dcs.iter().take(3).map(|x| x.1.clone()).collect::<Vec<_>>().join("/");
    if inside_pakistan {
        let pk = match pk_dcs.first() {
            Some((_, n)) => format!("inside Pakistan ({n})"),
            None => "inside Pakistan".to_string(),
        };
        if where_.is_empty() {
            where_ = pk;
        } else {
            where_ = format!("{where_} or {pk}");
        }
    }
    if where_.is_empty() {
        where_ = "somewhere closer".into();
    }
    // prefer the nearest known data center inside the radius
    let nearest = region_dcs.iter().chain(pk_dcs.iter()).min_by(|a, b| a.0.total_cmp(&b.0)).map(|x| x.1.clone());
    let likely = nearest.or_else(|| inside_pakistan.then(|| "Pakistan".to_string()));
    let nearby: Vec<String> = region_dcs.into_iter().chain(pk_dcs).map(|x| x.1).collect();
    let clue = format!(
        "{} ms means this server is within about {} km \u{2014} likely {where_}, not {}",
        rtt_ms.round() as i64,
        fmt_km(max_km),
        assumed.0
    );
    Some(DistanceInference { rtt_ms, max_km, ruled_out: assumed.0.to_string(), nearby, inside_pakistan, likely, clue })
}

/// Check the game's own numbers against physics (e.g. "Middle East 14 ms" from Lahore cannot
/// be Riyadh). Returns one inference per region reading that is too fast for its usual city.
pub fn reading_inferences(reading: &GamePingReading, user: (f64, f64), cities: &CitiesConfig) -> Vec<(RegionId, DistanceInference)> {
    reading
        .regions
        .iter()
        .filter_map(|r| {
            let ms = r.ms?;
            let (name, at) = region_anchor(r.region_id, cities)?;
            infer_distance(ms, user, (&name, at), Some(r.region_id), cities).map(|i| (r.region_id, i))
        })
        .collect()
}

impl CitiesConfig {
    /// Parse a cities.json document (for a remotely updated copy).
    pub fn from_json(s: &str) -> Result<Self, mrtypes::AppError> {
        serde_json::from_str(s).map_err(|e| mrtypes::AppError::new("bad-config", format!("cities.json: {e}")))
    }
    /// Coordinates of a city (Pakistani city or data center), case-insensitive.
    pub fn coords(&self, name: &str) -> Option<(f64, f64)> {
        let n = name.trim().to_ascii_lowercase();
        self.pakistan
            .iter()
            .chain(self.data_centers.iter())
            .find(|c| c.name.to_ascii_lowercase() == n)
            .map(|c| (c.lat, c.lon))
    }
}

/// Region for a data-center city.
pub fn region_for_city(city: &str) -> Option<RegionId> {
    let c = city.trim().to_ascii_lowercase();
    let table: &[(&[&str], RegionId)] = &[
        // Pakistan: PUBG MOBILE runs servers here (Zenlayer, Karachi, seen in real captures).
        // Which in-game region lists them isn't published, so results ask the player to confirm.
        (&["riyadh", "jeddah", "dammam", "dubai", "uae", "abu dhabi", "fujairah", "muscat", "salalah", "bahrain", "manama", "doha", "kuwait", "kuwait city", "amman", "baghdad", "karachi", "lahore", "islamabad", "rawalpindi"], RegionId::Me),
        (&["mumbai", "delhi", "new delhi", "chennai", "bangalore", "hyderabad", "singapore", "hong kong", "bangkok", "jakarta", "kuala lumpur", "taipei", "manila", "ho chi minh city", "hanoi", "dhaka", "colombo", "guangzhou", "shenzhen", "shanghai"], RegionId::Asia),
        (&["frankfurt", "marseille", "london", "amsterdam", "paris", "stockholm", "warsaw", "milan", "madrid", "dublin", "istanbul", "vienna", "zurich", "brussels", "helsinki", "moscow"], RegionId::Eu),
        (&["seoul", "tokyo", "osaka", "busan"], RegionId::Krjp),
        (&["virginia", "ashburn", "silicon valley", "santa clara", "san jose", "los angeles", "dallas", "chicago", "new york", "seattle", "toronto", "montreal", "miami", "atlanta"], RegionId::Na),
        (&["são paulo", "sao paulo", "santiago", "buenos aires", "bogota", "bogotá", "lima", "rio de janeiro"], RegionId::Sa),
        (&["cape town", "johannesburg", "lagos", "cairo", "nairobi", "casablanca"], RegionId::Af),
    ];
    table.iter().find(|(names, _)| names.contains(&c.as_str())).map(|(_, r)| *r)
}

/// ISO country of a known data-center city (for estimated locations).
pub fn country_for_city(city: &str) -> Option<&'static str> {
    let c = city.trim().to_ascii_lowercase();
    let t: &[(&str, &str)] = &[
        ("riyadh", "SA"), ("jeddah", "SA"), ("dammam", "SA"), ("dubai", "AE"), ("uae", "AE"), ("abu dhabi", "AE"), ("fujairah", "AE"),
        ("muscat", "OM"), ("salalah", "OM"), ("karachi", "PK"), ("lahore", "PK"), ("islamabad", "PK"), ("rawalpindi", "PK"), ("bahrain", "BH"), ("manama", "BH"), ("doha", "QA"), ("kuwait", "KW"), ("kuwait city", "KW"),
        ("mumbai", "IN"), ("singapore", "SG"), ("hong kong", "HK"), ("frankfurt", "DE"), ("marseille", "FR"), ("london", "GB"),
        ("seoul", "KR"), ("tokyo", "JP"), ("virginia", "US"), ("silicon valley", "US"), ("são paulo", "BR"), ("sao paulo", "BR"),
        ("cape town", "ZA"), ("johannesburg", "ZA"), ("lagos", "NG"),
    ];
    t.iter().find(|(n, _)| *n == c).map(|(_, cc)| *cc)
}

/// Region for an ISO country code.
pub fn region_for_country(cc: &str) -> Option<RegionId> {
    let c = cc.trim().to_ascii_uppercase();
    let r = match c.as_str() {
        "SA" | "AE" | "OM" | "BH" | "QA" | "KW" | "IQ" | "JO" | "IL" | "LB" | "PK" => RegionId::Me,
        "IN" | "SG" | "HK" | "TH" | "MY" | "ID" | "VN" | "PH" | "TW" | "BD" | "LK" | "CN" | "MO" | "KH" | "MM" | "NP" => RegionId::Asia,
        "DE" | "FR" | "GB" | "UK" | "NL" | "IE" | "SE" | "PL" | "IT" | "ES" | "FI" | "AT" | "CH" | "BE" | "TR" | "RU" | "NO" | "DK" | "CZ" | "RO" | "PT" | "UA" => RegionId::Eu,
        "KR" | "JP" => RegionId::Krjp,
        "US" | "CA" | "MX" => RegionId::Na,
        "BR" | "CL" | "AR" | "CO" | "PE" | "UY" | "EC" => RegionId::Sa,
        "ZA" | "NG" | "EG" | "KE" | "MA" | "GH" | "TN" | "DZ" => RegionId::Af,
        _ => return None,
    };
    Some(r)
}

/// Physics minimum RTT (ms) between two points.
pub fn physics_min_ms(a: (f64, f64), b: (f64, f64)) -> f64 {
    haversine_km(a, b) / 100.0
}

/// A measured server to be placed in a region.
#[derive(Debug, Clone, PartialEq)]
pub struct Measured {
    /// Server IP.
    pub ip: IpAddr,
    /// Median RTT (ms).
    pub rtt_ms: Option<f64>,
    /// Seen in both rounds of the server list.
    pub both_rounds: bool,
    /// Lookup result.
    pub info: Option<IpOwnerInfo>,
}

/// Final placement of one server.
#[derive(Debug, Clone, PartialEq)]
pub struct Placement {
    /// Server IP.
    pub ip: IpAddr,
    /// Region.
    pub region: RegionId,
    /// Confidence.
    pub confidence: Confidence,
    /// Plain-English clues.
    pub clues: Vec<String>,
    /// Estimated city when the IP lookup has none (or an impossible one): nearest data
    /// center inside the ping radius, or "Pakistan".
    pub likely_city: Option<String>,
}

fn fmt_ms(v: f64) -> String {
    format!("{} ms", v.round() as i64)
}

/// Closest-RTT unique matching between measured servers and game readings. Pairs are taken
/// in order of smallest difference; a pair counts only if the difference is within
/// max(15 ms, 25 %). Returns (server index, region, game ms).
pub fn match_game_numbers(servers: &[Measured], reading: &GamePingReading) -> Vec<(usize, RegionId, f64)> {
    let mut pairs: Vec<(f64, usize, RegionId, f64)> = Vec::new();
    for (i, s) in servers.iter().enumerate() {
        let Some(rtt) = s.rtt_ms else { continue };
        for r in &reading.regions {
            let Some(g) = r.ms else { continue };
            let diff = (rtt - g).abs();
            if diff <= (0.25 * g).max(15.0) {
                pairs.push((diff, i, r.region_id, g));
            }
        }
    }
    pairs.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut used_s = vec![false; servers.len()];
    let mut used_r: Vec<RegionId> = Vec::new();
    let mut out = Vec::new();
    for (_, i, region, g) in pairs {
        if used_s[i] || used_r.contains(&region) {
            continue;
        }
        used_s[i] = true;
        used_r.push(region);
        out.push((i, region, g));
    }
    out
}

/// Combine all clues and place servers in regions (at most one server per region).
pub fn place_servers(
    servers: &[Measured],
    reading: Option<&GamePingReading>,
    user_location: Option<(f64, f64)>,
    cities: &CitiesConfig,
) -> Vec<Placement> {
    let game = reading.map(|r| match_game_numbers(servers, r)).unwrap_or_default();
    let mut placed: Vec<(Placement, f64)> = Vec::new();
    for (i, s) in servers.iter().enumerate() {
        let mut clues: Vec<String> = Vec::new();
        if s.both_rounds {
            clues.push("Seen in both rounds of the server list".into());
        }
        // location clue
        let mut loc_region: Option<RegionId> = None;
        let mut physics_ok = true;
        if let Some(info) = &s.info {
            let mut owner = String::new();
            if let Some(o) = &info.owner {
                owner.push_str(o);
            }
            if let Some(a) = info.asn {
                owner.push_str(&format!(" (AS{a})"));
            }
            let place = [info.city.clone(), info.country.clone()].into_iter().flatten().collect::<Vec<_>>().join(", ");
            if !owner.is_empty() || !place.is_empty() {
                clues.push(format!("Owner: {}{}", if owner.is_empty() { "unknown".into() } else { owner.trim().to_string() }, if place.is_empty() { String::new() } else { format!(", {place}") }));
            }
            loc_region = info.city.as_deref().and_then(region_for_city).or_else(|| info.country.as_deref().and_then(region_for_country));
            let coords = match (info.lat, info.lon) {
                (Some(a), Some(b)) => Some((a, b)),
                _ => info.city.as_deref().and_then(|c| cities.coords(c)),
            };
            if let (Some(user), Some(dc), Some(rtt)) = (user_location, coords, s.rtt_ms) {
                let min = physics_min_ms(user, dc);
                let city = info.city.clone().unwrap_or_else(|| "that location".into());
                if rtt < min - 2.0 {
                    physics_ok = false;
                    clues.push(format!("Too fast for {city}: needs at least {}, measured {}; the location data is probably wrong", fmt_ms(min), fmt_ms(rtt)));
                } else {
                    clues.push(format!("Physics check passed: {city} needs at least {}, measured {}", fmt_ms(min), fmt_ms(rtt)));
                }
            }
        }
        let info_city: Option<(String, (f64, f64))> = s.info.as_ref().and_then(|info| {
            let city = info.city.clone()?;
            let at = match (info.lat, info.lon) {
                (Some(a), Some(b)) => Some((a, b)),
                _ => cities.coords(&city),
            }?;
            Some((city, at))
        });
        let loc_region = if physics_ok { loc_region } else { None };
        let game_hit = game.iter().find(|g| g.0 == i);
        let (region, confidence) = match (game_hit, loc_region) {
            (Some(&(_, gr, gms)), lr) => {
                clues.push(format!(
                    "Game shows {} for {}; we measured {}",
                    fmt_ms(gms),
                    gr.display_name(),
                    s.rtt_ms.map(fmt_ms).unwrap_or_else(|| "no reply".into())
                ));
                let close = s.rtt_ms.map(|r| (r - gms).abs() <= 10.0).unwrap_or(false);
                let conf = match lr {
                    Some(l) if l == gr && physics_ok => Confidence::High,
                    Some(l) if l != gr => {
                        clues.push(format!("Location data says {}, which does not match the game's numbers", l.display_name()));
                        Confidence::Low
                    }
                    _ if close && s.both_rounds => Confidence::High,
                    _ => Confidence::Medium,
                };
                (gr, conf)
            }
            (None, Some(lr)) => (lr, if s.both_rounds { Confidence::Medium } else { Confidence::Low }),
            (None, None) => continue,
        };
        // low-ping inference: is the ping too fast for where this region usually is?
        let mut likely_city = None;
        let ping = s.rtt_ms.or_else(|| game_hit.map(|g| g.2));
        if let (Some(user), Some(ping)) = (user_location, ping) {
            let assumed = match (&info_city, physics_ok) {
                (Some((c, at)), false) => Some((c.clone(), *at)),
                (Some(_), true) => None, // the lookup's city is physically possible: keep it
                (None, _) => region_anchor(region, cities),
            };
            if let Some((name, at)) = assumed {
                if let Some(inf) = infer_distance(ping, user, (&name, at), Some(region), cities) {
                    clues.push(inf.clue.clone());
                    likely_city = inf.likely.clone();
                }
            }
        }
        let rank = match confidence {
            Confidence::High => 3.0,
            Confidence::Medium => 2.0,
            Confidence::Low => 1.0,
        } * 10_000.0
            - s.rtt_ms.unwrap_or(9_999.0);
        placed.push((Placement { ip: s.ip, region, confidence, clues, likely_city }, rank));
    }
    // one server per region: keep the strongest
    placed.sort_by(|a, b| b.1.total_cmp(&a.1));
    let mut out: Vec<Placement> = Vec::new();
    for (p, _) in placed {
        if out.iter().any(|x| x.region == p.region) {
            continue;
        }
        out.push(p);
    }
    out.sort_by_key(|p| RegionId::ALL.iter().position(|r| *r == p.region).unwrap_or(99));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use mrtypes::GameRegionReading;

    fn m(ip: &str, rtt: f64, both: bool, info: Option<IpOwnerInfo>) -> Measured {
        Measured { ip: ip.parse().unwrap(), rtt_ms: Some(rtt), both_rounds: both, info }
    }

    fn info(city: &str, cc: &str) -> IpOwnerInfo {
        IpOwnerInfo { owner: Some("Tencent Cloud".into()), asn: Some(132203), city: Some(city.into()), country: Some(cc.into()), lat: None, lon: None }
    }

    fn reading(v: &[(RegionId, f64)]) -> GamePingReading {
        GamePingReading {
            source: "ocr-file".into(),
            at: "2026-12-21T00:00:00.000Z".into(),
            regions: v.iter().map(|(r, ms)| GameRegionReading { region_id: *r, ms: Some(*ms), raw_label: r.display_name().into() }).collect(),
            raw_text: None,
        }
    }

    const KARACHI: (f64, f64) = (24.86, 67.01);

    #[test]
    fn builtin_cities_load() {
        let c = builtin_cities();
        assert!(c.pakistan.len() >= 20);
        assert!(c.coords("Karachi").is_some());
        assert!(c.coords("frankfurt").is_some());
        assert!(c.coords("Atlantis").is_none());
    }

    #[test]
    fn region_tables() {
        assert_eq!(region_for_city("Riyadh"), Some(RegionId::Me));
        assert_eq!(region_for_city("Frankfurt"), Some(RegionId::Eu));
        assert_eq!(region_for_city("São Paulo"), Some(RegionId::Sa));
        assert_eq!(region_for_city("Gotham"), None);
        assert_eq!(region_for_country("ae"), Some(RegionId::Me));
        assert_eq!(region_for_country("JP"), Some(RegionId::Krjp));
        assert_eq!(region_for_country("ZZ"), None);
    }

    #[test]
    fn physics_numbers() {
        let fra = builtin_cities().coords("Frankfurt").unwrap();
        let min = physics_min_ms(KARACHI, fra);
        // Karachi to Frankfurt is about 5,680 km great-circle
        assert!((min - 56.8).abs() < 1.0, "{min}");
    }

    #[test]
    fn game_matching_is_unique_and_closest() {
        let servers = vec![m("43.1.1.1", 50.0, true, None), m("43.2.2.2", 97.0, true, None), m("43.3.3.3", 150.0, true, None)];
        let r = reading(&[(RegionId::Me, 52.0), (RegionId::Asia, 98.0), (RegionId::Eu, 148.0), (RegionId::Na, 262.0)]);
        let mut g = match_game_numbers(&servers, &r);
        g.sort_by_key(|x| x.0);
        assert_eq!(g.iter().map(|x| x.1).collect::<Vec<_>>(), vec![RegionId::Me, RegionId::Asia, RegionId::Eu]);
        // too far apart => no match
        let r = reading(&[(RegionId::Na, 262.0)]);
        assert!(match_game_numbers(&servers, &r).is_empty());
    }

    #[test]
    fn all_clues_agree_high() {
        let servers = vec![m("43.1.1.1", 51.0, true, Some(info("Dubai", "AE"))), m("43.3.3.3", 150.0, true, Some(info("Frankfurt", "DE")))];
        let r = reading(&[(RegionId::Me, 52.0), (RegionId::Eu, 148.0)]);
        let p = place_servers(&servers, Some(&r), Some(KARACHI), builtin_cities());
        assert_eq!(p.len(), 2);
        assert_eq!(p[0].region, RegionId::Me);
        assert_eq!(p[0].confidence, Confidence::High);
        assert!(p[0].clues.iter().any(|c| c.starts_with("Game shows 52 ms for Middle East")));
        assert!(p[0].clues.iter().any(|c| c.starts_with("Physics check passed")));
        assert!(p[0].clues.iter().any(|c| c.contains("Owner: Tencent Cloud (AS132203), Dubai, AE")));
        assert_eq!(p[1].region, RegionId::Eu);
    }

    #[test]
    fn impossible_location_is_ignored() {
        // claims Frankfurt but answers in 20 ms from Karachi: physics says no
        let servers = vec![m("43.9.9.9", 20.0, true, Some(info("Frankfurt", "DE")))];
        let p = place_servers(&servers, None, Some(KARACHI), builtin_cities());
        assert!(p.is_empty(), "{p:?}");
        // with game numbers it is placed by the game, location ignored
        let r = reading(&[(RegionId::Me, 22.0)]);
        let p = place_servers(&servers, Some(&r), Some(KARACHI), builtin_cities());
        assert_eq!(p[0].region, RegionId::Me);
        assert!(p[0].clues.iter().any(|c| c.starts_with("Too fast for Frankfurt")));
    }

    #[test]
    fn conflicting_location_lowers_confidence() {
        let servers = vec![m("43.1.1.1", 140.0, true, Some(info("Mumbai", "IN")))];
        let r = reading(&[(RegionId::Eu, 140.0)]);
        let p = place_servers(&servers, Some(&r), Some(KARACHI), builtin_cities());
        assert_eq!(p[0].region, RegionId::Eu);
        assert_eq!(p[0].confidence, Confidence::Low);
    }

    const LAHORE: (f64, f64) = (31.55, 74.34);

    /// Fixed city list so exact clue texts do not depend on edits to the shared config.
    fn test_cities() -> CitiesConfig {
        let c = |n: &str, lat: f64, lon: f64| CityPoint { name: n.into(), lat, lon };
        CitiesConfig {
            pakistan: vec![c("Karachi", 24.86, 67.01), c("Lahore", 31.55, 74.34), c("Islamabad", 33.68, 73.05)],
            data_centers: vec![
                c("Riyadh", 24.71, 46.68),
                c("Dubai", 25.2, 55.27),
                c("UAE", 24.45, 54.38),
                c("Muscat", 23.59, 58.41),
                c("Bahrain", 26.07, 50.56),
                c("Mumbai", 19.08, 72.88),
                c("Singapore", 1.35, 103.82),
                c("Frankfurt", 50.11, 8.68),
            ],
        }
    }

    #[test]
    fn anchors_from_regions_json() {
        let (name, at) = region_anchor(RegionId::Me, builtin_cities()).unwrap();
        assert_eq!(name, "Riyadh");
        assert!((at.0 - 24.71).abs() < 0.01);
        assert_eq!(region_anchor(RegionId::Eu, builtin_cities()).unwrap().0, "Frankfurt");
        assert_eq!(builtin_region_anchors().len(), 7);
    }

    #[test]
    fn low_ping_inference_lahore_middle_east() {
        // 14 ms "Middle East" from Lahore: Riyadh needs ~28 ms, so the server is much closer
        let cities = test_cities();
        let (name, at) = region_anchor(RegionId::Me, &cities).unwrap();
        let inf = infer_distance(14.0, LAHORE, (&name, at), Some(RegionId::Me), &cities).unwrap();
        assert_eq!(inf.max_km, 1400.0);
        assert!(inf.inside_pakistan);
        assert_eq!(inf.likely.as_deref(), Some("Pakistan"));
        assert_eq!(inf.clue, "14 ms means this server is within about 1,400 km \u{2014} likely inside Pakistan, not Riyadh");
        // a normal ping is not flagged
        assert!(infer_distance(45.0, LAHORE, (&name, at), Some(RegionId::Me), &cities).is_none());
    }

    #[test]
    fn low_ping_inference_karachi_prefers_nearest_gulf_dc() {
        let cities = test_cities();
        let (name, at) = region_anchor(RegionId::Me, &cities).unwrap();
        let inf = infer_distance(14.0, KARACHI, (&name, at), Some(RegionId::Me), &cities).unwrap();
        assert_eq!(inf.nearby, vec!["Muscat", "Dubai", "UAE"], "Mumbai is Asia, Bahrain is too far");
        assert_eq!(inf.likely.as_deref(), Some("Muscat"));
        assert_eq!(inf.clue, "14 ms means this server is within about 1,400 km \u{2014} likely Muscat/Dubai/UAE or inside Pakistan, not Riyadh");
    }

    #[test]
    fn pakistani_data_centers_are_preferred_when_closest() {
        let mut cities = test_cities();
        cities.data_centers.push(CityPoint { name: "Lahore".into(), lat: 31.55, lon: 74.34 });
        cities.data_centers.push(CityPoint { name: "Karachi".into(), lat: 24.86, lon: 67.01 });
        let (name, at) = region_anchor(RegionId::Me, &cities).unwrap();
        let inf = infer_distance(14.0, LAHORE, (&name, at), Some(RegionId::Me), &cities).unwrap();
        assert_eq!(inf.likely.as_deref(), Some("Lahore"));
        assert_eq!(inf.clue, "14 ms means this server is within about 1,400 km \u{2014} likely inside Pakistan (Lahore), not Riyadh");
        // with the real shared config the answer is also inside Pakistan
        let real = infer_distance(14.0, LAHORE, (&name, at), Some(RegionId::Me), builtin_cities()).unwrap();
        assert!(real.inside_pakistan && real.clue.ends_with("not Riyadh"));
    }

    #[test]
    fn game_reading_inferences() {
        let r = reading(&[(RegionId::Me, 14.0), (RegionId::Asia, 85.0), (RegionId::Eu, 140.0)]);
        let infs = reading_inferences(&r, LAHORE, &test_cities());
        assert_eq!(infs.len(), 1);
        assert_eq!(infs[0].0, RegionId::Me);
        assert!(infs[0].1.clue.contains("not Riyadh"));
    }

    #[test]
    fn server_in_pakistan_passes_physics() {
        // lookup says Karachi (from the "pakistan" list); 12 ms from Lahore is possible
        let servers = vec![m("43.8.8.8", 12.0, true, Some(info("Karachi", "PK")))];
        let r = reading(&[(RegionId::Me, 13.0)]);
        let p = place_servers(&servers, Some(&r), Some(LAHORE), &test_cities());
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].region, RegionId::Me);
        assert!(p[0].clues.iter().any(|c| c.starts_with("Physics check passed: Karachi")), "{:?}", p[0].clues);
        assert!(!p[0].clues.iter().any(|c| c.contains("not Riyadh")), "the lookup's own city is used, not the region's usual city");
        assert_eq!(p[0].likely_city, None);
    }

    #[test]
    fn low_measured_ping_adds_clue_and_likely_city() {
        let cities = test_cities();
        // no lookup: game says Middle East 15 ms, we measured 14 ms from Karachi
        let servers = vec![m("43.8.8.9", 14.0, true, None)];
        let r = reading(&[(RegionId::Me, 15.0)]);
        let p = place_servers(&servers, Some(&r), Some(KARACHI), &cities);
        assert_eq!(p[0].region, RegionId::Me);
        assert!(p[0].clues.iter().any(|c| c.contains("within about 1,400 km") && c.ends_with("not Riyadh")), "{:?}", p[0].clues);
        assert_eq!(p[0].likely_city.as_deref(), Some("Muscat"));
        // impossible lookup city: inference names it
        let servers = vec![m("43.8.8.7", 14.0, true, Some(info("Riyadh", "SA")))];
        let p = place_servers(&servers, Some(&r), Some(LAHORE), &cities);
        assert!(p[0].clues.iter().any(|c| c.starts_with("Too fast for Riyadh")));
        assert!(p[0].clues.iter().any(|c| c == "14 ms means this server is within about 1,400 km \u{2014} likely inside Pakistan, not Riyadh"), "{:?}", p[0].clues);
        assert_eq!(p[0].likely_city.as_deref(), Some("Pakistan"));
    }

    #[test]
    fn km_format() {
        assert_eq!(fmt_km(1400.0), "1,400");
        assert_eq!(fmt_km(830.0), "800");
        assert_eq!(fmt_km(12_345.0), "12,300");
        assert_eq!(fmt_km(10.0), "100");
    }

    #[test]
    fn location_only_and_one_per_region() {
        let servers = vec![m("43.1.1.1", 60.0, true, Some(info("Riyadh", "SA"))), m("43.1.1.2", 70.0, false, Some(info("Jeddah", "SA")))];
        let p = place_servers(&servers, None, Some(KARACHI), builtin_cities());
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].ip.to_string(), "43.1.1.1");
        assert_eq!(p[0].confidence, Confidence::Medium);
        // nothing known => not placed
        let p = place_servers(&[m("43.5.5.5", 60.0, true, None)], None, None, builtin_cities());
        assert!(p.is_empty());
    }
}
