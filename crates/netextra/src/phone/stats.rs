//! Minimal, self-contained latency statistics used by the phone server when the caller does
//! not inject its own builder (the app normally passes netcore's builder). Also used in tests.

use mrtypes::{Level, LatencyStats, PeriodicSpike, ProbeMethod};

/// Statistics over RTT samples (`None` = lost), taken every `interval_ms`.
pub fn basic_stats(samples: &[Option<f64>], target: &str, label: &str, interval_ms: u64) -> LatencyStats {
    let mut s = LatencyStats::empty(target, label, ProbeMethod::Ws);
    s.samples = samples.to_vec();
    s.sent = samples.len() as u32;
    let vals: Vec<f64> = samples.iter().flatten().copied().filter(|v| v.is_finite()).collect();
    s.received = vals.len() as u32;
    if s.sent > 0 {
        s.loss_pct = round2(100.0 * (s.sent - s.received) as f64 / s.sent as f64);
    }
    // longest run of losses
    let mut run = 0u32;
    for x in samples {
        if x.is_none() {
            run += 1;
            s.longest_loss_burst = s.longest_loss_burst.max(run);
        } else {
            run = 0;
        }
    }
    if vals.is_empty() {
        return s;
    }
    let mut sorted = vals.clone();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let n = sorted.len();
    let median = if n % 2 == 1 { sorted[n / 2] } else { (sorted[n / 2 - 1] + sorted[n / 2]) / 2.0 };
    let p95 = sorted[((0.95 * n as f64).ceil() as usize).clamp(1, n) - 1];
    s.min_ms = Some(round2(sorted[0]));
    s.max_ms = Some(round2(sorted[n - 1]));
    s.median_ms = Some(round2(median));
    s.mean_ms = Some(round2(vals.iter().sum::<f64>() / n as f64));
    s.p95_ms = Some(round2(p95));
    if vals.len() >= 2 {
        let diffs: Vec<f64> = vals.windows(2).map(|w| (w[1] - w[0]).abs()).collect();
        s.jitter_ms = Some(round2(diffs.iter().sum::<f64>() / diffs.len() as f64));
        let mut j = 0.0;
        for d in &diffs {
            j += (d - j) / 16.0;
        }
        s.jitter_rfc3550_ms = Some(round2(j));
    }
    let threshold = (median * 3.0).max(median + 20.0);
    let spike_idx: Vec<usize> = samples
        .iter()
        .enumerate()
        .filter_map(|(i, x)| x.filter(|v| *v > threshold).map(|_| i))
        .collect();
    // merge consecutive spike samples into events
    let mut events: Vec<usize> = Vec::new();
    for &i in &spike_idx {
        if events.last().is_none_or(|&last| i > last + 2) {
            events.push(i);
        }
    }
    s.spike_count = events.len() as u32;
    s.periodic_spike = periodic(&events, interval_ms);
    s
}

/// Detect evenly spaced spike events (e.g. a phone scanning for Wi-Fi every few seconds).
fn periodic(events: &[usize], interval_ms: u64) -> Option<PeriodicSpike> {
    if events.len() < 3 || interval_ms == 0 {
        return None;
    }
    let gaps: Vec<f64> = events.windows(2).map(|w| (w[1] - w[0]) as f64).collect();
    let mut sorted = gaps.clone();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let m = sorted[sorted.len() / 2];
    if m < 3.0 {
        return None;
    }
    let close = gaps.iter().filter(|g| (*g - m).abs() <= (m * 0.15).max(1.0)).count();
    let confidence = close as f64 / gaps.len() as f64;
    if confidence < 0.7 {
        return None;
    }
    Some(PeriodicSpike {
        period_sec: round2(m * interval_ms as f64 / 1000.0),
        confidence: round2(confidence),
        count: events.len() as u32,
    })
}

fn round2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

/// Default wired-LAN baseline (phone → PC over a cable, including browser overhead), used for
/// "added by Wi-Fi" when the caller does not pass a measured one.
pub const DEFAULT_WIRED_BASELINE_MS: f64 = 2.0;

/// Phone verdict, aligned with the issue table (`phone-wifi-slow` > 10 ms added / > 30 ms p95,
/// `phone-periodic-spikes` critical, loss ≥ 1 % bad).
pub fn phone_verdict(s: &LatencyStats, added_ms: Option<f64>) -> Level {
    if s.received == 0 {
        return Level::Bad;
    }
    let added = added_ms.unwrap_or(0.0);
    let p95 = s.p95_ms.unwrap_or(0.0);
    if s.periodic_spike.is_some() || s.loss_pct >= 1.0 || added > 30.0 || p95 > 100.0 {
        Level::Bad
    } else if added > 10.0 || p95 > 30.0 || s.spike_count >= 3 {
        Level::Okay
    } else {
        Level::Good
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_and_all_lost() {
        let s = basic_stats(&[], "phone", "x", 200);
        assert_eq!(s.sent, 0);
        assert_eq!(s.median_ms, None);
        let s = basic_stats(&[None, None, None], "phone", "x", 200);
        assert_eq!(s.loss_pct, 100.0);
        assert_eq!(s.longest_loss_burst, 3);
        assert_eq!(phone_verdict(&s, None), Level::Bad);
    }

    #[test]
    fn simple_numbers() {
        let s = basic_stats(&[Some(2.0), Some(4.0), None, Some(3.0), Some(5.0)], "phone", "x", 200);
        assert_eq!(s.sent, 5);
        assert_eq!(s.received, 4);
        assert_eq!(s.loss_pct, 20.0);
        assert_eq!(s.min_ms, Some(2.0));
        assert_eq!(s.max_ms, Some(5.0));
        assert_eq!(s.median_ms, Some(3.5));
        assert_eq!(s.mean_ms, Some(3.5));
        assert_eq!(s.p95_ms, Some(5.0));
        assert_eq!(s.jitter_ms, Some(round2((2.0 + 1.0 + 2.0) / 3.0)));
        assert_eq!(s.longest_loss_burst, 1);
        assert_eq!(s.method, ProbeMethod::Ws);
    }

    #[test]
    fn periodic_spikes_found() {
        // 100 ms interval, a 120 ms spike every 5 s (50 samples)
        let samples: Vec<Option<f64>> = (0..400).map(|i| Some(if i % 50 == 10 { 120.0 } else { 4.0 })).collect();
        let s = basic_stats(&samples, "phone", "x", 100);
        assert_eq!(s.spike_count, 8);
        let p = s.periodic_spike.clone().expect("periodic");
        assert!((p.period_sec - 5.0).abs() < 0.01);
        assert!(p.confidence >= 0.99);
        assert_eq!(phone_verdict(&s, Some(2.0)), Level::Bad);
    }

    #[test]
    fn random_spikes_not_periodic() {
        let idx = [7usize, 40, 52, 130, 190, 199, 320];
        let samples: Vec<Option<f64>> = (0..400).map(|i| Some(if idx.contains(&i) { 150.0 } else { 3.0 })).collect();
        let s = basic_stats(&samples, "phone", "x", 100);
        assert_eq!(s.spike_count, 7);
        assert!(s.periodic_spike.is_none());
    }

    #[test]
    fn verdicts() {
        let good = basic_stats(&vec![Some(3.0); 100], "p", "x", 200);
        assert_eq!(phone_verdict(&good, Some(1.0)), Level::Good);
        assert_eq!(phone_verdict(&good, Some(12.0)), Level::Okay);
        assert_eq!(phone_verdict(&good, Some(31.0)), Level::Bad);
        let mut lossy = vec![Some(3.0); 99];
        lossy.push(None);
        let lossy = basic_stats(&lossy, "p", "x", 200);
        assert_eq!(phone_verdict(&lossy, Some(1.0)), Level::Bad);
    }
}
