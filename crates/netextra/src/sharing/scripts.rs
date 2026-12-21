//! Pure builders for connection sharing: Windows ICS PowerShell scripts, the undo token, and
//! the macOS guided steps. Compiled and tested on every platform.

#![cfg_attr(not(windows), allow(dead_code))]

use crate::util::ps_quote;
use base64::Engine as _;
use mrtypes::AppError;
use serde::{Deserialize, Serialize};

/// Sharing state of one connection before we changed anything.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConnState {
    /// Connection (adapter) name.
    pub name: String,
    /// Sharing was enabled.
    pub enabled: bool,
    /// 0 = public (internet side), 1 = private (shared side).
    #[serde(rename = "type")]
    pub kind: i32,
}

/// Everything needed to undo a sharing change (stored in the undo token).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IcsState {
    /// Adapter whose internet is shared.
    pub public: String,
    /// Adapter going to the phone.
    pub private: String,
    /// Sharing state of every connection before the change.
    pub before: Vec<ConnState>,
}

const TOKEN_PREFIX: &str = "ics1.";

/// Encode the undo token (`ics1.<base64url(json)>`); self-contained so it survives restarts.
pub fn encode_token(s: &IcsState) -> String {
    let json = serde_json::to_vec(s).unwrap_or_default();
    format!("{TOKEN_PREFIX}{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json))
}

/// Decode an undo token.
pub fn decode_token(t: &str) -> Result<IcsState, AppError> {
    let bad = || AppError::new("bad-undo-token", "This undo token is not valid.");
    let b64 = t.trim().strip_prefix(TOKEN_PREFIX).ok_or_else(bad)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(b64).map_err(|_| bad())?;
    let s: IcsState = serde_json::from_slice(&bytes).map_err(|_| bad())?;
    if s.public.is_empty() || s.private.is_empty() {
        return Err(bad());
    }
    Ok(s)
}

const HEADER: &str = r#"$ErrorActionPreference = 'Stop'
$out = __RESULT__
function Find-Conn($m, $name) {
  foreach ($c in @($m.EnumEveryConnection)) {
    if ($m.NetConnectionProps.Invoke($c).Name -eq $name) { return $c }
  }
  return $null
}
"#;

/// Elevated script that records every connection's sharing state, turns off any other
/// sharing (ICS allows one pair), then shares `public` to `private`. Writes JSON
/// `{ ok, before | error }` to `__RESULT__` (replaced with the result path by the runner).
pub fn enable_script(public: &str, private: &str) -> String {
    format!(
        r#"{HEADER}try {{
  $public = {public}
  $private = {private}
  $m = New-Object -ComObject HNetCfg.HNetShare
  $state = @()
  foreach ($c in @($m.EnumEveryConnection)) {{
    $p = $m.NetConnectionProps.Invoke($c)
    $cfg = $m.INetSharingConfigurationForINetConnection.Invoke($c)
    $state += [pscustomobject]@{{ name = [string]$p.Name; enabled = [bool]$cfg.SharingEnabled; type = [int]$cfg.SharingConnectionType }}
  }}
  $pub = Find-Conn $m $public
  $prv = Find-Conn $m $private
  if (-not $pub) {{ throw ('adapter-not-found: ' + $public) }}
  if (-not $prv) {{ throw ('adapter-not-found: ' + $private) }}
  foreach ($c in @($m.EnumEveryConnection)) {{
    $cfg = $m.INetSharingConfigurationForINetConnection.Invoke($c)
    if ($cfg.SharingEnabled) {{ $cfg.DisableSharing() }}
  }}
  $m.INetSharingConfigurationForINetConnection.Invoke($pub).EnableSharing(0)
  $m.INetSharingConfigurationForINetConnection.Invoke($prv).EnableSharing(1)
  ConvertTo-Json -Compress -Depth 4 -InputObject @{{ ok = $true; before = @($state) }} | Set-Content -LiteralPath $out -Encoding UTF8
}} catch {{
  ConvertTo-Json -Compress -InputObject @{{ ok = $false; error = [string]$_.Exception.Message }} | Set-Content -LiteralPath $out -Encoding UTF8
}}
"#,
        public = ps_quote(public),
        private = ps_quote(private)
    )
}

/// Elevated script that turns off exactly the sharing we enabled, then restores any sharing
/// that was on before.
pub fn restore_script(s: &IcsState) -> String {
    let before: Vec<String> = s
        .before
        .iter()
        .filter(|b| b.enabled)
        .map(|b| format!("@{{ name = {}; type = {} }}", ps_quote(&b.name), if b.kind == 1 { 1 } else { 0 }))
        .collect();
    format!(
        r#"{HEADER}try {{
  $m = New-Object -ComObject HNetCfg.HNetShare
  foreach ($n in @({public}, {private})) {{
    $c = Find-Conn $m $n
    if ($c) {{
      $cfg = $m.INetSharingConfigurationForINetConnection.Invoke($c)
      if ($cfg.SharingEnabled) {{ $cfg.DisableSharing() }}
    }}
  }}
  $restore = @({before})
  foreach ($b in $restore) {{
    $c = Find-Conn $m $b.name
    if ($c) {{ $m.INetSharingConfigurationForINetConnection.Invoke($c).EnableSharing($b.type) }}
  }}
  ConvertTo-Json -Compress -InputObject @{{ ok = $true; before = @() }} | Set-Content -LiteralPath $out -Encoding UTF8
}} catch {{
  ConvertTo-Json -Compress -InputObject @{{ ok = $false; error = [string]$_.Exception.Message }} | Set-Content -LiteralPath $out -Encoding UTF8
}}
"#,
        public = ps_quote(&s.public),
        private = ps_quote(&s.private),
        before = before.join(", ")
    )
}

/// Non-elevated launcher that runs `script` elevated and waits for it; exit 5 = UAC refused.
pub fn launcher_wait(script: &str) -> String {
    let inner = format!("-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{script}\"");
    format!(
        "try {{ Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList {} -ErrorAction Stop | Out-Null; exit 0 }} catch {{ exit 5 }}",
        ps_quote(&inner)
    )
}

#[derive(Deserialize)]
struct ScriptResult {
    ok: bool,
    #[serde(default)]
    before: Option<serde_json::Value>,
    #[serde(default)]
    error: Option<String>,
}

/// Parse the script's JSON result. `before` may be a single object or an array (PowerShell
/// unwraps one-element arrays).
pub fn decode_result(raw: &str) -> Result<Vec<ConnState>, AppError> {
    let raw = raw.trim_start_matches('\u{feff}').trim();
    let r: ScriptResult = serde_json::from_str(raw)
        .map_err(|_| AppError::new("sharing-failed", "Windows returned an unexpected answer."))?;
    if !r.ok {
        let e = r.error.unwrap_or_default();
        if e.contains("adapter-not-found") {
            return Err(AppError::new("adapter-not-found", format!("Windows could not find that adapter ({}).", e.replace("adapter-not-found: ", ""))));
        }
        return Err(AppError::new("sharing-failed", format!("Windows could not change sharing: {e}")));
    }
    let list = match r.before {
        Some(serde_json::Value::Array(a)) => a,
        Some(v @ serde_json::Value::Object(_)) => vec![v],
        _ => vec![],
    };
    Ok(list.into_iter().filter_map(|v| serde_json::from_value(v).ok()).collect())
}

/// macOS guided steps to share `from` (e.g. "Wi-Fi") to `to` (e.g. "USB 10/100/1000 LAN").
pub fn macos_steps(from: &str, to: &str) -> Vec<String> {
    vec![
        "Plug the phone's USB-C Ethernet adapter into a second Ethernet port on this Mac (a USB LAN adapter works).".into(),
        "System Settings is opening at General > Sharing. If it does not, open it from the Apple menu.".into(),
        "Click the (i) button next to Internet Sharing.".into(),
        format!("Set \"Share your connection from\" to {from}."),
        format!("Under \"To devices using\", turn on {to}."),
        "Click Done, switch Internet Sharing on, and confirm.".into(),
        "On the phone, turn Wi-Fi off so the game uses the cable.".into(),
        "When you are done, switch Internet Sharing off again in the same place.".into(),
    ]
}

/// macOS steps to stop sharing.
pub fn macos_stop_steps() -> Vec<String> {
    vec![
        "Open System Settings > General > Sharing.".into(),
        "Switch Internet Sharing off.".into(),
        "Turn Wi-Fi back on on the phone if you turned it off.".into(),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> IcsState {
        IcsState {
            public: "Ethernet".into(),
            private: "Ethernet 2".into(),
            before: vec![
                ConnState { name: "Ethernet".into(), enabled: false, kind: 0 },
                ConnState { name: "Wi-Fi".into(), enabled: true, kind: 0 },
                ConnState { name: "Bob's USB".into(), enabled: true, kind: 1 },
            ],
        }
    }

    #[test]
    fn token_round_trip() {
        let t = encode_token(&state());
        assert!(t.starts_with("ics1."));
        assert_eq!(decode_token(&t).unwrap(), state());
        assert_eq!(decode_token("nope").unwrap_err().code, "bad-undo-token");
        assert_eq!(decode_token("ics1.!!!").unwrap_err().code, "bad-undo-token");
    }

    #[test]
    fn enable_script_shape() {
        let s = enable_script("Ethernet", "O'Neil's LAN");
        assert!(s.contains("$public = 'Ethernet'"));
        assert!(s.contains("$private = 'O''Neil''s LAN'"));
        assert!(s.contains("EnableSharing(0)") && s.contains("EnableSharing(1)"));
        assert!(s.contains("HNetCfg.HNetShare"));
        assert!(s.contains("$out = __RESULT__"));
    }

    #[test]
    fn restore_script_restores_previous() {
        let s = restore_script(&state());
        assert!(s.contains("foreach ($n in @('Ethernet', 'Ethernet 2'))"));
        assert!(s.contains("@{ name = 'Wi-Fi'; type = 0 }"));
        assert!(s.contains("@{ name = 'Bob''s USB'; type = 1 }"));
        assert!(!s.contains("name = 'Ethernet'; type"), "Ethernet was not shared before");
    }

    #[test]
    fn launcher_waits() {
        let l = launcher_wait("C:\\Temp\\a b.ps1");
        assert!(l.contains("-Verb RunAs -Wait"));
        assert!(l.contains("-File \"C:\\Temp\\a b.ps1\""));
    }

    #[test]
    fn decode_results() {
        let ok = r#"{"ok":true,"before":[{"name":"Wi-Fi","enabled":true,"type":0},{"name":"Ethernet","enabled":false,"type":0}]}"#;
        assert_eq!(decode_result(ok).unwrap().len(), 2);
        let one = "\u{feff}{\"ok\":true,\"before\":{\"name\":\"Wi-Fi\",\"enabled\":false,\"type\":0}}";
        assert_eq!(decode_result(one).unwrap().len(), 1);
        let err = r#"{"ok":false,"error":"adapter-not-found: Ethernet 9"}"#;
        assert_eq!(decode_result(err).unwrap_err().code, "adapter-not-found");
        assert_eq!(decode_result("garbage").unwrap_err().code, "sharing-failed");
    }

    #[test]
    fn mac_steps() {
        let s = macos_steps("Wi-Fi", "USB 10/100/1000 LAN");
        assert!(s.iter().any(|x| x.contains("Share your connection from\" to Wi-Fi")));
        assert!(s.iter().any(|x| x.contains("USB 10/100/1000 LAN")));
        assert_eq!(macos_stop_steps().len(), 3);
    }
}
