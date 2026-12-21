//! Issues, score, verdict and zone levels — pure functions over a finished CheckReport.
//! Every issue id, zone, default severity, threshold and fixId comes from
//! `shared/contracts/issues.md`.

use crate::regions::effective_ms;
use mrtypes::{Band, CheckReport, Grade, Issue, Level, RegionId, RegionPing, Severity, Verdict, Zone};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// Facts that are not inside the report itself.
#[derive(Debug, Clone)]
pub struct ScoringExtras {
    pub game_region: RegionId,
    /// What the user pays for (Mbps), if entered.
    pub package_mbps: Option<f64>,
    /// Increase of the interface error counters (in + out) during the check.
    pub errors_delta: Option<u64>,
}

/// Issues + score + verdict + zones.
#[derive(Debug, Clone, PartialEq)]
pub struct Evaluation {
    pub issues: Vec<Issue>,
    pub score: f64,
    pub verdict: Verdict,
    pub zones: BTreeMap<String, Level>,
}

pub const PTA_LOSS_PCT: f64 = 1.0;
pub const PTA_JITTER_MS: f64 = 15.0;

fn issue(id: &str, severity: Severity, zone: Zone, title: impl Into<String>, detail: impl Into<String>, fix: Option<&str>, technical: Vec<(&str, Value)>) -> Issue {
    Issue {
        id: id.to_string(),
        severity,
        zone,
        title: title.into(),
        detail: detail.into(),
        fix_id: fix.map(str::to_string),
        technical: technical.into_iter().map(|(k, v)| (k.to_string(), v)).collect(),
    }
}

fn fmt_ms(v: f64) -> String {
    if v >= 10.0 {
        format!("{v:.0}")
    } else {
        format!("{v:.1}")
    }
}

fn fmt_pct(v: f64) -> String {
    if (v - v.round()).abs() < 0.05 {
        format!("{v:.0}")
    } else {
        format!("{v:.1}")
    }
}

fn severity_rank(s: Severity) -> u8 {
    match s {
        Severity::Critical => 0,
        Severity::Warning => 1,
        Severity::Note => 2,
        Severity::Good => 3,
    }
}

fn chosen_region(report: &CheckReport, id: RegionId) -> Option<&RegionPing> {
    report.regions.iter().find(|r| r.region_id == id)
}

fn wired(report: &CheckReport) -> bool {
    report.link.kind == "ethernet"
}

/// Build all issues for a report (sorted: critical, warning, note, good).
pub fn build_issues(report: &CheckReport, extras: &ScoringExtras) -> Vec<Issue> {
    let mut out: Vec<Issue> = Vec::new();
    let link = &report.link;

    // ---------------------------------------------------------------- PC / cable
    if link.kind == "wifi" {
        out.push(issue(
            "test-on-wifi",
            Severity::Warning,
            Zone::Pc,
            "Your PC is testing over Wi-Fi",
            "Wi-Fi adds delay and spikes of its own, so these numbers are worse than a cable would give. Plug in an Ethernet cable for a true reading.",
            Some("use-ethernet"),
            vec![("interface", json!(link.interface_name))],
        ));
    }
    if link.kind == "ethernet" {
        let speed = link.speed_mbps;
        let half = link.duplex.as_deref() == Some("half");
        let ten = speed.map(|s| s <= 10.0).unwrap_or(false);
        let below_gig = matches!((speed, extras.package_mbps), (Some(s), Some(p)) if s < 1000.0 && p >= 100.0);
        if half || ten || below_gig {
            let mut detail = match speed {
                Some(s) => format!("Your cable connection is running at only {s:.0} Mbps"),
                None => "Your cable connection is running in a slow mode".to_string(),
            };
            if half {
                detail.push_str(" in half duplex");
            }
            detail.push_str(". A damaged cable, a loose plug or an old port can cap your speed and cause drops.");
            out.push(issue("cable-slow", Severity::Warning, Zone::Pc, "Your cable or port is running slow", detail, Some("cable-port"), vec![("speedMbps", json!(speed)), ("duplex", json!(link.duplex)), ("packageMbps", json!(extras.package_mbps))]));
        }
    }
    if let Some(d) = extras.errors_delta {
        if d > 0 {
            out.push(issue(
                "cable-errors",
                Severity::Warning,
                Zone::Pc,
                "Your connection is reporting errors",
                format!("Your network adapter counted {d} damaged packets during the test. This usually means a bad cable or port."),
                Some("cable-port"),
                vec![("errorsDuringTest", json!(d)), ("errorsIn", json!(link.errors_in)), ("errorsOut", json!(link.errors_out))],
            ));
        }
    }
    if let Some(v) = &report.vpn {
        if v.active {
            out.push(issue(
                "vpn-active",
                Severity::Warning,
                Zone::Pc,
                "A VPN is on",
                format!("Your internet traffic goes through {}. VPNs usually add delay; turn it off before you play unless you need it.", v.name.as_deref().unwrap_or("a VPN")),
                Some("turn-off-vpn"),
                vec![("vpn", json!(v.name))],
            ));
        }
    }
    if link.kind == "wifi" {
        let p = report.router.as_ref().and_then(|r| r.periodic_spike.clone()).or_else(|| report.internet.as_ref().and_then(|r| r.periodic_spike.clone()));
        if let Some(p) = p {
            out.push(issue(
                "periodic-spikes-pc",
                Severity::Warning,
                Zone::Pc,
                format!("Your PC's Wi-Fi spikes every {} seconds", fmt_pct(p.period_sec)),
                "A spike that repeats like clockwork is usually the Wi-Fi adapter scanning for networks. It will hit you mid-fight.",
                Some("wifi-scan-spikes-pc"),
                vec![("periodSec", json!(p.period_sec)), ("confidence", json!(p.confidence)), ("count", json!(p.count))],
            ));
        }
    }

    // ---------------------------------------------------------------- router
    if let Some(r) = &report.router {
        let limit = if wired(report) { 5.0 } else { 15.0 };
        let slow_median = r.median_ms.map(|m| m > limit).unwrap_or(false);
        let slow_p95 = r.p95_ms.map(|p| p > 30.0).unwrap_or(false);
        if r.received > 0 && (slow_median || slow_p95) {
            out.push(issue(
                "router-slow",
                Severity::Warning,
                Zone::Router,
                "Your router is slow to answer",
                format!("Your router takes {} ms to answer (normal is under {} ms{}). A restart often fixes this.", fmt_ms(r.median_ms.unwrap_or(0.0)), limit as u32, if wired(report) { " on a cable" } else { " on Wi-Fi" }),
                Some("restart-router"),
                vec![("medianMs", json!(r.median_ms)), ("p95Ms", json!(r.p95_ms)), ("limitMs", json!(limit))],
            ));
        }
        if wired(report) && r.sent > 0 && r.loss_pct > 0.5 {
            out.push(issue(
                "router-loss",
                Severity::Critical,
                Zone::Router,
                "Packets are getting lost inside your home",
                format!("{}% of test packets to your own router never came back over a cable. That should be zero — restart the router and check the cable.", fmt_pct(r.loss_pct)),
                Some("restart-router"),
                vec![("lossPct", json!(r.loss_pct))],
            ));
        }
    }
    if let Some(b) = &report.busy {
        if b.busy {
            out.push(issue("network-busy", Severity::Warning, Zone::Router, "Someone else is using your internet", b.note.clone(), Some("pause-downloads"), vec![("method", json!(b.method)), ("downMbps", json!(b.down_mbps)), ("upMbps", json!(b.up_mbps))]));
        }
    }
    if let Some(ri) = &report.router_info {
        if let Some(up) = ri.uptime_sec {
            if up < 1800 {
                out.push(issue(
                    "router-restarted-recently",
                    Severity::Note,
                    Zone::Router,
                    "Your router restarted recently",
                    format!("Your router has only been on for {} minutes. If you did not restart it, there may have been a power cut — a small UPS keeps you online.", up / 60),
                    Some("ups-power"),
                    vec![("uptimeSec", json!(up))],
                ));
            }
        }
    }
    if let Some(n) = &report.nat {
        if n.double_nat == Some(true) {
            out.push(issue(
                "double-nat",
                Severity::Note,
                Zone::Router,
                "Two routers are sharing your connection",
                "Your router sits behind another router (double NAT). It does not add ping, but it can block voice chat or hosting. Info only.",
                Some("double-nat"),
                vec![("wanIp", json!(n.wan_ip.as_ref().map(|_| "private")))],
            ));
        }
    }

    // ---------------------------------------------------------------- ISP / internet
    if let Some(i) = &report.internet {
        if i.sent > 0 && i.loss_pct >= PTA_LOSS_PCT {
            out.push(issue(
                "loss-high",
                Severity::Critical,
                Zone::Isp,
                "Your internet is dropping packets",
                format!("{}% of packets never came back. PTA's limit is 1%. Expect teleporting and shots that don't register.", fmt_pct(i.loss_pct)),
                Some("isp-report"),
                vec![("lossPct", json!(i.loss_pct)), ("sent", json!(i.sent)), ("target", json!(i.target)), ("ptaLimitPct", json!(PTA_LOSS_PCT))],
            ));
        }
        if i.longest_loss_burst >= 3 {
            out.push(issue(
                "loss-bursts",
                Severity::Warning,
                Zone::Isp,
                "Your connection cuts out for short moments",
                format!("{} packets in a row were lost. Short drop-outs like this cause freezing and rubber-banding.", i.longest_loss_burst),
                Some("isp-report"),
                vec![("longestLossBurst", json!(i.longest_loss_burst))],
            ));
        }
        if let Some(j) = i.jitter_ms {
            if j > PTA_JITTER_MS {
                out.push(issue(
                    "jitter-high",
                    Severity::Warning,
                    Zone::Isp,
                    "Your ping is jumping around",
                    format!("Your ping changes by {} ms from one packet to the next. PTA's limit is 15 ms. Expect stutter and delayed hits.", fmt_ms(j)),
                    Some("isp-report"),
                    vec![("jitterMs", json!(j)), ("ptaLimitMs", json!(PTA_JITTER_MS))],
                ));
            }
        }
    }
    if let Some(bb) = &report.bufferbloat {
        if matches!(bb.grade, Grade::B | Grade::C | Grade::D | Grade::F) {
            let worst = bb.download.added_ms.unwrap_or(0.0).max(bb.upload.added_ms.unwrap_or(0.0));
            let isp_side = bb.where_ == "isp";
            let (id, zone, fix, tail) = if isp_side {
                ("bufferbloat-isp", Zone::Isp, "isp-report", "Your router stays calm, so the queue is at your ISP.")
            } else {
                ("bufferbloat-home", Zone::Router, "bufferbloat-fix", "The delay builds up in your own router — a speed limit (QoS / SQM) setting can fix it.")
            };
            out.push(issue(
                id,
                Severity::Warning,
                zone,
                "Your ping jumps when the internet is busy",
                format!("When someone downloads or uploads, your ping rises by {} ms (grade {}). {tail}", fmt_ms(worst), bb.grade.as_str()),
                Some(fix),
                vec![("grade", json!(bb.grade.as_str())), ("downloadAddedMs", json!(bb.download.added_ms)), ("uploadAddedMs", json!(bb.upload.added_ms)), ("where", json!(bb.where_))],
            ));
        }
        if let (Some(pkg), Some(down)) = (extras.package_mbps, bb.download.mbps) {
            if pkg > 0.0 && down < pkg * 0.7 {
                out.push(issue(
                    "speed-below-package",
                    Severity::Warning,
                    Zone::Isp,
                    "You are getting less speed than you pay for",
                    format!("We measured {down:.0} Mbps download on a {pkg:.0} Mbps plan ({:.0}%).", down / pkg * 100.0),
                    Some("isp-report-speed"),
                    vec![("measuredMbps", json!(down)), ("packageMbps", json!(pkg))],
                ));
            }
        }
    }
    if let Some(route) = &report.route {
        if let Some(t) = route.problem_hop {
            let hop = route.hops.iter().find(|h| h.ttl == t);
            out.push(issue(
                "route-problem-hop",
                Severity::Warning,
                Zone::Isp,
                format!("The trouble starts at hop {t}"),
                format!(
                    "From hop {t}{} onwards every step is slower or loses packets. That part of the path belongs to your ISP or its partners — include it in your ISP report.",
                    hop.map(|h| format!(" ({})", h.label)).unwrap_or_default()
                ),
                Some("isp-report"),
                vec![("ttl", json!(t)), ("ip", json!(hop.and_then(|h| h.ip.clone()))), ("asn", json!(hop.and_then(|h| h.asn))), ("lossPct", json!(hop.map(|h| h.stats.loss_pct))), ("medianMs", json!(hop.and_then(|h| h.stats.median_ms)))],
            ));
        }
        if let Some(d) = &route.detour {
            if d.extra_ms >= 25.0 {
                out.push(issue(
                    "route-detour",
                    Severity::Warning,
                    Zone::International,
                    format!("Your route takes a detour via {}", d.via),
                    format!("The path to {} goes through {}, adding about {} ms that a direct route would not. Ask your ISP to fix the routing.", route.target_label, d.via, fmt_ms(d.extra_ms)),
                    Some("isp-report-routing"),
                    vec![("via", json!(d.via)), ("extraMs", json!(d.extra_ms)), ("target", json!(route.target))],
                ));
            }
        }
    }
    if let Some(n) = &report.nat {
        if n.cgnat == "yes" || n.cgnat == "likely" {
            out.push(issue(
                "cgnat",
                Severity::Note,
                Zone::Isp,
                if n.cgnat == "yes" { "Your ISP shares your public address (CGNAT)" } else { "Your ISP probably shares your public address (CGNAT)" },
                "Many homes share one internet address. This does NOT raise your PUBG ping; it only matters for hosting or some voice chat. Info only.",
                Some("cgnat-info"),
                vec![("cgnat", json!(n.cgnat))],
            ));
        }
    }
    if let Some(dns) = &report.dns {
        if let Some(sys) = dns.first().filter(|d| d.label == "Your current DNS") {
            if let Some(m) = sys.median_ms {
                if m > 80.0 {
                    out.push(issue(
                        "dns-slow",
                        Severity::Note,
                        Zone::Isp,
                        "Your DNS is slow",
                        format!("Looking up names takes {} ms. This only slows logins and loading screens, never your in-game ping.", fmt_ms(m)),
                        Some("dns-myth"),
                        vec![("resolver", json!(sys.resolver)), ("medianMs", json!(m))],
                    ));
                }
            }
        }
    }
    if let Some(v6) = &report.ipv6 {
        if v6.status == "broken" {
            out.push(issue("ipv6-broken", Severity::Note, Zone::Isp, "IPv6 is set up but not working", "Your connection has an IPv6 address but IPv6 traffic does not get through. Some apps may be slow to connect.", Some("ipv6"), vec![("status", json!(v6.status))]));
        }
    }
    if let Some(m) = &report.mtu {
        if let Some(p) = m.path_mtu {
            if p < 1400 {
                out.push(issue("mtu-low", Severity::Note, Zone::Isp, "Your connection only carries small packets", m.note.clone(), Some("mtu"), vec![("pathMtu", json!(p))]));
            }
        }
    }

    // ---------------------------------------------------------------- regions / servers
    if let Some(chosen) = chosen_region(report, extras.game_region) {
        if let Some(ms) = effective_ms(chosen) {
            if ms > 100.0 {
                let sev = if ms > 200.0 { Severity::Critical } else { Severity::Warning };
                out.push(issue(
                    "ping-high-region",
                    sev,
                    Zone::International,
                    format!("Your ping to {} is high", chosen.name),
                    format!("About {} ms to the {} servers (estimated). Under 60 ms is good; above 100 ms you will feel the delay.", fmt_ms(ms), chosen.name),
                    Some("choose-region"),
                    vec![("regionId", json!(chosen.region_id.as_str())), ("ms", json!(ms)), ("physicsMinMs", json!(chosen.physics_min_ms))],
                ));
            }
            let better = report
                .regions
                .iter()
                .filter(|r| r.region_id != chosen.region_id)
                .filter_map(|r| effective_ms(r).map(|m| (r, m)))
                .filter(|(_, m)| *m <= ms - 25.0)
                .min_by(|a, b| a.1.total_cmp(&b.1));
            if let Some((r, m)) = better {
                out.push(issue(
                    "region-better-available",
                    Severity::Note,
                    Zone::Server,
                    format!("{} looks faster than {}", r.name, chosen.name),
                    format!("About {} ms to {} versus {} ms to {} (estimated). Changing region can lock it for days, so only switch if you mean it.", fmt_ms(m), r.name, fmt_ms(ms), chosen.name),
                    Some("choose-region"),
                    vec![("regionId", json!(r.region_id.as_str())), ("ms", json!(m)), ("chosenMs", json!(ms))],
                ));
            }
        }
    }
    if let Some(inc) = &report.incident {
        if inc.kind == "game" {
            out.push(issue("game-side-problem", Severity::Warning, Zone::Server, inc.title.clone(), format!("{} Players on every ISP are affected, so it is not your connection.", inc.detail), Some("game-side"), vec![("incidentId", json!(inc.id))]));
        } else {
            out.push(issue("incident-active", Severity::Warning, Zone::International, inc.title.clone(), inc.detail.clone(), Some("incident"), vec![("incidentId", json!(inc.id)), ("addedMsEstimate", json!(inc.added_ms_estimate))]));
        }
    }

    // ---------------------------------------------------------------- phone
    if let Some(p) = &report.phone {
        let periodic = p.spike_hunter.as_ref().and_then(|s| s.periodic_spike.clone()).or_else(|| p.to_pc.periodic_spike.clone());
        if let Some(ps) = periodic {
            out.push(issue(
                "phone-periodic-spikes",
                Severity::Critical,
                Zone::Phone,
                format!("Your phone's ping spikes every {} seconds", fmt_pct(ps.period_sec)),
                "A spike that repeats like clockwork is the phone scanning for Wi-Fi networks or location. Turn off Wi-Fi scanning in the phone's settings.",
                Some("phone-scanning"),
                vec![("periodSec", json!(ps.period_sec)), ("confidence", json!(ps.confidence)), ("count", json!(ps.count))],
            ));
        }
        if p.connection != "ethernet" {
            let added = p.added_by_wifi_ms;
            let p95 = p.to_pc.p95_ms;
            if added.map(|a| a > 10.0).unwrap_or(false) || p95.map(|v| v > 30.0).unwrap_or(false) {
                out.push(issue(
                    "phone-wifi-slow",
                    Severity::Warning,
                    Zone::Phone,
                    "Your phone's Wi-Fi is adding delay",
                    match added {
                        Some(a) => format!("Wi-Fi between your phone and router adds about {} ms before the internet even starts.", fmt_ms(a)),
                        None => format!("Your phone's Wi-Fi link has slow moments (worst {} ms).", fmt_ms(p95.unwrap_or(0.0))),
                    },
                    Some("phone-wifi"),
                    vec![("addedByWifiMs", json!(added)), ("p95Ms", json!(p95))],
                ));
            }
        }
    }

    // ---------------------------------------------------------------- Wi-Fi scan
    if let Some(scan) = &report.wifi {
        if let Some(info) = &scan.info {
            let rssi = info.rssi_dbm;
            let snr = info.snr_db;
            let weak = rssi.map(|r| r < -67.0).unwrap_or(false) || snr.map(|s| s < 20.0).unwrap_or(false);
            if weak {
                let sev = if rssi.map(|r| r < -75.0).unwrap_or(false) { Severity::Critical } else { Severity::Warning };
                out.push(issue(
                    "wifi-weak-signal",
                    sev,
                    Zone::Wifi,
                    "Your Wi-Fi signal is weak",
                    match rssi {
                        Some(r) => format!("Signal is {r:.0} dBm{}. Below −67 dBm games start to lag; move closer to the router or use a cable.", snr.map(|s| format!(" (SNR {s:.0} dB)")).unwrap_or_default()),
                        None => format!("The signal is buried in noise (SNR {:.0} dB). Move closer to the router or use a cable.", snr.unwrap_or(0.0)),
                    },
                    Some("move-closer"),
                    vec![("rssiDbm", json!(rssi)), ("snrDb", json!(snr))],
                ));
            }
            if info.band == Some(Band::B2_4) {
                let ssid = info.ssid.clone();
                let bssid_prefix = info.bssid.as_ref().map(|b| b.chars().take(14).collect::<String>().to_ascii_lowercase());
                let five_available = scan.neighbors.iter().any(|n| {
                    n.band != Band::B2_4
                        && ((ssid.is_some() && n.ssid == ssid) || (bssid_prefix.is_some() && n.bssid.as_ref().map(|b| b.chars().take(14).collect::<String>().to_ascii_lowercase()) == bssid_prefix))
                });
                if five_available {
                    out.push(issue("wifi-24ghz", Severity::Note, Zone::Wifi, "You are on 2.4 GHz Wi-Fi", "Your router also offers 5 GHz, which is faster and less crowded at short range. Connect to it for gaming.", Some("use-5ghz"), vec![("channel", json!(info.channel))]));
                }
            }
        }
        if let Some(ch) = &scan.channel {
            if ch.same_channel >= 3 || ch.congestion_score >= 60.0 {
                out.push(issue(
                    "wifi-crowded-channel",
                    Severity::Warning,
                    Zone::Wifi,
                    "Your Wi-Fi channel is crowded",
                    format!("{} strong neighbours share your channel{}. Switching to a quieter channel reduces spikes.", ch.same_channel, ch.channel.map(|c| format!(" ({c})")).unwrap_or_default()),
                    Some("change-channel"),
                    vec![("sameChannel", json!(ch.same_channel)), ("congestionScore", json!(ch.congestion_score)), ("channel", json!(ch.channel))],
                ));
            }
            if ch.band == Some(Band::B2_4) && ch.overlapping > 0 && !matches!(ch.channel, Some(1) | Some(6) | Some(11)) {
                out.push(issue("wifi-interference", Severity::Note, Zone::Wifi, "Nearby Wi-Fi overlaps yours", format!("{} networks partly overlap your channel. On 2.4 GHz, channels 1, 6 and 11 do not overlap.", ch.overlapping), Some("change-channel"), vec![("overlapping", json!(ch.overlapping)), ("channel", json!(ch.channel))]));
            }
            if ch.dfs {
                out.push(issue("wifi-dfs", Severity::Note, Zone::Wifi, "Your Wi-Fi uses a radar-shared channel", "Channels 52–144 must go quiet if radar is detected, which can drop your connection for a minute. Pick 36–48 or 149–165.", Some("change-channel"), vec![("channel", json!(ch.channel))]));
            }
            if ch.weak_security {
                out.push(issue("wifi-weak-security", Severity::Warning, Zone::Wifi, "Your Wi-Fi security is weak", "Old WEP / WPA-TKIP or an open network lets neighbours join and caps speed at about 54 Mbps. Switch to WPA2-AES or WPA3.", Some("wifi-security"), vec![]));
            }
        }
    }

    // ---------------------------------------------------------------- all good
    let has_problem = out.iter().any(|i| matches!(i.severity, Severity::Critical | Severity::Warning));
    if !has_problem {
        out.push(issue("all-good", Severity::Good, Zone::Server, "Your connection looks ready", "Nothing worse than \"okay\" was found on the way to the game server.", None, vec![]));
        out.push(issue(
            "device-not-network",
            Severity::Note,
            Zone::Phone,
            "If the game still stutters, it is probably the phone",
            "Your network looks fine. Stutter can come from low FPS or a hot phone — close background apps and let it cool down.",
            Some("device-performance"),
            vec![],
        ));
    }
    out.sort_by_key(|i| severity_rank(i.severity));
    out
}

fn grade_penalty(g: Grade) -> f64 {
    match g {
        Grade::APlus => 0.0,
        Grade::A => 2.0,
        Grade::B => 8.0,
        Grade::C => 18.0,
        Grade::D => 28.0,
        Grade::F => 38.0,
    }
}

/// 100 minus penalties, capped by the worst issue (critical ≤ 49, warning ≤ 79), 0..100, whole numbers.
pub fn score(report: &CheckReport, issues: &[Issue], game_region: RegionId) -> f64 {
    let mut s = 100.0;
    if let Some(i) = &report.internet {
        if i.sent > 0 {
            s -= 12.0 * i.loss_pct;
        }
        if let Some(j) = i.jitter_ms {
            s -= 1.2 * (j - 5.0).max(0.0);
        }
    }
    if let Some(ms) = chosen_region(report, game_region).and_then(effective_ms) {
        s -= 0.25 * (ms - 60.0).max(0.0);
    }
    if let Some(bb) = &report.bufferbloat {
        s -= grade_penalty(bb.grade);
    }
    if let Some(a) = report.phone.as_ref().and_then(|p| p.added_by_wifi_ms) {
        s -= 0.5 * a.max(0.0);
    }
    if issues.iter().any(|i| i.severity == Severity::Critical) {
        s = s.min(49.0);
    } else if issues.iter().any(|i| i.severity == Severity::Warning) {
        s = s.min(79.0);
    }
    s.clamp(0.0, 100.0).round()
}

pub fn verdict(score: f64) -> Verdict {
    if score >= 80.0 {
        Verdict::Ready
    } else if score >= 50.0 {
        Verdict::Playable
    } else {
        Verdict::NotRecommended
    }
}

/// Which zones the check actually measured.
pub fn tested_zones(report: &CheckReport, game_region: RegionId) -> Vec<Zone> {
    let mut z = vec![Zone::Pc];
    if report.phone.is_some() {
        z.push(Zone::Phone);
    }
    if report.wifi.as_ref().map(|w| w.info.is_some()).unwrap_or(false) {
        z.push(Zone::Wifi);
    }
    if report.router.as_ref().map(|r| r.sent > 0).unwrap_or(false) {
        z.push(Zone::Router);
    }
    if report.internet.as_ref().map(|r| r.sent > 0).unwrap_or(false) {
        z.push(Zone::Isp);
    }
    let chosen_measured = chosen_region(report, game_region).map(|r| r.estimate.is_some()).unwrap_or(false);
    if report.route.is_some() || chosen_measured {
        z.push(Zone::International);
    }
    if !report.regions.is_empty() || !report.servers.is_empty() {
        z.push(Zone::Server);
    }
    z
}

/// Zone levels: worst issue severity (critical → bad, warning → okay, else good), `info` when the
/// zone was not tested and has no problems.
pub fn zone_levels(report: &CheckReport, issues: &[Issue], game_region: RegionId) -> BTreeMap<String, Level> {
    let tested = tested_zones(report, game_region);
    let all = [Zone::Phone, Zone::Wifi, Zone::Pc, Zone::Router, Zone::Isp, Zone::International, Zone::Server];
    all.iter()
        .map(|z| {
            let worst = issues.iter().filter(|i| i.zone == *z).map(|i| i.severity).min_by_key(|s| severity_rank(*s));
            let level = match worst {
                Some(Severity::Critical) => Level::Bad,
                Some(Severity::Warning) => Level::Okay,
                _ if tested.contains(z) => Level::Good,
                _ => Level::Info,
            };
            (z.as_str().to_string(), level)
        })
        .collect()
}

/// Everything at once.
pub fn evaluate(report: &CheckReport, extras: &ScoringExtras) -> Evaluation {
    let issues = build_issues(report, extras);
    let score = score(report, &issues, extras.game_region);
    let verdict = verdict(score);
    let zones = zone_levels(report, &issues, extras.game_region);
    Evaluation { issues, score, verdict, zones }
}

#[cfg(test)]
mod tests;
