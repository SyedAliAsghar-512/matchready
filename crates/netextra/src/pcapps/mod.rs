//! Apps on this PC that are using the internet right now.
//!
//! * macOS: `lsof -i -n -P -F pcPn +c 0` (only the current user's processes are visible
//!   without admin, which is what we want).
//! * Windows: `GetExtendedTcpTable` / `GetExtendedUdpTable` with owning PIDs, process names
//!   from `QueryFullProcessImageNameW`, and svchost services from the service manager so
//!   Windows Update / Delivery Optimization are recognised.
//!
//! Read-only: nothing is ever closed, killed or changed. Known heavy apps get a note and a
//! `settingsHint` URI that opens their own settings.

pub mod known;

#[cfg(windows)]
mod windows;

use known::classify;
use mrtypes::{AppError, AppNetUse};
use std::collections::HashMap;
use std::net::IpAddr;

/// One process seen with network sockets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcNet {
    /// Process id.
    pub pid: u32,
    /// Process name (or `svc:<service>` for a recognised Windows service host).
    pub name: String,
    /// Connections to remote (non-loopback, non-link-local) hosts.
    pub connections: u32,
}

/// Parse `lsof -F pcPn` output into per-process remote connection counts.
pub fn parse_lsof(out: &str) -> Vec<ProcNet> {
    let mut v: Vec<ProcNet> = Vec::new();
    let mut cur: Option<ProcNet> = None;
    for line in out.lines() {
        let (tag, val) = match line.chars().next() {
            Some(c) => (c, &line[c.len_utf8()..]),
            None => continue,
        };
        match tag {
            'p' => {
                if let Some(p) = cur.take() {
                    v.push(p);
                }
                cur = val.parse().ok().map(|pid| ProcNet { pid, name: String::new(), connections: 0 });
            }
            'c' => {
                if let Some(p) = cur.as_mut() {
                    p.name = val.to_string();
                }
            }
            'n' => {
                if let Some(p) = cur.as_mut() {
                    if let Some((_, remote)) = val.split_once("->") {
                        if is_remote_endpoint(remote) {
                            p.connections += 1;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    if let Some(p) = cur.take() {
        v.push(p);
    }
    v.retain(|p| p.connections > 0 && !p.name.is_empty());
    v
}

/// "1.2.3.4:443" or "[2a00::1]:443" → true if the host is not loopback / link-local / unspecified.
fn is_remote_endpoint(s: &str) -> bool {
    let host = if let Some(rest) = s.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        s.rsplit_once(':').map(|(h, _)| h).unwrap_or(s)
    };
    let host = host.split('%').next().unwrap_or(host);
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => !(v4.is_loopback() || v4.is_link_local() || v4.is_unspecified()),
        Ok(IpAddr::V6(v6)) => !(v6.is_loopback() || v6.is_unspecified() || (v6.segments()[0] & 0xffc0) == 0xfe80),
        Err(_) => false,
    }
}

/// Group processes into apps (Chrome + its helpers become one "Google Chrome"), attach notes,
/// sort heavy known apps first, then by connection count.
pub fn aggregate(procs: Vec<ProcNet>, self_names: &[&str]) -> Vec<AppNetUse> {
    struct Acc {
        pid: u32,
        best: u32,
        connections: u32,
        note: Option<String>,
        hint: Option<String>,
        heavy: bool,
    }
    let mut map: HashMap<String, Acc> = HashMap::new();
    for p in procs {
        let norm = known::normalize(&p.name);
        if self_names.iter().any(|s| norm == s.to_ascii_lowercase()) {
            continue;
        }
        let k = classify(&p.name);
        let display = match k {
            Some(app) => app.name.to_string(),
            None if p.name.starts_with("svc:") => "Windows services".to_string(),
            None => p.name.rsplit(['/', '\\']).next().unwrap_or(&p.name).trim_end_matches(".exe").to_string(),
        };
        let e = map.entry(display).or_insert(Acc {
            pid: p.pid,
            best: 0,
            connections: 0,
            note: k.map(|a| a.note.to_string()),
            hint: k.and_then(|a| a.settings_hint.map(str::to_string)),
            heavy: k.map(|a| a.heavy).unwrap_or(false),
        });
        e.connections += p.connections;
        if p.connections > e.best {
            e.best = p.connections;
            e.pid = p.pid;
        }
    }
    let mut v: Vec<(bool, AppNetUse)> = map
        .into_iter()
        .map(|(name, a)| (a.heavy, AppNetUse { name, pid: Some(a.pid), connections: a.connections, note: a.note, settings_hint: a.hint }))
        .collect();
    v.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.connections.cmp(&a.1.connections)).then(a.1.name.cmp(&b.1.name)));
    v.into_iter().map(|x| x.1).take(40).collect()
}

/// Names of this app's own processes (excluded from the list).
const SELF_NAMES: &[&str] = &["matchready", "MatchReady"];

/// Apps on this PC with open internet connections. Never changes anything.
pub async fn get_pc_apps() -> Result<Vec<AppNetUse>, AppError> {
    #[cfg(target_os = "macos")]
    {
        let out = crate::util::run_cmd(
            "/usr/sbin/lsof",
            &["-i", "-n", "-P", "-F", "pcPn", "+c", "0"],
            std::time::Duration::from_secs(15),
        )
        .await?;
        // lsof exits 1 when some files could not be listed; the output is still valid.
        Ok(aggregate(parse_lsof(&out.stdout), SELF_NAMES))
    }
    #[cfg(windows)]
    {
        let procs = tokio::task::spawn_blocking(windows::list)
            .await
            .map_err(|e| AppError::new("apps-failed", e.to_string()))??;
        Ok(aggregate(procs, SELF_NAMES))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        Ok(aggregate(vec![], SELF_NAMES))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LSOF: &str = "p580\ncControlCenter\nf8\nPTCP\nn*:7000\np609\ncidentityservicesd\nf12\nPTCP\nn[fe80:14::ff1b]:1024->[fe80:14::6a2]:1024\np700\ncGoogle Chrome Helper\nf20\nPTCP\nn192.168.1.5:50000->142.250.1.1:443\nf21\nPUDP\nn192.168.1.5:50001->142.250.1.2:443\nf22\nPTCP\nn127.0.0.1:50002->127.0.0.1:9222\np701\ncGoogle Chrome\nf5\nPTCP\nn[2a00:1450::1]:50010->[2a00:1450::2]:443\np800\ncqbittorrent\nf3\nPTCP\nn10.0.0.2:1->8.8.8.8:6881\np900\ncMatchReady\nf3\nPTCP\nn10.0.0.2:1->1.1.1.1:443\n";

    #[test]
    fn lsof_parse() {
        let p = parse_lsof(LSOF);
        let names: Vec<(&str, u32)> = p.iter().map(|x| (x.name.as_str(), x.connections)).collect();
        assert_eq!(names, vec![("Google Chrome Helper", 2), ("Google Chrome", 1), ("qbittorrent", 1), ("MatchReady", 1)]);
    }

    #[test]
    fn aggregate_groups_and_orders() {
        let apps = aggregate(parse_lsof(LSOF), SELF_NAMES);
        assert_eq!(apps.len(), 2);
        assert_eq!(apps[0].name, "qBittorrent", "heavy apps first");
        assert!(apps[0].note.as_deref().unwrap().contains("Torrents"));
        assert_eq!(apps[1].name, "Google Chrome");
        assert_eq!(apps[1].connections, 3);
        assert_eq!(apps[1].pid, Some(700));
    }

    #[test]
    fn services_and_unknowns() {
        let procs = vec![
            ProcNet { pid: 1200, name: "svc:wuauserv".into(), connections: 4 },
            ProcNet { pid: 1300, name: "svc:other".into(), connections: 2 },
            ProcNet { pid: 50, name: "C:\\Tools\\weird.exe".into(), connections: 9 },
        ];
        let apps = aggregate(procs, &[]);
        assert_eq!(apps[0].name, "Windows Update");
        assert_eq!(apps[0].settings_hint.as_deref(), Some("ms-settings:windowsupdate"));
        assert_eq!(apps[1].name, "weird");
        assert_eq!(apps[2].name, "Windows services");
    }

    #[test]
    fn remote_endpoint_rules() {
        assert!(is_remote_endpoint("142.250.1.1:443"));
        assert!(is_remote_endpoint("[2a00:1450::2]:443"));
        assert!(!is_remote_endpoint("127.0.0.1:9222"));
        assert!(!is_remote_endpoint("[fe80::1%en0]:1024"));
        assert!(!is_remote_endpoint("*:*"));
    }
}
