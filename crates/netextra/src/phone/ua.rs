//! Device label from a browser user agent (plus the optional model the page reports via
//! `navigator.userAgentData`).

/// "iPhone", "iPad", "Android phone (SM-A525F)", "Android tablet", "Computer" or "Phone".
pub fn device_label(user_agent: &str, model_hint: Option<&str>, touch_points: Option<u32>) -> String {
    let ua = user_agent;
    if ua.contains("iPhone") {
        return "iPhone".into();
    }
    if ua.contains("iPad") || (ua.contains("Macintosh") && touch_points.unwrap_or(0) > 1) {
        return "iPad".into();
    }
    if ua.contains("Android") {
        let kind = if ua.contains("Mobile") { "Android phone" } else { "Android tablet" };
        let model = model_hint
            .map(str::trim)
            .filter(|m| !m.is_empty() && *m != "K")
            .map(str::to_string)
            .or_else(|| android_model(ua));
        return match model {
            Some(m) => format!("{kind} ({})", clean(&m)),
            None => kind.into(),
        };
    }
    if ua.contains("Windows NT") || ua.contains("Macintosh") || ua.contains("X11") {
        return "Computer".into();
    }
    "Phone".into()
}

/// Model from "Linux; Android 13; SM-A525F Build/..." (absent in reduced user agents).
fn android_model(ua: &str) -> Option<String> {
    let start = ua.find("Android")?;
    let rest = &ua[start..];
    let end = rest.find(')')?;
    let inner = &rest[..end];
    let parts: Vec<&str> = inner.split(';').map(str::trim).collect();
    let model = parts.get(1)?;
    let model = model.split(" Build").next().unwrap_or(model).trim();
    if model.is_empty() || model == "K" || model.starts_with("wv") {
        None
    } else {
        Some(model.to_string())
    }
}

fn clean(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_alphanumeric() || " -_.".contains(*c)).take(40).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels() {
        assert_eq!(device_label("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)", None, None), "iPhone");
        assert_eq!(device_label("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari", None, Some(5)), "iPad");
        assert_eq!(device_label("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari", None, Some(0)), "Computer");
        assert_eq!(
            device_label("Mozilla/5.0 (Linux; Android 13; SM-A525F Build/TP1A) AppleWebKit Chrome Mobile Safari", None, None),
            "Android phone (SM-A525F)"
        );
        assert_eq!(device_label("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit Chrome Mobile Safari", None, None), "Android phone");
        assert_eq!(
            device_label("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit Chrome Mobile Safari", Some("Infinix X6816"), None),
            "Android phone (Infinix X6816)"
        );
        assert_eq!(device_label("Mozilla/5.0 (Linux; Android 12; SM-X200) Safari", None, None), "Android tablet (SM-X200)");
        assert_eq!(device_label("curl/8", None, None), "Phone");
        assert_eq!(device_label("Mozilla/5.0 (Linux; Android 13; <script>) Mobile", None, None), "Android phone (script)");
    }
}
