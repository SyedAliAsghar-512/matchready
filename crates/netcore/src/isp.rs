//! ISP detection: backend `GET /v1/whoami` (ASN from Cloudflare's edge) mapped through the bundled
//! isps.json; fallback: STUN public IP → RIPEstat ASN. The user's own override always wins.

use crate::api::WhoAmI;
use crate::config::NetConfig;
use crate::ipinfo::owner_from_holder;
use mrtypes::IspInfo;

/// What detection found (all optional).
#[derive(Debug, Clone, Default)]
pub struct IspHints<'a> {
    pub asn: Option<u32>,
    pub as_name: Option<String>,
    pub id: Option<&'a str>,
    pub brand: Option<&'a str>,
    pub mobile: Option<bool>,
}

/// Build IspInfo from whatever we know (pure).
pub fn isp_info(cfg: &NetConfig, hints: IspHints<'_>, city: Option<String>, override_id: Option<&str>) -> IspInfo {
    let IspHints { asn, as_name, id: hint_id, brand: hint_brand, mobile: hint_mobile } = hints;
    let by_override = override_id.and_then(|id| cfg.isp_by_id(id));
    let by_asn = asn.and_then(|a| cfg.isp_by_asn(a));
    let by_hint = hint_id.and_then(|id| cfg.isp_by_id(id));
    let known = by_override.or(by_asn).or(by_hint);
    match known {
        Some(isp) => IspInfo {
            asn,
            as_name,
            id: Some(isp.id.clone()),
            brand: isp.brand.clone(),
            mobile: isp.mobile,
            city,
            contacts: isp.contacts.clone(),
        },
        None => {
            let brand = hint_brand
                .map(str::to_string)
                .filter(|b| !b.trim().is_empty())
                .or_else(|| as_name.as_deref().map(brand_from_as_name))
                .unwrap_or_else(|| "Your ISP".to_string());
            IspInfo { asn, as_name, id: override_id.map(str::to_string).or(hint_id.map(str::to_string)), brand, mobile: hint_mobile.unwrap_or(false), city, contacts: vec![] }
        }
    }
}

/// Strip a leading registry handle: "PKTELECOM-AS-PK Pakistan Telecommunication Company Limited"
/// → "Pakistan Telecommunication Company Limited". Plain words ("PERN ...") are kept.
pub fn tidy_as_name(name: &str) -> String {
    let parts: Vec<&str> = name.split_whitespace().collect();
    let handle = |t: &str| t.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '-' || c == '_') && t.chars().any(|c| c == '-' || c == '_' || c.is_ascii_digit());
    if parts.len() > 1 && handle(parts[0]) {
        parts[1..].join(" ")
    } else {
        name.trim().to_string()
    }
}

/// Display brand from a raw AS name: drop the handle and anything after the first comma.
/// "HECPERN-AS-PK - PERN AS Content Service Provider, Islamabad, Pakistan" → "PERN AS Content Service Provider".
pub fn brand_from_as_name(as_name: &str) -> String {
    let owner = if as_name.contains(" - ") { owner_from_holder(as_name) } else { tidy_as_name(as_name) };
    let short = owner.split(',').next().unwrap_or(&owner).trim();
    if short.is_empty() {
        owner.trim().to_string()
    } else {
        short.to_string()
    }
}

pub fn from_whoami(cfg: &NetConfig, w: &WhoAmI, city: Option<String>, override_id: Option<&str>) -> IspInfo {
    isp_info(cfg, IspHints { asn: w.asn, as_name: w.as_name.clone(), id: w.isp_id.as_deref(), brand: w.brand.as_deref(), mobile: w.mobile }, city, override_id)
}

/// Detect the ISP. `public_ip` (from STUN) is used only when the backend is unreachable.
pub(crate) async fn detect(shared: &crate::Shared, cfg: &NetConfig, city: Option<String>, override_id: Option<&str>, public_ip: Option<std::net::IpAddr>) -> IspInfo {
    if let Ok(w) = tokio::time::timeout(std::time::Duration::from_secs(6), shared.api.whoami()).await.unwrap_or_else(|_| Err(mrtypes::AppError::new("timeout", "whoami"))) {
        if w.asn.is_some() || w.isp_id.is_some() {
            return from_whoami(cfg, &w, city, override_id);
        }
    }
    let ip = match public_ip {
        Some(ip) => Some(ip),
        None => {
            let (_, answers) = crate::netinfo::stun::query_all(&cfg.stun_servers(), std::time::Duration::from_millis(1500)).await;
            answers.first().map(|a| a.mapped.ip())
        }
    };
    if let Some(ip) = ip {
        if let Some(meta) = shared.ipinfo.asn_of(&shared.api, &shared.http, cfg, ip).await {
            return isp_info(cfg, IspHints { asn: meta.asn, as_name: meta.as_name, ..Default::default() }, city, override_id);
        }
    }
    isp_info(cfg, IspHints::default(), city, override_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_known_asn() {
        let cfg = NetConfig::bundled();
        let hints = IspHints { asn: Some(17557), as_name: Some("PKTELECOM-AS-PK Pakistan Telecommunication Company Limited".into()), ..Default::default() };
        let i = isp_info(&cfg, hints, Some("Lahore".into()), None);
        assert_eq!(i.id.as_deref(), Some("ptcl"));
        assert_eq!(i.brand, "PTCL");
        assert!(!i.mobile);
        assert_eq!(i.contacts.len(), 1);
        assert_eq!(i.city.as_deref(), Some("Lahore"));
        let j = isp_info(&cfg, IspHints { asn: Some(59257), ..Default::default() }, None, None);
        assert_eq!(j.id.as_deref(), Some("zong"));
        assert!(j.mobile);
    }

    #[test]
    fn override_wins() {
        let cfg = NetConfig::bundled();
        let i = isp_info(&cfg, IspHints { asn: Some(17557), ..Default::default() }, None, Some("nayatel"));
        assert_eq!(i.id.as_deref(), Some("nayatel"));
        assert_eq!(i.brand, "Nayatel");
        assert_eq!(i.asn, Some(17557), "measured ASN is kept");
    }

    #[test]
    fn unknown_asn_uses_as_name() {
        let cfg = NetConfig::bundled();
        let i = isp_info(&cfg, IspHints { asn: Some(64500), as_name: Some("EXAMPLE-AS Example Broadband Pvt Ltd".into()), ..Default::default() }, None, None);
        assert_eq!(i.id, None);
        assert_eq!(i.brand, "Example Broadband Pvt Ltd");
        let k = isp_info(&cfg, IspHints::default(), None, None);
        assert_eq!(k.brand, "Your ISP");
        assert_eq!(tidy_as_name("CLOUDFLARENET"), "CLOUDFLARENET");
        assert_eq!(tidy_as_name("PERN AS Content"), "PERN AS Content");
        assert_eq!(brand_from_as_name("HECPERN-AS-PK - PERN AS Content Servie Provider, Islamabad, Pakistan"), "PERN AS Content Servie Provider");
        assert_eq!(brand_from_as_name("PKTELECOM-AS-PK Pakistan Telecommunication Company Limited"), "Pakistan Telecommunication Company Limited");
    }

    #[test]
    fn whoami_mapping() {
        let cfg = NetConfig::bundled();
        let w = WhoAmI { asn: Some(9541), as_name: Some("CYBERNET".into()), isp_id: Some("stormfiber".into()), brand: Some("StormFiber".into()), mobile: Some(false), city: Some("Karachi".into()), country: Some("PK".into()), ip: None };
        let i = from_whoami(&cfg, &w, Some("Karachi".into()), None);
        assert_eq!(i.id.as_deref(), Some("stormfiber"));
        assert_eq!(i.brand, "StormFiber");
        let w2 = WhoAmI { asn: Some(64501), brand: Some("New Fibre Co".into()), ..Default::default() };
        assert_eq!(from_whoami(&cfg, &w2, None, None).brand, "New Fibre Co");
    }
}
