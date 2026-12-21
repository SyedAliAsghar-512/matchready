//! Pure builders for the Windows capture (PowerShell scripts, adapter list). Compiled on all
//! platforms so they are unit-tested everywhere.

#![cfg_attr(not(windows), allow(dead_code))]

use super::CaptureInterface;
use crate::util::ps_quote;

/// Elevated script (pure builder; values are embedded as PowerShell literals).
pub(crate) fn elevated_script(etl: &str, pcapng: &str, sentinel: &str, started: &str, done: &str, max_secs: u64) -> String {
    format!(
        r#"$ErrorActionPreference = 'Continue'
$etl = {etl}
$pcap = {pcap}
$sent = {sent}
$started = {started}
$done = {done}
$max = {max}
$o = & pktmon start --capture --comp nics --pkt-size 128 --file-name $etl --file-size 256 2>&1
if ($LASTEXITCODE -ne 0) {{
  Set-Content -LiteralPath $done -Value ('start-failed: ' + ($o | Out-String))
  exit 1
}}
Set-Content -LiteralPath $started -Value 'ok'
try {{
  $i = 0
  while ((Test-Path -LiteralPath $sent) -and ($i -lt $max)) {{ Start-Sleep -Seconds 1; $i++ }}
}} finally {{
  & pktmon stop 2>&1 | Out-Null
}}
$c = & pktmon etl2pcap $etl --out $pcap 2>&1
Remove-Item -LiteralPath $etl -ErrorAction SilentlyContinue
Set-Content -LiteralPath $done -Value ('ok ' + ($c | Out-String))
"#,
        etl = ps_quote(etl),
        pcap = ps_quote(pcapng),
        sent = ps_quote(sentinel),
        started = ps_quote(started),
        done = ps_quote(done),
        max = max_secs
    )
}

/// Non-elevated launcher command: starts the script elevated, exit 5 if UAC was refused.
pub(crate) fn launcher_command(script: &str) -> String {
    let inner = format!("-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{script}\"");
    format!(
        "try {{ Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -ArgumentList {} -ErrorAction Stop | Out-Null; exit 0 }} catch {{ exit 5 }}",
        ps_quote(&inner)
    )
}

/// (friendly, description, ifType, IPv4s) -> interface list with one suggestion.
pub(crate) fn build_list(ads: Vec<(String, String, u32, Vec<std::net::Ipv4Addr>)>, default_ip: Option<std::net::Ipv4Addr>) -> Vec<CaptureInterface> {
    let ics_ip = std::net::Ipv4Addr::new(192, 168, 137, 1);
    let mut out: Vec<CaptureInterface> = Vec::new();
    let mut default_idx = None;
    for (friendly, desc, if_type, ips) in ads {
        let d = desc.to_ascii_lowercase();
        let kind = if d.contains("wi-fi direct virtual") || d.contains("hosted network") {
            "hotspot"
        } else if ips.contains(&ics_ip) {
            "ics"
        } else if if_type == 71 {
            "wifi"
        } else if if_type == 6 {
            "ethernet"
        } else {
            "other"
        };
        if default_ip.is_some_and(|ip| ips.contains(&ip)) {
            default_idx = Some(out.len());
        }
        let label = match kind {
            "hotspot" => format!("Mobile hotspot ({friendly})"),
            "ics" => format!("Shared connection ({friendly})"),
            _ => format!("{friendly} ({desc})"),
        };
        out.push(CaptureInterface { name: friendly, display_name: label, kind: kind.into(), suggested: false });
    }
    let pick = out
        .iter()
        .position(|i| i.kind == "ics")
        .or_else(|| out.iter().position(|i| i.kind == "hotspot"))
        .or(default_idx);
    if let Some(i) = pick {
        out[i].suggested = true;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    #[test]
    fn script_embeds_literals() {
        let s = elevated_script("C:\\Users\\O'Neil\\AppData\\Local\\Temp\\a.etl", "C:\\t\\a.pcapng", "C:\\t\\run.flag", "C:\\t\\s.txt", "C:\\t\\d.txt", 300);
        assert!(s.contains("$etl = 'C:\\Users\\O''Neil\\AppData\\Local\\Temp\\a.etl'"), "{s}");
        assert!(s.contains("pktmon start --capture --comp nics --pkt-size 128 --file-name $etl"));
        assert!(s.contains("pktmon etl2pcap $etl --out $pcap"));
        assert!(s.contains("$max = 300"));
        assert!(s.contains("finally"));
    }

    #[test]
    fn launcher_quotes_path() {
        let l = launcher_command("C:\\Users\\Ali Khan\\AppData\\Local\\Temp\\x.ps1");
        assert!(l.contains("-Verb RunAs"));
        assert!(l.contains("-File \"C:\\Users\\Ali Khan\\AppData\\Local\\Temp\\x.ps1\"'"), "{l}");
        assert!(l.contains("catch { exit 5 }"));
    }

    #[test]
    fn adapter_list_suggests_ics() {
        let ads = vec![
            ("Ethernet".to_string(), "Realtek PCIe GbE Family Controller".to_string(), 6u32, vec![Ipv4Addr::new(192, 168, 1, 20)]),
            ("Wi-Fi".to_string(), "Intel(R) Wi-Fi 6 AX201".to_string(), 71, vec![Ipv4Addr::new(192, 168, 1, 21)]),
            ("Ethernet 2".to_string(), "ASIX USB 3.0 Gigabit".to_string(), 6, vec![Ipv4Addr::new(192, 168, 137, 1)]),
        ];
        let l = build_list(ads.clone(), Some(Ipv4Addr::new(192, 168, 1, 20)));
        assert_eq!(l[2].kind, "ics");
        assert!(l[2].suggested);
        assert_eq!(l.iter().filter(|i| i.suggested).count(), 1);
        assert_eq!(l[0].kind, "ethernet");
        assert_eq!(l[1].kind, "wifi");
        let hotspot = vec![("Local Area Connection* 10".to_string(), "Microsoft Wi-Fi Direct Virtual Adapter #2".to_string(), 71u32, vec![Ipv4Addr::new(192, 168, 137, 1)])];
        let l = build_list(hotspot, None);
        assert_eq!(l[0].kind, "hotspot");
        assert!(l[0].suggested);
        let l = build_list(ads[..2].to_vec(), Some(Ipv4Addr::new(192, 168, 1, 21)));
        assert!(l[1].suggested && !l[0].suggested);
    }
}
