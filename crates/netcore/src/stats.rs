//! Latency statistics: loss, percentiles, jitter (two flavours), loss bursts, spikes,
//! periodic-spike detection and down-sampling. Pure functions only.

use crate::util::{median, percentile_sorted, round2};
use mrtypes::{LatencyStats, PeriodicSpike, ProbeMethod};

/// Maximum number of samples kept in `LatencyStats.samples`.
pub const MAX_SAMPLES: usize = 600;
/// Spikes closer together than this are one spike event (one Wi-Fi scan can hit several probes).
const SPIKE_MERGE_MS: f64 = 1000.0;
/// Shortest repeat period we report.
const MIN_PERIOD_MS: f64 = 2000.0;
/// Tolerance for "same interval".
const PERIOD_TOLERANCE: f64 = 0.15;
/// Repeats needed before a period is reported.
const MIN_REPEATS: usize = 3;

/// Metadata attached to a sample series.
#[derive(Debug, Clone)]
pub struct StatsMeta {
    pub target: String,
    pub label: String,
    pub method: ProbeMethod,
    pub started_at: String,
    pub duration_ms: u64,
    /// Nominal spacing between probes; used for spike timing when no send times are given.
    pub interval_ms: f64,
}

impl StatsMeta {
    pub fn new(target: &str, label: &str, method: ProbeMethod, interval_ms: f64) -> Self {
        Self {
            target: target.to_string(),
            label: label.to_string(),
            method,
            started_at: crate::util::now_iso(),
            duration_ms: 0,
            interval_ms,
        }
    }
}

/// Build `LatencyStats` from per-probe RTTs (None = lost), using `index * interval_ms` as send times.
pub fn compute(samples: &[Option<f64>], meta: &StatsMeta) -> LatencyStats {
    compute_with_times(samples, None, meta)
}

/// Build `LatencyStats` from per-probe RTTs with optional per-probe send offsets (ms since start).
pub fn compute_with_times(samples: &[Option<f64>], send_times_ms: Option<&[f64]>, meta: &StatsMeta) -> LatencyStats {
    let sent = samples.len() as u32;
    let received_vals: Vec<f64> = samples.iter().filter_map(|s| *s).filter(|v| v.is_finite() && *v >= 0.0).collect();
    let received = received_vals.len() as u32;
    let loss_pct = if sent == 0 { 0.0 } else { round2((sent - received) as f64 * 100.0 / sent as f64) };

    let mut sorted = received_vals.clone();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let min_ms = sorted.first().copied();
    let max_ms = sorted.last().copied();
    let median_ms = median(&sorted);
    let mean_ms = if sorted.is_empty() { None } else { Some(sorted.iter().sum::<f64>() / sorted.len() as f64) };
    let p95_ms = percentile_sorted(&sorted, 95.0);
    let jitter_ms = mean_abs_consecutive_diff(&received_vals);
    let jitter_rfc3550_ms = rfc3550_jitter(&received_vals);
    let longest_loss_burst = longest_loss_burst(samples);

    let spike_idx = spike_indices(samples, median_ms, jitter_ms);
    let spike_count = spike_idx.len() as u32;
    let times: Vec<f64> = match send_times_ms {
        Some(t) if t.len() == samples.len() => t.to_vec(),
        _ => (0..samples.len()).map(|i| i as f64 * meta.interval_ms.max(0.0)).collect(),
    };
    let spike_times: Vec<f64> = spike_idx.iter().map(|&i| times[i]).collect();
    let periodic_spike = detect_periodic(&spike_times);

    LatencyStats {
        target: meta.target.clone(),
        label: meta.label.clone(),
        method: meta.method,
        sent,
        received,
        loss_pct,
        min_ms: min_ms.map(round2),
        median_ms: median_ms.map(round2),
        mean_ms: mean_ms.map(round2),
        p95_ms: p95_ms.map(round2),
        max_ms: max_ms.map(round2),
        jitter_ms: jitter_ms.map(round2),
        jitter_rfc3550_ms: jitter_rfc3550_ms.map(round2),
        longest_loss_burst,
        spike_count,
        periodic_spike,
        samples: downsample(samples, MAX_SAMPLES).into_iter().map(|s| s.map(round2)).collect(),
        started_at: meta.started_at.clone(),
        duration_ms: meta.duration_ms,
    }
}

/// Mean absolute difference of consecutive received RTTs (lost probes are skipped).
pub fn mean_abs_consecutive_diff(received: &[f64]) -> Option<f64> {
    if received.len() < 2 {
        return None;
    }
    let sum: f64 = received.windows(2).map(|w| (w[1] - w[0]).abs()).sum();
    Some(sum / (received.len() - 1) as f64)
}

/// RFC 3550 interarrival jitter estimator: J += (|D| - J) / 16, where D is the change in transit
/// time between consecutive received packets (for RTT probes: the change in RTT).
pub fn rfc3550_jitter(received: &[f64]) -> Option<f64> {
    if received.len() < 2 {
        return None;
    }
    let mut j = 0.0;
    for w in received.windows(2) {
        let d = (w[1] - w[0]).abs();
        j += (d - j) / 16.0;
    }
    Some(j)
}

/// Longest run of consecutive lost probes.
pub fn longest_loss_burst(samples: &[Option<f64>]) -> u32 {
    let mut best = 0u32;
    let mut cur = 0u32;
    for s in samples {
        if s.is_none() {
            cur += 1;
            best = best.max(cur);
        } else {
            cur = 0;
        }
    }
    best
}

/// Spike threshold: median + max(30 ms, 3 × jitter).
pub fn spike_threshold(median_ms: Option<f64>, jitter_ms: Option<f64>) -> Option<f64> {
    median_ms.map(|m| m + f64::max(30.0, 3.0 * jitter_ms.unwrap_or(0.0)))
}

/// Indices of received samples above the spike threshold.
pub fn spike_indices(samples: &[Option<f64>], median_ms: Option<f64>, jitter_ms: Option<f64>) -> Vec<usize> {
    let Some(th) = spike_threshold(median_ms, jitter_ms) else { return vec![] };
    samples
        .iter()
        .enumerate()
        .filter_map(|(i, s)| match s {
            Some(v) if *v > th => Some(i),
            _ => None,
        })
        .collect()
}

/// Merge spike timestamps closer than `SPIKE_MERGE_MS` into single events (first timestamp kept).
pub fn merge_spike_events(times_ms: &[f64]) -> Vec<f64> {
    let mut t: Vec<f64> = times_ms.iter().copied().filter(|x| x.is_finite()).collect();
    t.sort_by(|a, b| a.total_cmp(b));
    let mut events: Vec<f64> = Vec::new();
    let mut last: Option<f64> = None;
    for x in t {
        match last {
            Some(l) if x - l < SPIKE_MERGE_MS => {}
            _ => events.push(x),
        }
        last = Some(x);
    }
    events
}

/// Find a dominant repeating interval among spike events. For each candidate period T (every gap
/// between consecutive events) events are chained: an event extends a chain when it arrives
/// T ± 15 % (or 2T ± 15 % of T, one missed spike) after the chain's last event. Each event joins at
/// most one chain, so unrelated spikes in between neither break nor fake a pattern. The longest
/// chain must contain ≥ 3 repeats (≥ 4 spike events).
pub fn detect_periodic(spike_times_ms: &[f64]) -> Option<PeriodicSpike> {
    let events = merge_spike_events(spike_times_ms);
    if events.len() < MIN_REPEATS + 1 {
        return None;
    }
    let candidates: Vec<f64> = events.windows(2).map(|w| w[1] - w[0]).filter(|g| *g >= MIN_PERIOD_MS).collect();
    let mut best: Option<(usize, f64, f64)> = None; // (repeats, period, spread)
    for &cand in &candidates {
        let links = longest_chain(&events, cand);
        if links.len() < MIN_REPEATS {
            continue;
        }
        // Refine the period with the chain's own mean interval and re-chain once.
        let refined = links.iter().sum::<f64>() / links.len() as f64;
        let links2 = longest_chain(&events, refined);
        let links = if links2.len() >= links.len() { links2 } else { links };
        let period = links.iter().sum::<f64>() / links.len() as f64;
        let spread = (links.iter().map(|d| (d - period).powi(2)).sum::<f64>() / links.len() as f64).sqrt();
        let repeats = links.len();
        let better = match best {
            None => true,
            Some((r, p, s)) => repeats > r || (repeats == r && (spread / period) < (s / p)),
        };
        if better {
            best = Some((repeats, period, spread));
        }
    }
    let (repeats, period, spread) = best?;
    let agreement = (repeats as f64 / (events.len() - 1) as f64).min(1.0);
    let evidence = 1.0 - (-(repeats as f64) / 3.0).exp();
    let regularity = (1.0 - (spread / period) / PERIOD_TOLERANCE * 0.5).clamp(0.5, 1.0);
    let confidence = (agreement * evidence * regularity).clamp(0.0, 1.0);
    Some(PeriodicSpike { period_sec: round2(period / 1000.0), confidence: round2(confidence), count: (repeats + 1) as u32 })
}

/// Greedy chaining for one candidate period. Returns the per-link intervals (normalised to one
/// period when a link skipped a missed spike) of the longest chain.
fn longest_chain(events: &[f64], period: f64) -> Vec<f64> {
    let tol = period * PERIOD_TOLERANCE;
    // each chain: (last event time, normalised link intervals)
    let mut chains: Vec<(f64, Vec<f64>)> = Vec::new();
    for &e in events {
        let mut pick: Option<(usize, f64, f64)> = None; // (chain idx, distance, normalised interval)
        for (ci, (last, _)) in chains.iter().enumerate() {
            for k in 1..=2u32 {
                let expected = last + period * k as f64;
                let d = (e - expected).abs();
                if d <= tol && pick.map(|(_, bd, _)| d < bd).unwrap_or(true) {
                    pick = Some((ci, d, (e - last) / k as f64));
                }
            }
        }
        match pick {
            Some((ci, _, interval)) => {
                chains[ci].0 = e;
                chains[ci].1.push(interval);
            }
            None => chains.push((e, Vec::new())),
        }
    }
    chains.into_iter().map(|(_, links)| links).max_by_key(|l| l.len()).unwrap_or_default()
}

/// Reduce a sample series to at most `max_points` by bucketing. Each bucket keeps its highest
/// RTT (so spikes stay visible); a bucket where every probe was lost becomes `None`.
pub fn downsample(samples: &[Option<f64>], max_points: usize) -> Vec<Option<f64>> {
    if max_points == 0 {
        return vec![];
    }
    if samples.len() <= max_points {
        return samples.to_vec();
    }
    let n = samples.len();
    (0..max_points)
        .map(|b| {
            let start = b * n / max_points;
            let end = ((b + 1) * n / max_points).max(start + 1).min(n);
            samples[start..end].iter().filter_map(|s| *s).fold(None, |acc: Option<f64>, v| Some(acc.map_or(v, |a| a.max(v))))
        })
        .collect()
}

/// Merge several stats of the same target (e.g. TTL rounds) by concatenating samples.
pub fn merge_samples(parts: &[Vec<Option<f64>>]) -> Vec<Option<f64>> {
    parts.iter().flat_map(|p| p.iter().copied()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta() -> StatsMeta {
        StatsMeta {
            target: "1.1.1.1".into(),
            label: "Cloudflare".into(),
            method: ProbeMethod::Icmp,
            started_at: "2026-12-21T00:00:00.000Z".into(),
            duration_ms: 1000,
            interval_ms: 30.0,
        }
    }

    #[test]
    fn empty_series() {
        let s = compute(&[], &meta());
        assert_eq!(s.sent, 0);
        assert_eq!(s.received, 0);
        assert_eq!(s.loss_pct, 0.0);
        assert!(s.median_ms.is_none() && s.jitter_ms.is_none() && s.periodic_spike.is_none());
        assert!(s.samples.is_empty());
    }

    #[test]
    fn all_lost() {
        let s = compute(&[None, None, None, None], &meta());
        assert_eq!(s.sent, 4);
        assert_eq!(s.received, 0);
        assert_eq!(s.loss_pct, 100.0);
        assert_eq!(s.longest_loss_burst, 4);
        assert!(s.min_ms.is_none());
        assert_eq!(s.spike_count, 0);
    }

    #[test]
    fn basic_numbers() {
        let samples = vec![Some(10.0), Some(12.0), None, Some(11.0), Some(13.0), None, None, Some(10.0)];
        let s = compute(&samples, &meta());
        assert_eq!(s.sent, 8);
        assert_eq!(s.received, 5);
        assert_eq!(s.loss_pct, 37.5);
        assert_eq!(s.min_ms, Some(10.0));
        assert_eq!(s.max_ms, Some(13.0));
        assert_eq!(s.median_ms, Some(11.0));
        assert_eq!(s.mean_ms, Some(11.2));
        assert_eq!(s.p95_ms, Some(13.0));
        // diffs over received: |12-10|,|11-12|,|13-11|,|10-13| = 2,1,2,3 -> 2.0
        assert_eq!(s.jitter_ms, Some(2.0));
        assert_eq!(s.longest_loss_burst, 2);
        assert_eq!(s.samples.len(), 8);
    }

    #[test]
    fn rfc3550_matches_hand_computation() {
        let r = [10.0, 14.0, 10.0];
        // J1 = 0 + (4-0)/16 = 0.25 ; J2 = 0.25 + (4-0.25)/16 = 0.484375
        let j = rfc3550_jitter(&r).unwrap();
        assert!((j - 0.484375).abs() < 1e-9);
        assert!(rfc3550_jitter(&[5.0]).is_none());
    }

    #[test]
    fn spikes_use_max_of_30_and_3x_jitter() {
        // median 20, jitter small -> threshold 50
        let mut samples: Vec<Option<f64>> = vec![Some(20.0); 50];
        samples[10] = Some(49.0);
        samples[20] = Some(55.0);
        samples[30] = Some(90.0);
        let s = compute(&samples, &meta());
        assert_eq!(s.spike_count, 2);
        // with large jitter the threshold grows: alternate 10/40 -> jitter 30 -> threshold 25+90
        let alt: Vec<Option<f64>> = (0..40).map(|i| Some(if i % 2 == 0 { 10.0 } else { 40.0 })).collect();
        let s2 = compute(&alt, &meta());
        assert_eq!(s2.spike_count, 0);
        assert_eq!(spike_threshold(Some(25.0), Some(30.0)), Some(115.0));
        assert_eq!(spike_threshold(None, Some(3.0)), None);
    }

    #[test]
    fn p95_nearest_rank() {
        let samples: Vec<Option<f64>> = (1..=100).map(|v| Some(v as f64)).collect();
        let s = compute(&samples, &meta());
        assert_eq!(s.p95_ms, Some(95.0));
        assert_eq!(s.median_ms, Some(50.5));
    }

    #[test]
    fn periodic_spikes_every_10s() {
        // 30 ms probes for 60 s with a 3-probe spike every 10 s (Wi-Fi scan signature).
        let n = 2000;
        let mut samples: Vec<Option<f64>> = (0..n).map(|i| Some(20.0 + (i % 3) as f64 * 0.5)).collect();
        for k in 0..6 {
            let start = (k as f64 * 10_000.0 / 30.0) as usize + 50;
            for j in 0..3 {
                samples[start + j] = Some(150.0);
            }
        }
        let s = compute(&samples, &meta());
        let p = s.periodic_spike.expect("period found");
        assert!((p.period_sec - 10.0).abs() < 0.2, "{p:?}");
        assert!(p.count >= 4);
        assert!(p.confidence > 0.5, "{p:?}");
        assert_eq!(s.samples.len(), MAX_SAMPLES);
    }

    #[test]
    fn periodic_tolerates_noise_spikes() {
        // events every 60 s with one random spike in between
        let times = vec![0.0, 60_000.0, 75_000.0, 120_500.0, 180_000.0, 240_200.0];
        let p = detect_periodic(&times).expect("period");
        assert!((p.period_sec - 60.0).abs() < 1.0, "{p:?}");
        assert!(p.count >= 4);
        assert!(p.confidence > 0.3 && p.confidence <= 1.0);
    }

    #[test]
    fn random_spikes_are_not_periodic() {
        let times = vec![1_000.0, 4_700.0, 13_100.0, 14_500.0, 29_000.0, 31_000.0, 52_000.0];
        assert!(detect_periodic(&times).is_none());
        assert!(detect_periodic(&[0.0, 10_000.0, 20_000.0]).is_none(), "only 2 repeats");
    }

    #[test]
    fn period_requires_three_repeats_within_tolerance() {
        // 10 s, 10.5 s, 9.6 s -> all within 15 % of 10 s
        let p = detect_periodic(&[0.0, 10_000.0, 20_500.0, 30_100.0]).expect("period");
        assert!((p.period_sec - 10.03).abs() < 0.2, "{p:?}");
        assert_eq!(p.count, 4);
        // 10 s, 13 s, 10 s -> only two agree
        assert!(detect_periodic(&[0.0, 10_000.0, 23_000.0, 33_000.0]).is_none());
        // a missed spike (gap of 2T) does not break the chain
        let p = detect_periodic(&[0.0, 10_000.0, 30_000.0, 40_000.0, 50_000.0]).expect("period");
        assert!((p.period_sec - 10.0).abs() < 0.1, "{p:?}");
    }

    #[test]
    fn merged_spike_events() {
        let ev = merge_spike_events(&[0.0, 30.0, 60.0, 5000.0, 5030.0, 9000.0]);
        assert_eq!(ev, vec![0.0, 5000.0, 9000.0]);
    }

    #[test]
    fn downsample_keeps_spikes_and_losses() {
        let mut s: Vec<Option<f64>> = vec![Some(10.0); 1200];
        s[401] = Some(300.0);
        s[800] = None;
        s[801] = None;
        let d = downsample(&s, 600);
        assert_eq!(d.len(), 600);
        assert_eq!(d[200], Some(300.0));
        assert_eq!(d[400], None);
        assert_eq!(downsample(&s[..10], 600).len(), 10);
        assert!(downsample(&s, 0).is_empty());
        // odd sizes never produce empty buckets
        let d2 = downsample(&vec![Some(1.0); 601], 600);
        assert_eq!(d2.len(), 600);
        assert!(d2.iter().all(|x| x.is_some()));
    }

    #[test]
    fn uses_send_times_when_given() {
        // 200 probes, one every 500 ms, spike every 10 s (every 20th probe).
        let samples: Vec<Option<f64>> = (0..200).map(|i| Some(if i % 20 == 5 { 200.0 } else { 10.0 })).collect();
        let times: Vec<f64> = (0..samples.len()).map(|i| i as f64 * 500.0).collect();
        let s = compute_with_times(&samples, Some(&times), &meta());
        let p = s.periodic_spike.expect("10 s period");
        assert!((p.period_sec - 10.0).abs() < 0.01);
        // with the nominal 30 ms interval the same spikes are 0.6 s apart -> too fast to report
        assert!(compute(&samples, &meta()).periodic_spike.is_none());
    }

    #[test]
    fn merge_parts() {
        let m = merge_samples(&[vec![Some(1.0)], vec![None, Some(2.0)]]);
        assert_eq!(m, vec![Some(1.0), None, Some(2.0)]);
    }
}
