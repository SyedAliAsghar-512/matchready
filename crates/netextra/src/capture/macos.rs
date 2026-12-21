//! macOS capture: tcpdump as root through `osascript … with administrator privileges`.

use super::{CaptureInterface, PacketMeta};
use crate::util::{applescript_quote, run_cmd, sh_quote, TempFile};
use mrtypes::AppError;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

/// Shell script run as root. Arguments: out-file sentinel max-seconds interface owner-uid.
/// tcpdump runs in the background; the loop stops it when the sentinel file is removed, when
/// `max` seconds pass, or if tcpdump dies. The file is then handed back to the user.
const ROOT_SCRIPT: &str = r#"#!/bin/sh
OUT="$1"; SENT="$2"; MAX="$3"; IFACE="$4"; OWNER="$5"
# -G MAX -W 1: tcpdump stops on its own after MAX seconds, even if the app quits mid-capture.
# The iPhone USB mirror (rvi*) defaults to Apple's PKTAP link type, and files tcpdump writes in
# that mode can't be read back. Ask for plain Raw IP instead (tested on rvi0: works).
case "$IFACE" in
  rvi*) /usr/sbin/tcpdump -i "$IFACE" -y RAW -n -s 96 -U -G "$MAX" -W 1 -w "$OUT" 'udp or tcp' >/dev/null 2>"$OUT.log" & ;;
  *)    /usr/sbin/tcpdump -i "$IFACE" -n -s 96 -U -G "$MAX" -W 1 -w "$OUT" 'udp or tcp' >/dev/null 2>"$OUT.log" & ;;
esac
PID=$!
i=0
while [ -f "$SENT" ] && [ "$i" -lt "$MAX" ] && kill -0 "$PID" 2>/dev/null; do
  sleep 1
  i=$((i+1))
done
kill -INT "$PID" 2>/dev/null
wait "$PID" 2>/dev/null
chown "$OWNER" "$OUT" "$OUT.log" 2>/dev/null
chmod 600 "$OUT" "$OUT.log" 2>/dev/null
exit 0
"#;

const PROMPT: &str = "MatchReady needs administrator rights to read packet timing (headers only, never content) on the adapter your phone uses. It stops by itself.";

pub(crate) struct Platform {
    child: tokio::process::Child,
    pcap: TempFile,
    log: TempFile,
    sentinel: TempFile,
    _script: TempFile,
}

/// Build the AppleScript command (pure; unit-tested for quoting).
pub(crate) fn osascript_command(script: &Path, out: &Path, sentinel: &Path, max_secs: u64, iface: &str, uid: u32) -> String {
    let shell = format!(
        "/bin/sh {} {} {} {} {} {}",
        sh_quote(&script.to_string_lossy()),
        sh_quote(&out.to_string_lossy()),
        sh_quote(&sentinel.to_string_lossy()),
        max_secs,
        sh_quote(iface),
        uid
    );
    format!("do shell script {} with prompt {} with administrator privileges", applescript_quote(&shell), applescript_quote(PROMPT))
}

impl Platform {
    pub(crate) async fn start(iface: &str, max_secs: u64) -> Result<Platform, AppError> {
        if !iface.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err(AppError::new("bad-interface", "That network adapter name is not valid on macOS."));
        }
        let io = |e: std::io::Error| AppError::new("capture-failed", format!("Could not prepare the capture: {e}"));
        let pcap = TempFile::new("cap", "pcap")?;
        let log = TempFile::adopt(pcap.path().with_extension("pcap.log"));
        let sentinel = TempFile::new("cap-run", "flag")?;
        let script = TempFile::new("cap-script", "sh")?;
        tokio::fs::write(sentinel.path(), b"run").await.map_err(io)?;
        tokio::fs::write(script.path(), ROOT_SCRIPT).await.map_err(io)?;
        let uid = tokio::fs::metadata(sentinel.path()).await.map_err(io)?.uid();
        let cmd = osascript_command(script.path(), pcap.path(), sentinel.path(), max_secs, iface, uid);
        let mut child = tokio::process::Command::new("/usr/bin/osascript")
            .arg("-e")
            .arg(cmd)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| AppError::new("capture-failed", format!("Could not ask for administrator rights: {e}")))?;
        // wait for the password prompt to be answered and tcpdump to create the file
        let deadline = tokio::time::Instant::now() + Duration::from_secs(180);
        loop {
            if tokio::fs::metadata(pcap.path()).await.is_ok() {
                break;
            }
            if let Ok(Some(_status)) = child.try_wait() {
                let mut err = String::new();
                if let Some(mut e) = child.stderr.take() {
                    use tokio::io::AsyncReadExt;
                    let _ = e.read_to_string(&mut err).await;
                }
                if err.contains("-128") || err.to_ascii_lowercase().contains("cancel") {
                    return Err(AppError::new("admin-declined", "Packet capture needs the administrator password. Nothing was changed."));
                }
                let tlog = tokio::fs::read_to_string(log.path()).await.unwrap_or_default();
                return Err(AppError::new(
                    "capture-failed",
                    format!("Packet capture could not start: {}", if tlog.trim().is_empty() { err.trim().to_string() } else { tlog.trim().to_string() }),
                ));
            }
            if tokio::time::Instant::now() >= deadline {
                let _ = tokio::fs::remove_file(sentinel.path()).await;
                let _ = child.kill().await;
                return Err(AppError::new("capture-timeout", "No answer to the administrator prompt."));
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        Ok(Platform { child, pcap, log, sentinel, _script: script })
    }

    /// Packets captured so far (headers only), read from the running capture file.
    pub(crate) async fn snapshot(&self) -> Vec<PacketMeta> {
        let path = self.pcap.path().to_path_buf();
        tokio::task::spawn_blocking(move || super::parse_capture_file(&path).unwrap_or_default()).await.unwrap_or_default()
    }

    #[allow(dead_code)]
    pub(crate) async fn progress(&self) -> (u64, u64) {
        let path = self.pcap.path().to_path_buf();
        tokio::task::spawn_blocking(move || {
            let pk = super::parse_capture_file(&path).unwrap_or_default();
            let flows = super::build_flows(&pk).len() as u64;
            (pk.len() as u64, flows)
        })
        .await
        .unwrap_or((0, 0))
    }

    pub(crate) async fn stop(mut self) -> Result<(Vec<PacketMeta>, bool), AppError> {
        let _ = tokio::fs::remove_file(self.sentinel.path()).await;
        if tokio::time::timeout(Duration::from_secs(15), self.child.wait()).await.is_err() {
            let _ = self.child.kill().await;
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
        let path = self.pcap.path().to_path_buf();
        let packets = tokio::task::spawn_blocking(move || super::parse_capture_file(&path))
            .await
            .map_err(|e| AppError::new("capture-failed", e.to_string()))??;
        // temp files (capture, log, script, sentinel) are deleted when `self` drops here
        drop(self.log);
        Ok((packets, false))
    }
}

/// Parse `ifconfig` output into (name, up, active, has_ipv4).
pub(crate) fn parse_ifconfig_blocks(out: &str) -> Vec<(String, bool, bool, bool)> {
    let mut v: Vec<(String, bool, bool, bool)> = Vec::new();
    for line in out.lines() {
        if !line.starts_with(['\t', ' ']) {
            if let Some((name, rest)) = line.split_once(": flags=") {
                let up = rest.split('<').nth(1).map(|f| f.split('>').next().unwrap_or("").split(',').any(|x| x == "UP")).unwrap_or(false);
                v.push((name.to_string(), up, false, false));
            }
            continue;
        }
        if let Some(cur) = v.last_mut() {
            let l = line.trim();
            if l == "status: active" {
                cur.2 = true;
            } else if l.starts_with("inet ") {
                cur.3 = true;
            }
        }
    }
    v
}

/// Parse `networksetup -listallhardwareports` into device -> port name.
pub(crate) fn parse_hardware_ports(out: &str) -> Vec<(String, String)> {
    let mut v = Vec::new();
    let mut port: Option<String> = None;
    for line in out.lines() {
        if let Some(p) = line.strip_prefix("Hardware Port: ") {
            port = Some(p.trim().to_string());
        } else if let Some(d) = line.strip_prefix("Device: ") {
            if let Some(p) = port.take() {
                v.push((d.trim().to_string(), p));
            }
        }
    }
    v
}

/// Build the interface list (pure).
pub(crate) fn build_interfaces(blocks: &[(String, bool, bool, bool)], ports: &[(String, String)], default_iface: Option<&str>) -> Vec<CaptureInterface> {
    let mut out: Vec<CaptureInterface> = Vec::new();
    for (name, up, active, inet) in blocks {
        if !up {
            continue;
        }
        let port = ports.iter().find(|p| &p.0 == name).map(|p| p.1.clone());
        let is_sharing_bridge = name.starts_with("bridge") && name.trim_start_matches("bridge").parse::<u32>().map(|n| n >= 100).unwrap_or(false);
        let (kind, display) = if is_sharing_bridge {
            ("sharing", format!("Internet Sharing ({name})"))
        } else if name.starts_with("rvi") {
            ("usb-mirror", format!("iPhone over USB ({name})"))
        } else if let Some(p) = &port {
            if !(*active || *inet) || p.starts_with("Thunderbolt") {
                continue;
            }
            (if p == "Wi-Fi" { "wifi" } else { "ethernet" }, format!("{p} ({name})"))
        } else {
            continue;
        };
        out.push(CaptureInterface { name: name.clone(), display_name: display, kind: kind.into(), suggested: false });
    }
    let pick = out
        .iter()
        .position(|i| i.kind == "sharing")
        .or_else(|| out.iter().position(|i| i.kind == "usb-mirror"))
        .or_else(|| default_iface.and_then(|d| out.iter().position(|i| i.name == d)));
    if let Some(i) = pick {
        out[i].suggested = true;
    }
    out
}

pub(crate) async fn list_interfaces_with(fresh_mirror: Option<&str>) -> Result<Vec<CaptureInterface>, AppError> {
    let mut list = list_interfaces().await?;
    if let Some(fresh) = fresh_mirror {
        // only the fresh mirror carries the phone's traffic: drop stale ones and suggest it
        list.retain(|i| i.kind != "usb-mirror" || i.name == fresh);
        if list.iter().any(|i| i.name == fresh) {
            for i in list.iter_mut() {
                i.suggested = i.name == fresh;
            }
        }
    }
    Ok(list)
}

pub(crate) async fn list_interfaces() -> Result<Vec<CaptureInterface>, AppError> {
    let ifc = run_cmd("/sbin/ifconfig", &[], Duration::from_secs(5)).await?;
    let ports = run_cmd("/usr/sbin/networksetup", &["-listallhardwareports"], Duration::from_secs(10))
        .await
        .map(|o| parse_hardware_ports(&o.stdout))
        .unwrap_or_default();
    let route = run_cmd("/sbin/route", &["-n", "get", "default"], Duration::from_secs(5)).await.ok();
    let default_iface = route.and_then(|r| crate::lan::parse::parse_route_get(&r.stdout).1);
    Ok(build_interfaces(&parse_ifconfig_blocks(&ifc.stdout), &ports, default_iface.as_deref()))
}

const RVICTL: &str = "/Library/Apple/usr/bin/rvictl";

/// Steps for capturing an iPhone's traffic over USB (Remote Virtual Interface).
pub fn rvictl_instructions() -> Vec<String> {
    vec![
        "Connect the iPhone to this Mac with a USB cable and tap \"Trust\" on the phone.".into(),
        "Open Finder, click the iPhone in the sidebar, then click the text under its name until the UDID appears. Right-click it and copy.".into(),
        "Paste the UDID in MatchReady and press Start. MatchReady runs `rvictl -s <UDID>`, which creates the rvi0 adapter (needs Xcode or its command line tools).".into(),
        "Choose \"iPhone over USB (rvi0)\" as the adapter and start the capture. Your iPhone keeps using its own Wi-Fi or mobile data; nothing is rerouted.".into(),
    ]
}

fn valid_udid(udid: &str) -> bool {
    let u = udid.trim();
    (24..=40).contains(&u.len()) && u.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

/// Start the iPhone USB mirror interface (`rvictl -s <udid>`).
pub async fn rvictl_start(udid: &str) -> Result<(), AppError> {
    if !valid_udid(udid) {
        return Err(AppError::new("bad-udid", "That does not look like an iPhone UDID."));
    }
    if tokio::fs::metadata(RVICTL).await.is_err() {
        return Err(AppError::new("rvictl-missing", "rvictl was not found. Install Xcode from the App Store, open it once, then try again."));
    }
    let out = run_cmd(RVICTL, &["-s", udid.trim()], Duration::from_secs(20)).await?;
    if out.stdout.contains("SUCCEEDED") || out.status_ok {
        Ok(())
    } else {
        Err(AppError::new("rvictl-failed", format!("Could not start the iPhone USB interface: {}", out.stdout.trim())))
    }
}

/// Turn a USB serial number into an iPhone UDID: newer devices report 24 hex digits that
/// need a dash after the first 8 ("00008150-0019…"); older ones use the 40-digit form as is.
pub fn udid_from_serial(serial: &str) -> Option<String> {
    let s = serial.trim();
    if !s.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    match s.len() {
        24 => Some(format!("{}-{}", &s[..8], &s[8..])),
        40 => Some(s.to_string()),
        _ => None,
    }
}

fn collect_iphones(v: &serde_json::Value, out: &mut Vec<String>) {
    match v {
        serde_json::Value::Object(m) => {
            let name = m.get("_name").and_then(|n| n.as_str()).unwrap_or("");
            if name.contains("iPhone") || name.contains("iPad") {
                if let Some(u) = m.get("serial_num").and_then(|n| n.as_str()).and_then(udid_from_serial) {
                    if !out.contains(&u) {
                        out.push(u);
                    }
                }
            }
            for child in m.values() {
                collect_iphones(child, out);
            }
        }
        serde_json::Value::Array(a) => a.iter().for_each(|c| collect_iphones(c, out)),
        _ => {}
    }
}

/// UDIDs of iPhones / iPads plugged in by USB (read from System Information; no Xcode needed).
pub async fn connected_iphones() -> Vec<String> {
    let Ok(out) = run_cmd("/usr/sbin/system_profiler", &["SPUSBDataType", "-json"], Duration::from_secs(25)).await else { return vec![] };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&out.stdout) else { return vec![] };
    let mut found = Vec::new();
    collect_iphones(&v, &mut found);
    found
}

/// Start a fresh USB mirror for a plugged-in iPhone and return its interface (e.g. "rvi0").
/// After the phone is unplugged and plugged back in, an old `rvi` interface stays behind but
/// carries nothing, so any old mapping for the phone is removed first (no admin needed).
pub async fn ensure_iphone_mirror() -> Option<String> {
    let phones = connected_iphones().await;
    let udid = phones.first()?;
    if tokio::fs::metadata(RVICTL).await.is_err() {
        return None;
    }
    for _ in 0..3 {
        match run_cmd(RVICTL, &["-x", udid], Duration::from_secs(15)).await {
            Ok(o) if o.stdout.contains("SUCCEEDED") => continue,
            _ => break,
        }
    }
    let out = run_cmd(RVICTL, &["-s", udid], Duration::from_secs(20)).await.ok()?;
    if !out.stdout.contains("SUCCEEDED") {
        return None;
    }
    // "Starting device 00008150-… [SUCCEEDED] with interface rvi0"
    out.stdout.split_whitespace().find(|w| w.starts_with("rvi")).map(|w| w.trim_matches(|c: char| !c.is_ascii_alphanumeric()).to_string())
}

/// Remove the iPhone USB mirror interface (`rvictl -x <udid>`).
pub async fn rvictl_stop(udid: &str) -> Result<(), AppError> {
    if !valid_udid(udid) {
        return Err(AppError::new("bad-udid", "That does not look like an iPhone UDID."));
    }
    run_cmd(RVICTL, &["-x", udid.trim()], Duration::from_secs(20)).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    const IFCONFIG: &str = "lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384\n\tinet 127.0.0.1 netmask 0xff000000\nen0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500\n\tether a4:83:e7:b0:ac:61\n\tinet 192.168.1.5 netmask 0xffffff00 broadcast 192.168.1.255\n\tstatus: active\nen5: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500\n\tether 00:e0:4c:68:00:01\n\tstatus: active\nen6: flags=8822<BROADCAST,SMART,SIMPLEX,MULTICAST> mtu 1500\nbridge0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500\n\tstatus: inactive\nbridge100: flags=8a63<UP,BROADCAST,SMART,RUNNING,ALLMULTI,SIMPLEX,MULTICAST> mtu 1500\n\tinet 192.168.2.1 netmask 0xffffff00 broadcast 192.168.2.255\n\tstatus: active\nrvi0: flags=3005<UP,DEBUG,LINK0,LINK1> mtu 0\n";
    const PORTS: &str = "\nHardware Port: Thunderbolt Bridge\nDevice: bridge0\nEthernet Address: 82:c6:d5:c9:0c:01\n\nHardware Port: Wi-Fi\nDevice: en0\nEthernet Address: a4:83:e7:b0:ac:61\n\nHardware Port: USB 10/100/1000 LAN\nDevice: en5\nEthernet Address: 00:e0:4c:68:00:01\n\nHardware Port: USB LAN 2\nDevice: en6\n";

    #[test]
    fn interface_list() {
        let blocks = parse_ifconfig_blocks(IFCONFIG);
        assert_eq!(blocks.len(), 7);
        let ports = parse_hardware_ports(PORTS);
        assert_eq!(ports.len(), 4);
        let list = build_interfaces(&blocks, &ports, Some("en0"));
        let names: Vec<&str> = list.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, vec!["en0", "en5", "bridge100", "rvi0"]);
        assert_eq!(list[0].kind, "wifi");
        assert_eq!(list[1].display_name, "USB 10/100/1000 LAN (en5)");
        assert!(list[2].suggested && list[2].kind == "sharing");
        assert_eq!(list.iter().filter(|i| i.suggested).count(), 1);
        // without sharing the iPhone mirror wins, then the default adapter
        let no_bridge: Vec<_> = blocks.iter().filter(|b| b.0 != "bridge100").cloned().collect();
        assert!(build_interfaces(&no_bridge, &ports, Some("en0")).iter().find(|i| i.suggested).unwrap().name == "rvi0");
        let plain: Vec<_> = no_bridge.iter().filter(|b| b.0 != "rvi0").cloned().collect();
        assert!(build_interfaces(&plain, &ports, Some("en0")).iter().find(|i| i.suggested).unwrap().name == "en0");
    }

    #[test]
    fn udid_from_usb_serial() {
        assert_eq!(udid_from_serial("000081500019493E0112401C").as_deref(), Some("00008150-0019493E0112401C"));
        assert_eq!(udid_from_serial(&"a".repeat(40)).as_deref(), Some("a".repeat(40).as_str()));
        assert!(udid_from_serial("not-a-serial").is_none());
        let json: serde_json::Value = serde_json::from_str(r#"{"SPUSBDataType":[{"_items":[{"_name":"iPhone","serial_num":"000081500019493E0112401C"},{"_name":"USB Keyboard","serial_num":"123"}]}]}"#).unwrap();
        let mut out = vec![];
        collect_iphones(&json, &mut out);
        assert_eq!(out, vec!["00008150-0019493E0112401C".to_string()]);
    }

    #[test]
    fn applescript_is_quoted() {
        let c = osascript_command(Path::new("/tmp/a b/s.sh"), Path::new("/tmp/o'x.pcap"), Path::new("/tmp/f"), 300, "bridge100", 501);
        assert!(c.starts_with("do shell script \"/bin/sh '/tmp/a b/s.sh' '/tmp/o'\\\\''x.pcap' '/tmp/f' 300 'bridge100' 501\""), "{c}");
        assert!(c.ends_with("with administrator privileges"));
    }

    #[test]
    fn udid_check() {
        assert!(valid_udid("00008030-001A2B3C4D5E602E"));
        assert!(valid_udid("a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2"));
        assert!(!valid_udid("123"));
        assert!(!valid_udid("00008030-001A2B3C4D5E602E; rm"));
    }

    /// Runs the root script without root against a nonexistent interface to prove the
    /// watchdog exits by itself and hands back the log.
    #[tokio::test]
    async fn root_script_exits_on_its_own() {
        let dir = TempFile::new("t", "d").unwrap();
        let script = dir.path().with_extension("sh");
        std::fs::write(&script, ROOT_SCRIPT).unwrap();
        let out = dir.path().with_extension("pcap");
        let sent = dir.path().with_extension("flag");
        std::fs::write(&sent, b"x").unwrap();
        let r = run_cmd(
            "/bin/sh",
            &[&script.to_string_lossy(), &out.to_string_lossy(), &sent.to_string_lossy(), "3", "nosuchif0", "0"],
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        assert!(r.status_ok);
        let log = std::fs::read_to_string(out.with_extension("pcap.log")).unwrap_or_default();
        assert!(!log.is_empty(), "tcpdump error is logged");
        for p in [script, out.clone(), out.with_extension("pcap.log"), sent] {
            let _ = std::fs::remove_file(p);
        }
    }
}
