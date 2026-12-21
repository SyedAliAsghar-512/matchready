//! Bundled configuration (regions, ISPs, cities) compiled into the binary, optionally replaced by
//! the live copy from `GET /v1/config`.

use mrtypes::{IspContact, ProbeMethod, RegionId, RegionTarget};
use serde::{Deserialize, Serialize};

const REGIONS_JSON: &str = include_str!("../../../shared/config/regions.json");
const ISPS_JSON: &str = include_str!("../../../shared/config/isps.json");
const CITIES_JSON: &str = include_str!("../../../shared/config/cities.json");

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionConfig {
    pub id: RegionId,
    pub name: String,
    #[serde(default)]
    pub likely_city: Option<String>,
    pub lat: f64,
    pub lon: f64,
    #[serde(default)]
    pub targets: Vec<RegionTarget>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StabilityTarget {
    pub label: String,
    pub host: String,
    pub method: ProbeMethod,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionsFile {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub regions: Vec<RegionConfig>,
    #[serde(default)]
    pub region_lock_note: Option<String>,
    #[serde(default)]
    pub stability_targets: Vec<StabilityTarget>,
    #[serde(default)]
    pub stun: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IspConfig {
    pub id: String,
    pub brand: String,
    #[serde(default)]
    pub asns: Vec<u32>,
    #[serde(default)]
    pub mobile: bool,
    #[serde(default)]
    pub tech: Vec<String>,
    #[serde(default)]
    pub contacts: Vec<IspContact>,
    #[serde(default)]
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IspsFile {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub isps: Vec<IspConfig>,
    #[serde(default)]
    pub pta: serde_json::Value,
    #[serde(default)]
    pub hosting_asns: Vec<u32>,
    /// Game-server ranges with no public route owner (PUBG MOBILE's Pakistani servers).
    #[serde(default)]
    pub game_host_prefixes: Vec<GameHostPrefix>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameHostPrefix {
    pub prefix: String,
    pub owner: String,
    pub country: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NamedPoint {
    pub name: String,
    pub lat: f64,
    pub lon: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CityPoint {
    pub city: String,
    pub lat: f64,
    pub lon: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CitiesFile {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub pakistan: Vec<NamedPoint>,
    #[serde(default)]
    pub data_centers: Vec<CityPoint>,
}

/// Transit cities that show up in routes out of Pakistan but are not in cities.json.
const TRANSIT_CITIES: &[(&str, f64, f64)] = &[
    ("Fujairah", 25.13, 56.33),
    ("Jeddah", 21.49, 39.19),
    ("Doha", 25.29, 51.53),
    ("Kuwait City", 29.38, 47.99),
    ("Abu Dhabi", 24.45, 54.38),
    ("Manama", 26.23, 50.59),
    ("Istanbul", 41.01, 28.98),
    ("Milan", 45.46, 9.19),
    ("Paris", 48.86, 2.35),
    ("Amsterdam", 52.37, 4.9),
    ("Vienna", 48.21, 16.37),
    ("Sofia", 42.7, 23.32),
    ("Cairo", 30.04, 31.24),
    ("Chennai", 13.08, 80.27),
    ("Delhi", 28.61, 77.21),
    ("New Delhi", 28.61, 77.21),
    ("Colombo", 6.93, 79.86),
    ("Kuala Lumpur", 3.139, 101.687),
    ("Jakarta", -6.21, 106.85),
    ("Bangkok", 13.76, 100.5),
    ("Osaka", 34.69, 135.5),
    ("Los Angeles", 34.05, -118.24),
    ("San Jose", 37.34, -121.89),
    ("New York", 40.71, -74.01),
    ("Ashburn", 39.04, -77.49),
    ("Miami", 25.76, -80.19),
    ("Madrid", 40.42, -3.7),
    ("Stockholm", 59.33, 18.07),
];

/// Everything the engine needs from configuration.
#[derive(Debug, Clone, PartialEq)]
pub struct NetConfig {
    pub regions: RegionsFile,
    pub isps: IspsFile,
    pub cities: CitiesFile,
}

impl NetConfig {
    /// The copies bundled at build time. Falls back to empty sections (logged) if one does not
    /// parse, which the unit tests rule out for the shipped files.
    pub fn bundled() -> Self {
        let regions = serde_json::from_str::<RegionsFile>(REGIONS_JSON).unwrap_or_else(|e| {
            log::error!("bundled regions.json invalid: {e}");
            RegionsFile { version: 0, regions: vec![], region_lock_note: None, stability_targets: vec![], stun: vec![] }
        });
        let isps = serde_json::from_str::<IspsFile>(ISPS_JSON).unwrap_or_else(|e| {
            log::error!("bundled isps.json invalid: {e}");
            IspsFile { version: 0, isps: vec![], pta: serde_json::Value::Null, hosting_asns: vec![], game_host_prefixes: vec![] }
        });
        let cities = serde_json::from_str::<CitiesFile>(CITIES_JSON).unwrap_or_else(|e| {
            log::error!("bundled cities.json invalid: {e}");
            CitiesFile { version: 0, pakistan: vec![], data_centers: vec![] }
        });
        Self { regions, isps, cities }
    }

    /// Overlay a remote config: any non-empty section replaces the bundled one.
    pub fn with_remote(&self, remote: &crate::api::RemoteConfig) -> Self {
        let mut out = self.clone();
        if !remote.regions.is_empty() {
            out.regions.regions = remote.regions.clone();
            out.regions.version = remote.version;
        }
        if let Some(st) = &remote.stability_targets {
            if !st.is_empty() {
                out.regions.stability_targets = st.clone();
            }
        }
        if let Some(stun) = &remote.stun {
            if !stun.is_empty() {
                out.regions.stun = stun.clone();
            }
        }
        if !remote.isps.is_empty() {
            out.isps.isps = remote.isps.clone();
        }
        if let Some(c) = &remote.cities {
            if !c.pakistan.is_empty() {
                out.cities.pakistan = c.pakistan.clone();
            }
            if !c.data_centers.is_empty() {
                out.cities.data_centers = c.data_centers.clone();
            }
        }
        out
    }

    pub fn region(&self, id: RegionId) -> Option<&RegionConfig> {
        self.regions.regions.iter().find(|r| r.id == id)
    }

    pub fn isp_by_asn(&self, asn: u32) -> Option<&IspConfig> {
        self.isps.isps.iter().find(|i| i.asns.contains(&asn))
    }

    pub fn isp_by_id(&self, id: &str) -> Option<&IspConfig> {
        self.isps.isps.iter().find(|i| i.id.eq_ignore_ascii_case(id))
    }

    pub fn is_hosting_asn(&self, asn: u32) -> bool {
        self.isps.hosting_asns.contains(&asn)
    }

    /// Owner and country of a known game-server range with no public owner.
    pub fn game_host(&self, ip: std::net::IpAddr) -> Option<&GameHostPrefix> {
        let std::net::IpAddr::V4(v4) = ip else { return None };
        let n = u32::from(v4);
        self.isps.game_host_prefixes.iter().find(|g| {
            let Some((base, bits)) = g.prefix.split_once('/') else { return false };
            let (Ok(base), Ok(bits)) = (base.parse::<std::net::Ipv4Addr>(), bits.parse::<u32>()) else { return false };
            if !(8..=32).contains(&bits) {
                return false;
            }
            let mask = if bits == 32 { u32::MAX } else { !(u32::MAX >> bits) };
            n & mask == u32::from(base) & mask
        })
    }

    /// Coordinates for a city name. Accepts decorated names such as "Riyadh (unconfirmed)" or
    /// "Seoul / Tokyo" (first city wins). Case-insensitive.
    pub fn city_coords(&self, name: &str) -> Option<(f64, f64)> {
        let cleaned = clean_city(name);
        if cleaned.is_empty() {
            return None;
        }
        let eq = |a: &str| clean_city(a).eq_ignore_ascii_case(&cleaned);
        self.cities
            .pakistan
            .iter()
            .find(|c| eq(&c.name))
            .map(|c| (c.lat, c.lon))
            .or_else(|| self.cities.data_centers.iter().find(|c| eq(&c.city)).map(|c| (c.lat, c.lon)))
            .or_else(|| TRANSIT_CITIES.iter().find(|(n, _, _)| eq(n)).map(|(_, la, lo)| (*la, *lo)))
    }

    /// Is this one of the Pakistani cities in the list?
    pub fn is_pakistani_city(&self, name: &str) -> bool {
        let cleaned = clean_city(name);
        self.cities.pakistan.iter().any(|c| clean_city(&c.name).eq_ignore_ascii_case(&cleaned))
    }

    /// Physics minimum RTT (ms) from a user city to a point, if the city is known.
    pub fn physics_min_from(&self, user_city: Option<&str>, lat: f64, lon: f64) -> Option<f64> {
        let (ula, ulo) = self.city_coords(user_city?)?;
        Some(crate::util::round1(crate::util::physics_min_rtt_ms(crate::util::haversine_km(ula, ulo, lat, lon))))
    }

    /// Smallest physics minimum from any Pakistani city (a safe lower bound when the user's city is
    /// unknown but the user is in Pakistan).
    pub fn physics_min_from_pakistan(&self, lat: f64, lon: f64) -> Option<f64> {
        self.cities
            .pakistan
            .iter()
            .map(|c| crate::util::physics_min_rtt_ms(crate::util::haversine_km(c.lat, c.lon, lat, lon)))
            .min_by(|a, b| a.total_cmp(b))
            .map(crate::util::round1)
    }

    pub fn stun_servers(&self) -> Vec<String> {
        if self.regions.stun.is_empty() {
            vec!["stun.l.google.com:19302".into(), "stun1.l.google.com:19302".into(), "stun.cloudflare.com:3478".into()]
        } else {
            self.regions.stun.clone()
        }
    }
}

/// Country shown for each data-center city of cities.json (unknown cities show their own name).
const DATA_CENTER_COUNTRIES: &[(&str, &str)] = &[
    ("Riyadh", "Saudi Arabia"),
    ("Dubai", "UAE"),
    ("UAE", "UAE"),
    ("Muscat", "Oman"),
    ("Bahrain", "Bahrain"),
    ("Mumbai", "India"),
    ("Singapore", "Singapore"),
    ("Hong Kong", "Hong Kong"),
    ("Frankfurt", "Germany"),
    ("Marseille", "France"),
    ("London", "UK"),
    ("Seoul", "South Korea"),
    ("Tokyo", "Japan"),
    ("Virginia", "USA"),
    ("Silicon Valley", "USA"),
    ("São Paulo", "Brazil"),
    ("Cape Town", "South Africa"),
    ("Johannesburg", "South Africa"),
    ("Lagos", "Nigeria"),
    ("Karachi", "Pakistan"),
    ("Lahore", "Pakistan"),
    ("Islamabad", "Pakistan"),
    ("Fujairah", "UAE"),
    ("Abu Dhabi", "UAE"),
    ("Salalah", "Oman"),
    ("Jeddah", "Saudi Arabia"),
    ("Dammam", "Saudi Arabia"),
    ("Doha", "Qatar"),
    ("Kuwait", "Kuwait"),
];

/// Display country of a data-center city (Pakistani cities from the city list are "Pakistan").
pub fn data_center_country(city: &str) -> String {
    let c = clean_city(city);
    if NetConfig::bundled_pakistan_city(&c) {
        return "Pakistan".to_string();
    }
    DATA_CENTER_COUNTRIES.iter().find(|(n, _)| n.eq_ignore_ascii_case(&c)).map(|(_, k)| k.to_string()).unwrap_or(c)
}

impl NetConfig {
    fn bundled_pakistan_city(name: &str) -> bool {
        static CITIES: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
        CITIES
            .get_or_init(|| serde_json::from_str::<CitiesFile>(CITIES_JSON).map(|c| c.pakistan.into_iter().map(|p| clean_city(&p.name)).collect()).unwrap_or_default())
            .iter()
            .any(|p| p.eq_ignore_ascii_case(name))
    }

    /// Great-circle km from the user to a point. With no city chosen, the distance from the
    /// closest Pakistani city (a lower bound for any user in Pakistan). `None` when the chosen
    /// city has no coordinates (e.g. "Other country").
    pub fn distance_from_user_km(&self, user_city: Option<&str>, lat: f64, lon: f64) -> Option<f64> {
        match user_city {
            Some(c) => self.city_coords(c).map(|(a, b)| crate::util::haversine_km(a, b, lat, lon)),
            None => self.cities.pakistan.iter().map(|p| crate::util::haversine_km(p.lat, p.lon, lat, lon)).min_by(|a, b| a.total_cmp(b)),
        }
    }

    /// Known data centers within `max_km` of the user, nearest first: (city, country, km).
    pub fn data_centers_within(&self, user_city: Option<&str>, max_km: f64) -> Vec<(String, String, f64)> {
        let mut v: Vec<(String, String, f64)> = self
            .cities
            .data_centers
            .iter()
            .filter_map(|d| self.distance_from_user_km(user_city, d.lat, d.lon).map(|km| (d.city.clone(), data_center_country(&d.city), km)))
            .filter(|(_, _, km)| *km <= max_km)
            .collect();
        v.sort_by(|a, b| a.2.total_cmp(&b.2));
        v
    }
}

fn clean_city(name: &str) -> String {
    let first = name.split('/').next().unwrap_or("");
    let no_paren = first.split('(').next().unwrap_or("");
    no_paren.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_files_parse() {
        let c = NetConfig::bundled();
        assert!(c.regions.regions.len() >= 7, "all seven regions present");
        for id in RegionId::ALL {
            let r = c.region(id).unwrap_or_else(|| panic!("region {id:?} missing"));
            assert!(!r.targets.is_empty());
            for t in &r.targets {
                assert!(c.city_coords(&t.city).is_some(), "city {} of {} has coordinates", t.city, t.host);
            }
        }
        assert!(c.isps.isps.len() > 10);
        assert!(c.cities.pakistan.len() > 10);
        assert!(!c.regions.stun.is_empty());
        assert!(!c.regions.stability_targets.is_empty());
        assert!(!c.isps.hosting_asns.is_empty());
        let pk = c.game_host("43.245.206.89".parse().unwrap()).expect("PUBG Pakistan range");
        assert_eq!(pk.owner, "Multinet Broadband");
        assert!(c.game_host("43.245.208.1".parse().unwrap()).is_none());
    }

    #[test]
    fn isp_lookup() {
        let c = NetConfig::bundled();
        assert_eq!(c.isp_by_asn(17557).map(|i| i.id.as_str()), Some("ptcl"));
        assert_eq!(c.isp_by_asn(9541).map(|i| i.brand.as_str()), Some("StormFiber"));
        assert!(c.isp_by_asn(58470).unwrap().mobile);
        assert_eq!(c.isp_by_id("NAYATEL").map(|i| i.asns[0]), Some(23674));
        assert!(c.isp_by_asn(1).is_none());
        assert!(c.is_hosting_asn(132203));
    }

    #[test]
    fn city_names_are_cleaned() {
        let c = NetConfig::bundled();
        assert!(c.city_coords("Riyadh (unconfirmed)").is_some());
        assert!(c.city_coords("Seoul / Tokyo").is_some());
        assert!(c.city_coords("karachi").is_some());
        assert!(c.city_coords("Fujairah").is_some());
        assert!(c.city_coords("Atlantis").is_none());
        assert!(c.city_coords("").is_none());
        assert!(c.is_pakistani_city("Lahore"));
        assert!(!c.is_pakistani_city("Dubai"));
    }

    #[test]
    fn physics_minimums() {
        let c = NetConfig::bundled();
        let (la, lo) = c.city_coords("Riyadh").unwrap();
        let k = c.physics_min_from(Some("Karachi"), la, lo).unwrap();
        assert!((20.0..23.0).contains(&k), "{k}");
        let l = c.physics_min_from(Some("Lahore"), la, lo).unwrap();
        assert!(l > k, "Lahore is further from Riyadh than Karachi");
        assert!(c.physics_min_from(None, la, lo).is_none());
        assert!(c.physics_min_from(Some("Other country"), la, lo).is_none());
        let pk = c.physics_min_from_pakistan(la, lo).unwrap();
        assert!(pk <= k);
    }

    #[test]
    fn both_city_lists_are_searched() {
        let cfg = NetConfig::bundled();
        // pakistan list
        assert!(cfg.city_coords("Hyderabad").is_some());
        // dataCenters list (UAE / Oman)
        assert!(cfg.city_coords("Muscat").is_some());
        assert!(cfg.city_coords("Dubai").is_some());
        // a server inside Pakistan: physics from Lahore to Karachi
        let (la, lo) = cfg.city_coords("Karachi").unwrap();
        let p = cfg.physics_min_from(Some("Lahore"), la, lo).unwrap();
        assert!((10.0..12.0).contains(&p), "{p}");
        // a user whose city is in the data-center list
        let (ra, ro) = cfg.city_coords("Riyadh").unwrap();
        assert!(cfg.physics_min_from(Some("Muscat"), ra, ro).is_some());
        assert_eq!(data_center_country("Muscat"), "Oman");
        assert_eq!(data_center_country("UAE"), "UAE");
        assert_eq!(data_center_country("Atlantis"), "Atlantis");
        assert_eq!(data_center_country("Karachi"), "Pakistan");
    }

    #[test]
    fn data_centers_near_the_user() {
        let cfg = NetConfig::bundled();
        let near = cfg.data_centers_within(Some("Karachi"), 1400.0);
        let cities: Vec<&str> = near.iter().map(|(c, _, _)| c.as_str()).collect();
        assert!(cities.contains(&"Muscat") && cities.contains(&"Dubai") && cities.contains(&"UAE"), "{cities:?}");
        assert!(!cities.contains(&"Riyadh"));
        assert!(near.windows(2).all(|w| w[0].2 <= w[1].2), "nearest first");
        assert!(cfg.data_centers_within(Some("Other country"), 5000.0).is_empty());
        assert!(!cfg.data_centers_within(None, 1400.0).is_empty(), "no city → distance from Pakistan");
    }

    #[test]
    fn remote_overlay_replaces_sections() {
        let c = NetConfig::bundled();
        let remote = crate::api::RemoteConfig {
            version: 7,
            regions: vec![RegionConfig { id: RegionId::Me, name: "Middle East".into(), likely_city: None, lat: 0.0, lon: 0.0, targets: vec![] }],
            isps: vec![],
            streaming: serde_json::Value::Null,
            cities: None,
            min_app_version: None,
            latest_app_version: None,
            incident: None,
            stun: Some(vec!["stun.example:3478".into()]),
            stability_targets: None,
        };
        let m = c.with_remote(&remote);
        assert_eq!(m.regions.regions.len(), 1);
        assert_eq!(m.regions.version, 7);
        assert_eq!(m.stun_servers(), vec!["stun.example:3478".to_string()]);
        assert_eq!(m.isps, c.isps, "empty remote section keeps bundled");
    }
}
