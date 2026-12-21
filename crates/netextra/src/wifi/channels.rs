//! Pure channel math and congestion scoring for the Wi-Fi analyzer.
//!
//! Model: every network occupies a frequency range given by its primary channel and width.
//! A neighbour hurts our channel by `overlap fraction × linear power weight`, where the weight
//! is the neighbour's received power in milliwatts relative to −70 dBm (so −60 dBm counts 10×,
//! −80 dBm counts 0.1×). Neighbours weaker than −85 dBm are ignored. Strong-enough neighbours
//! (≥ −82 dBm, the usual carrier-sense threshold) that overlap at least half our channel also
//! add a small fixed airtime-sharing term. The total is mapped to 0–100 with
//! `100 × (1 − e^(−(load/5 + 0.1 × contenders)))`.

use mrtypes::{Band, BestChannel, ChannelReport, Level, WifiInfo, WifiNeighbor};

/// Signals weaker than this are ignored entirely.
pub const IGNORE_BELOW_DBM: f64 = -85.0;
/// Carrier-sense threshold: neighbours at or above this share airtime with us.
pub const CONTENDER_DBM: f64 = -82.0;

/// Centre frequency (MHz) of a 20 MHz channel.
pub fn channel_frequency_mhz(band: Band, channel: u32) -> Option<f64> {
    match band {
        Band::B2_4 => match channel {
            1..=13 => Some(2407.0 + 5.0 * channel as f64),
            14 => Some(2484.0),
            _ => None,
        },
        Band::B5 => match channel {
            32..=177 => Some(5000.0 + 5.0 * channel as f64),
            _ => None,
        },
        Band::B6 => match channel {
            1..=233 => Some(5950.0 + 5.0 * channel as f64),
            _ => None,
        },
    }
}

/// Band and channel number from a centre frequency in MHz (e.g. from Windows `ulChCenterFrequency / 1000`).
pub fn channel_from_frequency_mhz(freq: f64) -> Option<(Band, u32)> {
    let f = freq.round() as i64;
    match f {
        2484 => Some((Band::B2_4, 14)),
        2412..=2472 if (f - 2407) % 5 == 0 => Some((Band::B2_4, ((f - 2407) / 5) as u32)),
        5160..=5885 if f % 5 == 0 => Some((Band::B5, ((f - 5000) / 5) as u32)),
        5955..=7115 if (f - 5950) % 5 == 0 => Some((Band::B6, ((f - 5950) / 5) as u32)),
        _ => None,
    }
}

/// Normalise a width to one of 20/40/80/160 (0 or unknown -> 20).
pub fn norm_width(width_mhz: u32) -> u32 {
    match width_mhz {
        w if w >= 160 => 160,
        w if w >= 80 => 80,
        w if w >= 40 => 40,
        _ => 20,
    }
}

/// Frequency range (low, high) in MHz occupied by a network on `channel` with `width_mhz`.
///
/// 2.4 GHz uses the 22 MHz DSSS mask per 20 MHz; a 40 MHz network is assumed to bond upward
/// for channels ≤ 7 and downward above (the common HT40+/HT40− layout). 5 and 6 GHz use the
/// fixed 40/80/160 MHz blocks.
pub fn channel_range_mhz(band: Band, channel: u32, width_mhz: u32) -> Option<(f64, f64)> {
    let w = norm_width(width_mhz);
    let c = channel_frequency_mhz(band, channel)?;
    match band {
        Band::B2_4 => {
            if w >= 40 {
                if channel <= 7 {
                    Some((c - 11.0, c + 31.0))
                } else {
                    Some((c - 31.0, c + 11.0))
                }
            } else {
                Some((c - 11.0, c + 11.0))
            }
        }
        Band::B5 | Band::B6 => {
            let (base, step_ok) = match band {
                Band::B5 if channel >= 149 => (149u32, (channel - 149).is_multiple_of(4)),
                Band::B5 if channel >= 36 => (36u32, (channel - 36).is_multiple_of(4)),
                Band::B6 => (1u32, (channel - 1).is_multiple_of(4)),
                _ => return Some((c - 10.0, c + 10.0)),
            };
            if !step_ok || w == 20 {
                return Some((c - 10.0, c + 10.0));
            }
            let idx = (channel - base) / 4;
            let n = w / 20;
            let start = idx - idx % n;
            let low_ch = base + start * 4;
            let low = channel_frequency_mhz(band, low_ch)? - 10.0;
            Some((low, low + w as f64))
        }
    }
}

/// Fraction (0..1) of range `mine` that is covered by range `other`.
pub fn overlap_fraction(mine: (f64, f64), other: (f64, f64)) -> f64 {
    let width = mine.1 - mine.0;
    if width <= 0.0 {
        return 0.0;
    }
    let lo = mine.0.max(other.0);
    let hi = mine.1.min(other.1);
    ((hi - lo).max(0.0) / width).clamp(0.0, 1.0)
}

/// Linear power weight relative to −70 dBm (−60 → 10, −70 → 1, −80 → 0.1).
pub fn power_weight(rssi_dbm: f64) -> f64 {
    10f64.powf((rssi_dbm + 70.0) / 10.0)
}

/// DFS channels (5 GHz 52–144): the router must leave them when radar is detected.
pub fn is_dfs(band: Band, channel: u32) -> bool {
    band == Band::B5 && (52..=144).contains(&channel)
}

/// WEP, any TKIP, or no encryption.
pub fn is_weak_security(security: &str) -> bool {
    let s = security.to_ascii_lowercase();
    s.contains("wep") || s.contains("tkip") || s == "open" || s == "none" || s.is_empty()
}

/// Result of scoring one channel against the neighbour list.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Congestion {
    /// 0 (clear) .. 100 (very crowded).
    pub score: f64,
    /// Neighbours ≥ −85 dBm on the same primary channel.
    pub same_channel: u32,
    /// Neighbours ≥ −85 dBm that partly overlap but use another primary channel.
    pub overlapping: u32,
}

/// Score `channel`/`width` in `band` against `neighbors` (entries flagged `is_current`, or
/// with a BSSID equal to `exclude_bssid`, are skipped).
pub fn congestion_for(
    band: Band,
    channel: u32,
    width_mhz: u32,
    neighbors: &[WifiNeighbor],
    exclude_bssid: Option<&str>,
) -> Congestion {
    let Some(mine) = channel_range_mhz(band, channel, width_mhz) else {
        return Congestion { score: 0.0, same_channel: 0, overlapping: 0 };
    };
    let mut load = 0.0;
    let mut contenders = 0u32;
    let mut same = 0u32;
    let mut overlapping = 0u32;
    for n in neighbors {
        if n.is_current || n.band != band || n.rssi_dbm < IGNORE_BELOW_DBM {
            continue;
        }
        if let (Some(ex), Some(b)) = (exclude_bssid, n.bssid.as_deref()) {
            if ex.eq_ignore_ascii_case(b) {
                continue;
            }
        }
        let Some(theirs) = channel_range_mhz(n.band, n.channel, n.width_mhz) else { continue };
        let ov = overlap_fraction(mine, theirs);
        if ov <= 0.0 {
            continue;
        }
        if n.channel == channel {
            same += 1;
        } else {
            overlapping += 1;
        }
        load += ov * power_weight(n.rssi_dbm);
        if n.rssi_dbm >= CONTENDER_DBM && ov >= 0.5 {
            contenders += 1;
        }
    }
    let x = load / 5.0 + 0.1 * contenders as f64;
    let score = (100.0 * (1.0 - (-x).exp())).clamp(0.0, 100.0);
    Congestion { score: (score * 10.0).round() / 10.0, same_channel: same, overlapping }
}

/// Map a congestion score to a level (< 35 good, < 60 okay, else bad).
pub fn congestion_level(score: f64) -> Level {
    if score < 35.0 {
        Level::Good
    } else if score < 60.0 {
        Level::Okay
    } else {
        Level::Bad
    }
}

const PREFERRED_5: [u32; 9] = [36, 40, 44, 48, 149, 153, 157, 161, 165];
const DFS_5: [u32; 16] = [52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144];
const PSC_6: [u32; 15] = [5, 21, 37, 53, 69, 85, 101, 117, 133, 149, 165, 181, 197, 213, 229];
/// Penalty added to DFS candidates so they are only suggested when clearly better.
const DFS_PENALTY: f64 = 15.0;

/// Best channels for `band` at `width_mhz` (lower score = better), at most `limit` entries.
///
/// 2.4 GHz only considers 1/6/11 at 20 MHz. 5 GHz prefers 36–48 and 149–165; DFS channels
/// (52–144) are considered with a penalty. 6 GHz uses the preferred scanning channels.
pub fn best_channels(band: Band, width_mhz: u32, neighbors: &[WifiNeighbor], limit: usize) -> Vec<BestChannel> {
    let width = if band == Band::B2_4 { 20 } else { norm_width(width_mhz) };
    let candidates: Vec<(u32, f64)> = match band {
        Band::B2_4 => [1u32, 6, 11].iter().map(|&c| (c, 0.0)).collect(),
        Band::B5 => {
            let mut v: Vec<(u32, f64)> = PREFERRED_5
                .iter()
                .filter(|&&c| !(c == 165 && width > 20))
                .map(|&c| (c, 0.0))
                .collect();
            v.extend(DFS_5.iter().map(|&c| (c, DFS_PENALTY)));
            v
        }
        Band::B6 => PSC_6.iter().map(|&c| (c, 0.0)).collect(),
    };
    // keep one candidate per occupied block (e.g. 36/40/44/48 are one 80 MHz block)
    let mut blocks: Vec<(f64, f64)> = Vec::new();
    let mut out: Vec<BestChannel> = Vec::new();
    for (ch, penalty) in candidates {
        let Some(range) = channel_range_mhz(band, ch, width) else { continue };
        if blocks.iter().any(|b| (b.0 - range.0).abs() < 0.5 && (b.1 - range.1).abs() < 0.5) {
            continue;
        }
        blocks.push(range);
        let c = congestion_for(band, ch, width, neighbors, None);
        out.push(BestChannel { band, channel: ch, score: ((c.score + penalty).min(100.0) * 10.0).round() / 10.0 });
    }
    out.sort_by(|a, b| a.score.total_cmp(&b.score));
    out.truncate(limit);
    out
}

fn band_label(b: Band) -> &'static str {
    match b {
        Band::B2_4 => "2.4 GHz",
        Band::B5 => "5 GHz",
        Band::B6 => "6 GHz",
    }
}

/// Build the channel report for the current connection. Returns `None` when the PC is not
/// connected (no channel known).
pub fn analyze_channels(info: Option<&WifiInfo>, neighbors: &[WifiNeighbor]) -> Option<ChannelReport> {
    let info = info?;
    let channel = info.channel?;
    let band = info.band.or(match channel {
        1..=14 => Some(Band::B2_4),
        32..=177 => Some(Band::B5),
        _ => None,
    })?;
    let width = info.width_mhz.unwrap_or(20);
    let cong = congestion_for(band, channel, width, neighbors, info.bssid.as_deref());
    let level = congestion_level(cong.score);
    let dfs = is_dfs(band, channel);
    let weak_security = info.security.as_deref().map(is_weak_security).unwrap_or(false);

    let mut best = best_channels(band, width, neighbors, 3);
    if band == Band::B2_4 {
        let five_seen = neighbors.iter().any(|n| n.band == Band::B5);
        if five_seen {
            best.extend(best_channels(Band::B5, 80, neighbors, 2));
        }
    }

    let mut parts: Vec<String> = Vec::new();
    let crowd = match level {
        Level::Good => "looks clear",
        Level::Okay => "is a bit busy",
        _ => "is crowded",
    };
    let counts = match (cong.same_channel, cong.overlapping) {
        (0, 0) => String::new(),
        (s, 0) => format!(" ({s} other network{} on the same channel)", if s == 1 { "" } else { "s" }),
        (0, o) => format!(" ({o} overlapping network{})", if o == 1 { "" } else { "s" }),
        (s, o) => format!(" ({s} on the same channel, {o} overlapping)"),
    };
    parts.push(format!("Your Wi-Fi is on {} channel {channel}, which {crowd}{counts}.", band_label(band)));
    if let Some(top) = best.iter().find(|b| b.band == band) {
        if top.channel != channel && top.score + 15.0 <= cong.score {
            parts.push(format!("Channel {} looks clearer.", top.channel));
        }
    }
    if band == Band::B2_4 && ![1, 6, 11].contains(&channel) {
        parts.push("On 2.4 GHz only use channel 1, 6 or 11 so you do not overlap neighbours.".into());
    }
    if dfs {
        parts.push("This is a DFS channel: the router must switch away if it detects radar, which drops Wi-Fi for up to a minute.".into());
    }
    if weak_security {
        parts.push("Weak security (WEP, TKIP or open) limits speed to about 54 Mbps; switch the router to WPA2-AES or WPA3.".into());
    }

    Some(ChannelReport {
        band: Some(band),
        channel: Some(channel),
        same_channel: cong.same_channel,
        overlapping: cong.overlapping,
        congestion_score: cong.score,
        level,
        best_channels: best,
        dfs,
        weak_security,
        note: parts.join(" "),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn n(band: Band, ch: u32, w: u32, rssi: f64) -> WifiNeighbor {
        WifiNeighbor { ssid: None, bssid: None, rssi_dbm: rssi, channel: ch, band, width_mhz: w, security: None, is_current: false }
    }

    fn info(band: Band, ch: u32, w: u32) -> WifiInfo {
        WifiInfo {
            location_allowed: false, ssid: None, bssid: None, rssi_dbm: Some(-55.0), noise_dbm: Some(-92.0), snr_db: Some(37.0),
            channel: Some(ch), band: Some(band), width_mhz: Some(w), tx_rate_mbps: Some(400.0), security: Some("WPA2-AES".into()), phy_mode: None,
        }
    }

    #[test]
    fn frequencies_round_trip() {
        assert_eq!(channel_frequency_mhz(Band::B2_4, 1), Some(2412.0));
        assert_eq!(channel_frequency_mhz(Band::B2_4, 14), Some(2484.0));
        assert_eq!(channel_frequency_mhz(Band::B5, 36), Some(5180.0));
        assert_eq!(channel_frequency_mhz(Band::B6, 1), Some(5955.0));
        assert_eq!(channel_frequency_mhz(Band::B2_4, 15), None);
        for (b, c) in [(Band::B2_4, 1), (Band::B2_4, 11), (Band::B2_4, 14), (Band::B5, 36), (Band::B5, 165), (Band::B6, 37)] {
            let f = channel_frequency_mhz(b, c).unwrap();
            assert_eq!(channel_from_frequency_mhz(f), Some((b, c)));
        }
        assert_eq!(channel_from_frequency_mhz(2000.0), None);
    }

    #[test]
    fn ranges_for_widths() {
        assert_eq!(channel_range_mhz(Band::B2_4, 6, 20), Some((2426.0, 2448.0)));
        assert_eq!(channel_range_mhz(Band::B2_4, 1, 40), Some((2401.0, 2443.0)));
        assert_eq!(channel_range_mhz(Band::B2_4, 11, 40), Some((2431.0, 2473.0)));
        // 5 GHz 80 MHz blocks: 36-48 and 149-161
        assert_eq!(channel_range_mhz(Band::B5, 44, 80), Some((5170.0, 5250.0)));
        assert_eq!(channel_range_mhz(Band::B5, 36, 80), Some((5170.0, 5250.0)));
        assert_eq!(channel_range_mhz(Band::B5, 157, 80), Some((5735.0, 5815.0)));
        assert_eq!(channel_range_mhz(Band::B5, 40, 40), Some((5170.0, 5210.0)));
        assert_eq!(channel_range_mhz(Band::B5, 100, 160), Some((5490.0, 5650.0)));
        assert_eq!(channel_range_mhz(Band::B5, 165, 20), Some((5815.0, 5835.0)));
        assert_eq!(channel_range_mhz(Band::B6, 37, 80), Some((6105.0, 6185.0)));
    }

    #[test]
    fn non_overlapping_24_channels() {
        let a = channel_range_mhz(Band::B2_4, 1, 20).unwrap();
        let b = channel_range_mhz(Band::B2_4, 6, 20).unwrap();
        let c = channel_range_mhz(Band::B2_4, 3, 20).unwrap();
        assert_eq!(overlap_fraction(a, b), 0.0);
        let f = overlap_fraction(a, c);
        assert!(f > 0.5 && f < 0.6, "{f}");
        assert_eq!(overlap_fraction(a, a), 1.0);
    }

    #[test]
    fn empty_is_clear() {
        let c = congestion_for(Band::B2_4, 6, 20, &[], None);
        assert_eq!(c.score, 0.0);
        assert_eq!(c.same_channel, 0);
        assert_eq!(congestion_level(c.score), Level::Good);
    }

    #[test]
    fn weak_neighbours_ignored() {
        let c = congestion_for(Band::B2_4, 6, 20, &[n(Band::B2_4, 6, 20, -88.0), n(Band::B2_4, 6, 20, -90.0)], None);
        assert_eq!(c.score, 0.0);
        assert_eq!(c.same_channel, 0);
    }

    #[test]
    fn stronger_and_more_is_worse() {
        let one_weak = congestion_for(Band::B2_4, 6, 20, &[n(Band::B2_4, 6, 20, -80.0)], None).score;
        let one_mid = congestion_for(Band::B2_4, 6, 20, &[n(Band::B2_4, 6, 20, -70.0)], None).score;
        let one_strong = congestion_for(Band::B2_4, 6, 20, &[n(Band::B2_4, 6, 20, -55.0)], None).score;
        assert!(one_weak < one_mid && one_mid < one_strong, "{one_weak} {one_mid} {one_strong}");
        assert!(one_strong > 90.0);
        let many: Vec<_> = (0..8).map(|_| n(Band::B2_4, 6, 20, -75.0)).collect();
        let many_score = congestion_for(Band::B2_4, 6, 20, &many, None).score;
        assert!(many_score > one_mid);
        assert!(congestion_level(many_score) != Level::Good);
    }

    #[test]
    fn partial_overlap_counts_less() {
        let same = congestion_for(Band::B2_4, 6, 20, &[n(Band::B2_4, 6, 20, -65.0)], None);
        let partial = congestion_for(Band::B2_4, 6, 20, &[n(Band::B2_4, 4, 20, -65.0)], None);
        let none = congestion_for(Band::B2_4, 6, 20, &[n(Band::B2_4, 11, 20, -65.0)], None);
        assert!(partial.score < same.score && partial.score > 0.0);
        assert_eq!(none.score, 0.0);
        assert_eq!((same.same_channel, same.overlapping), (1, 0));
        assert_eq!((partial.same_channel, partial.overlapping), (0, 1));
    }

    #[test]
    fn other_band_and_current_ignored() {
        let mut cur = n(Band::B2_4, 6, 20, -40.0);
        cur.is_current = true;
        let c = congestion_for(Band::B2_4, 6, 20, &[cur, n(Band::B5, 36, 80, -40.0)], None);
        assert_eq!(c.score, 0.0);
        let mut mine = n(Band::B2_4, 6, 20, -40.0);
        mine.bssid = Some("AA:BB:CC:DD:EE:FF".into());
        let c = congestion_for(Band::B2_4, 6, 20, &[mine], Some("aa:bb:cc:dd:ee:ff"));
        assert_eq!(c.score, 0.0);
    }

    #[test]
    fn wide_5ghz_neighbour_hits_whole_block() {
        // neighbour on 36 with 80 MHz covers our 44/20 entirely
        let c = congestion_for(Band::B5, 44, 20, &[n(Band::B5, 36, 80, -60.0)], None);
        assert_eq!(c.overlapping, 1);
        assert!(c.score > 50.0);
        let far = congestion_for(Band::B5, 149, 80, &[n(Band::B5, 36, 80, -60.0)], None);
        assert_eq!(far.score, 0.0);
    }

    #[test]
    fn best_24_only_1_6_11() {
        let neigh = vec![n(Band::B2_4, 1, 20, -55.0), n(Band::B2_4, 6, 20, -60.0), n(Band::B2_4, 6, 20, -70.0)];
        let best = best_channels(Band::B2_4, 40, &neigh, 3);
        assert_eq!(best.len(), 3);
        assert!(best.iter().all(|b| [1, 6, 11].contains(&b.channel)));
        assert_eq!(best[0].channel, 11);
        assert!(best[0].score < best[1].score);
    }

    #[test]
    fn best_5_prefers_non_dfs_and_dedupes_blocks() {
        let best = best_channels(Band::B5, 80, &[], 10);
        // blocks at 80 MHz: 36, 149 (score 0) then DFS 52, 100, 116, 132 (penalised)
        assert_eq!(best[0].score, 0.0);
        assert!([36, 149].contains(&best[0].channel));
        assert!([36, 149].contains(&best[1].channel));
        assert!(best.iter().skip(2).all(|b| is_dfs(Band::B5, b.channel)));
        assert_eq!(best.len(), 6);
        // crowd 36-48 -> 149 wins
        let best = best_channels(Band::B5, 80, &[n(Band::B5, 36, 80, -55.0)], 3);
        assert_eq!(best[0].channel, 149);
        // 165 only at 20 MHz
        assert!(best_channels(Band::B5, 20, &[], 20).iter().any(|b| b.channel == 165));
        assert!(!best_channels(Band::B5, 40, &[], 20).iter().any(|b| b.channel == 165));
    }

    #[test]
    fn dfs_and_security_flags() {
        assert!(is_dfs(Band::B5, 52) && is_dfs(Band::B5, 144) && !is_dfs(Band::B5, 48) && !is_dfs(Band::B5, 149));
        assert!(!is_dfs(Band::B6, 53));
        for s in ["WEP", "WPA-TKIP", "WPA2-TKIP", "Open", "none"] {
            assert!(is_weak_security(s), "{s}");
        }
        for s in ["WPA2-AES", "WPA3", "WPA2/WPA3", "WPA2-Enterprise", "OWE"] {
            assert!(!is_weak_security(s), "{s}");
        }
    }

    #[test]
    fn report_crowded_24_suggests_better_channel() {
        let neigh: Vec<_> = (0..5).map(|_| n(Band::B2_4, 6, 20, -62.0)).chain([n(Band::B2_4, 5, 20, -70.0), n(Band::B5, 36, 80, -70.0)]).collect();
        let r = analyze_channels(Some(&info(Band::B2_4, 6, 20)), &neigh).unwrap();
        assert_eq!(r.same_channel, 5);
        assert_eq!(r.overlapping, 1);
        assert_eq!(r.level, Level::Bad);
        assert!(r.congestion_score >= 60.0);
        assert!(!r.dfs && !r.weak_security);
        assert!(r.note.contains("crowded"), "{}", r.note);
        assert!(r.note.contains("Channel 1 looks clearer") || r.note.contains("Channel 11 looks clearer"), "{}", r.note);
        // 5 GHz suggestions added because 5 GHz networks are visible
        assert!(r.best_channels.iter().any(|b| b.band == Band::B5));
    }

    #[test]
    fn report_dfs_and_weak_security() {
        let mut i = info(Band::B5, 100, 80);
        i.security = Some("WPA-TKIP".into());
        let r = analyze_channels(Some(&i), &[]).unwrap();
        assert!(r.dfs);
        assert!(r.weak_security);
        assert_eq!(r.level, Level::Good);
        assert!(r.note.contains("DFS"));
        assert!(r.note.contains("54 Mbps"));
    }

    #[test]
    fn report_none_without_channel() {
        assert!(analyze_channels(None, &[]).is_none());
        let mut i = info(Band::B5, 36, 80);
        i.channel = None;
        assert!(analyze_channels(Some(&i), &[]).is_none());
    }

    #[test]
    fn odd_24_channel_note() {
        let r = analyze_channels(Some(&info(Band::B2_4, 3, 20)), &[]).unwrap();
        assert!(r.note.contains("1, 6 or 11"));
    }
}
