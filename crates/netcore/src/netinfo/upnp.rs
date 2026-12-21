//! UPnP IGD: router discovery (igd-next SSDP search), device description (make / model / name),
//! WAN IP, uptime (WANIPConnection GetStatusInfo) and WAN byte counters
//! (WANCommonInterfaceConfig GetTotalBytesReceived/Sent) through small raw SOAP calls.
//! Read-only: we never add port mappings or change anything on the router.

use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

const HTTP_TIMEOUT: Duration = Duration::from_secs(3);

/// What the router says about itself.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct DeviceDescription {
    pub manufacturer: Option<String>,
    pub model_name: Option<String>,
    pub model_number: Option<String>,
    pub friendly_name: Option<String>,
    pub presentation_url: Option<String>,
    /// (serviceType, controlURL)
    pub services: Vec<(String, String)>,
}

/// A discovered Internet Gateway Device.
#[derive(Debug, Clone)]
pub struct Igd {
    pub addr: SocketAddr,
    pub description: DeviceDescription,
    pub wan_ip: Option<IpAddr>,
}

impl Igd {
    fn service(&self, needle: &str) -> Option<(String, String)> {
        self.description.services.iter().find(|(t, _)| t.contains(needle)).cloned()
    }

    fn url(&self, control: &str) -> String {
        if control.starts_with("http://") || control.starts_with("https://") {
            control.to_string()
        } else {
            format!("http://{}{}{}", self.addr, if control.starts_with('/') { "" } else { "/" }, control)
        }
    }

    /// Router uptime in seconds (WANIPConnection / WANPPPConnection GetStatusInfo).
    pub async fn uptime(&self, http: &reqwest::Client) -> Option<u64> {
        let (svc, ctl) = self.service("WANIPConnection").or_else(|| self.service("WANPPPConnection"))?;
        let body = soap(http, &self.url(&ctl), &svc, "GetStatusInfo").await?;
        tag_value(&body, "NewUptime")?.trim().parse().ok()
    }

    /// (total bytes received, total bytes sent) on the WAN side.
    pub async fn wan_bytes(&self, http: &reqwest::Client) -> Option<(u64, u64)> {
        let (svc, ctl) = self.service("WANCommonInterfaceConfig")?;
        let url = self.url(&ctl);
        let (rx, tx) = tokio::join!(soap(http, &url, &svc, "GetTotalBytesReceived"), soap(http, &url, &svc, "GetTotalBytesSent"));
        let rx: u64 = tag_value(&rx?, "NewTotalBytesReceived")?.trim().parse().ok()?;
        let tx: u64 = tag_value(&tx?, "NewTotalBytesSent")?.trim().parse().ok()?;
        Some((rx, tx))
    }
}

/// Discover the router's IGD service (≈ `timeout`), fetch its description and WAN IP.
pub async fn discover(http: &reqwest::Client, timeout: Duration) -> Option<Igd> {
    let opts = igd_next::SearchOptions { timeout: Some(timeout), single_search_timeout: Some(timeout), ..Default::default() };
    let gw = match igd_next::aio::tokio::search_gateway(opts).await {
        Ok(g) => g,
        Err(e) => {
            log::debug!("UPnP search: {e}");
            return None;
        }
    };
    let desc_url = format!("http://{}{}", gw.addr, gw.root_url);
    let description = match tokio::time::timeout(HTTP_TIMEOUT, async { http.get(&desc_url).send().await.ok()?.text().await.ok() }).await {
        Ok(Some(xml)) => parse_description(&xml),
        _ => DeviceDescription::default(),
    };
    let wan_ip = tokio::time::timeout(HTTP_TIMEOUT, gw.get_external_ip()).await.ok().and_then(|r| r.ok());
    Some(Igd { addr: gw.addr, description, wan_ip })
}

async fn soap(http: &reqwest::Client, url: &str, service: &str, action: &str) -> Option<String> {
    let body = format!(
        "<?xml version=\"1.0\"?>\r\n<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\"><s:Body><u:{action} xmlns:u=\"{service}\"></u:{action}></s:Body></s:Envelope>\r\n"
    );
    let req = http
        .post(url)
        .header("Content-Type", "text/xml; charset=\"utf-8\"")
        .header("SOAPAction", format!("\"{service}#{action}\""))
        .body(body)
        .timeout(HTTP_TIMEOUT);
    let resp = req.send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    resp.text().await.ok()
}

/// Text of the first `<tag>` (namespace prefixes on the tag are tolerated).
pub fn tag_value(xml: &str, tag: &str) -> Option<String> {
    let mut search = 0;
    while let Some(rel) = xml[search..].find('<') {
        let start = search + rel;
        let rest = &xml[start + 1..];
        let end_name = rest.find(|c: char| c == '>' || c.is_whitespace() || c == '/')?;
        let name = &rest[..end_name];
        let local = name.rsplit(':').next().unwrap_or(name);
        if local == tag && !name.starts_with('/') {
            let open_end = start + 1 + rest.find('>')?;
            if xml[..open_end].ends_with('/') {
                return Some(String::new());
            }
            let content_start = open_end + 1;
            let close = xml[content_start..].find("</")?;
            return Some(xml_unescape(xml[content_start..content_start + close].trim()));
        }
        search = start + 1;
    }
    None
}

fn xml_unescape(s: &str) -> String {
    s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")
}

/// Parse a UPnP device description. Manufacturer / model come from the first (root) device.
pub fn parse_description(xml: &str) -> DeviceDescription {
    let clean = |v: Option<String>| v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let mut d = DeviceDescription {
        manufacturer: clean(tag_value(xml, "manufacturer")),
        model_name: clean(tag_value(xml, "modelName")),
        model_number: clean(tag_value(xml, "modelNumber")),
        friendly_name: clean(tag_value(xml, "friendlyName")),
        presentation_url: clean(tag_value(xml, "presentationURL")),
        services: vec![],
    };
    let mut rest = xml;
    while let Some(i) = rest.find("<service>") {
        let after = &rest[i + 9..];
        let Some(end) = after.find("</service>") else { break };
        let block = &after[..end];
        if let (Some(t), Some(c)) = (tag_value(block, "serviceType"), tag_value(block, "controlURL")) {
            d.services.push((t, c));
        }
        rest = &after[end..];
    }
    d
}

/// Brand slug for router guides ("huawei", "zte", "tp-link", ...).
pub fn guide_id(manufacturer: Option<&str>, model: Option<&str>) -> Option<String> {
    let text = format!("{} {}", manufacturer.unwrap_or(""), model.unwrap_or("")).to_ascii_lowercase();
    const BRANDS: &[(&str, &str)] = &[
        ("huawei", "huawei"),
        ("zte", "zte"),
        ("tp-link", "tp-link"),
        ("tplink", "tp-link"),
        ("tenda", "tenda"),
        ("nokia", "nokia"),
        ("alcatel", "nokia"),
        ("fiberhome", "fiberhome"),
        ("d-link", "d-link"),
        ("dlink", "d-link"),
        ("netgear", "netgear"),
        ("asus", "asus"),
        ("mikrotik", "mikrotik"),
        ("xiaomi", "xiaomi"),
        ("mercusys", "mercusys"),
        ("linksys", "linksys"),
        ("ubiquiti", "ubiquiti"),
        ("cisco", "cisco"),
        ("totolink", "totolink"),
        ("vsol", "vsol"),
    ];
    BRANDS.iter().find(|(k, _)| text.contains(k)).map(|(_, v)| v.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const DESC: &str = r#"<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
 <device>
  <deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType>
  <friendlyName>HG8245H</friendlyName>
  <manufacturer>Huawei Technologies Co., Ltd</manufacturer>
  <modelName>HG8245H</modelName>
  <modelNumber>V3R017</modelNumber>
  <presentationURL>http://192.168.100.1/</presentationURL>
  <serviceList><service><serviceType>urn:schemas-upnp-org:service:Layer3Forwarding:1</serviceType><controlURL>/l3f</controlURL></service></serviceList>
  <deviceList><device><deviceType>urn:schemas-upnp-org:device:WANDevice:1</deviceType>
   <serviceList><service>
    <serviceType>urn:schemas-upnp-org:service:WANCommonInterfaceConfig:1</serviceType>
    <controlURL>/ctl/CmnIfCfg</controlURL></service></serviceList>
   <deviceList><device><serviceList><service>
    <serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>
    <controlURL>/ctl/IPConn</controlURL></service></serviceList></device></deviceList>
  </device></deviceList>
 </device>
</root>"#;

    #[test]
    fn parses_description() {
        let d = parse_description(DESC);
        assert_eq!(d.manufacturer.as_deref(), Some("Huawei Technologies Co., Ltd"));
        assert_eq!(d.model_name.as_deref(), Some("HG8245H"));
        assert_eq!(d.friendly_name.as_deref(), Some("HG8245H"));
        assert_eq!(d.presentation_url.as_deref(), Some("http://192.168.100.1/"));
        assert_eq!(d.services.len(), 3);
        assert!(d.services.iter().any(|(t, c)| t.contains("WANIPConnection") && c == "/ctl/IPConn"));
        assert_eq!(guide_id(d.manufacturer.as_deref(), d.model_name.as_deref()).as_deref(), Some("huawei"));
        assert_eq!(guide_id(Some("Unknown"), None), None);
    }

    #[test]
    fn soap_values() {
        let resp = r#"<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:GetStatusInfoResponse xmlns:u="urn:schemas-upnp-org:service:WANIPConnection:1"><NewConnectionStatus>Connected</NewConnectionStatus><NewLastConnectionError>ERROR_NONE</NewLastConnectionError><NewUptime>1234</NewUptime></u:GetStatusInfoResponse></s:Body></s:Envelope>"#;
        assert_eq!(tag_value(resp, "NewUptime").as_deref(), Some("1234"));
        assert_eq!(tag_value(resp, "NewConnectionStatus").as_deref(), Some("Connected"));
        assert_eq!(tag_value(resp, "Missing"), None);
        assert_eq!(tag_value("<a><b/></a>", "b").as_deref(), Some(""));
        assert_eq!(tag_value("<x>A &amp; B</x>", "x").as_deref(), Some("A & B"));
    }

    #[test]
    fn control_urls() {
        let igd = Igd { addr: "192.168.1.1:5000".parse().unwrap(), description: parse_description(DESC), wan_ip: None };
        assert_eq!(igd.url("/ctl/IPConn"), "http://192.168.1.1:5000/ctl/IPConn");
        assert_eq!(igd.url("ctl/IPConn"), "http://192.168.1.1:5000/ctl/IPConn");
        assert_eq!(igd.url("http://10.0.0.1/x"), "http://10.0.0.1/x");
        assert!(igd.service("WANCommonInterfaceConfig").is_some());
    }
}
