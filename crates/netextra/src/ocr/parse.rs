//! Pure parser: OCR lines (text + box) → per-region game ping readings.
//!
//! Handles typical OCR slips: missing spaces ("MiddleEast"), letter/digit swaps
//! ("Eur0pe", "Asla", "Midd1e"), "KR/JP", and ms suffix variants ("52ms", "52 ms", "52rns").

use mrtypes::{GamePingReading, GameRegionReading, RegionId};

/// One recognised text line. Box is normalised 0..1 with the origin at the top-left.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrLine {
    /// Recognised text.
    pub text: String,
    /// Left edge (0..1).
    pub x: f64,
    /// Top edge (0..1).
    pub y: f64,
    /// Width (0..1).
    pub w: f64,
    /// Height (0..1).
    pub h: f64,
}

impl OcrLine {
    /// Convenience constructor.
    pub fn new(text: &str, x: f64, y: f64, w: f64, h: f64) -> Self {
        Self { text: text.to_string(), x, y, w, h }
    }
    fn cy(&self) -> f64 {
        self.y + self.h / 2.0
    }
}

const LABELS: [(RegionId, &[&str]); 7] = [
    (RegionId::Me, &["middleeast", "mideast"]),
    (RegionId::Asia, &["asia"]),
    (RegionId::Eu, &["europe"]),
    (RegionId::Krjp, &["krjp", "korjp", "koreajapan"]),
    (RegionId::Na, &["northamerica"]),
    (RegionId::Sa, &["southamerica"]),
    (RegionId::Af, &["africa"]),
];

/// Lowercase letters only, with common OCR digit-for-letter swaps undone.
fn norm_label(s: &str) -> String {
    s.chars()
        .filter_map(|c| match c {
            '0' => Some('o'),
            '1' | '|' | '!' => Some('l'),
            '5' => Some('s'),
            '4' => Some('a'),
            '3' => Some('e'),
            c if c.is_alphabetic() => Some(c.to_ascii_lowercase()),
            _ => None,
        })
        .collect()
}

fn levenshtein(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut cur = vec![0; b.len() + 1];
    for i in 1..=a.len() {
        cur[0] = i;
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            cur[j] = (prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + cost);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    prev[b.len()]
}

/// Match a (possibly misread) label to a region. Also treats `l` and `i` as interchangeable.
pub fn match_region_label(raw: &str) -> Option<RegionId> {
    let n = norm_label(raw);
    if n.len() < 4 {
        return None;
    }
    let n_li = n.replace('l', "i");
    let mut best: Option<(RegionId, usize)> = None;
    for (id, forms) in LABELS {
        for f in forms {
            let allowed = (f.len() / 5).max(1);
            let d = levenshtein(&n, f).min(levenshtein(&n_li, &f.replace('l', "i")));
            if d <= allowed && best.is_none_or(|(_, bd)| d < bd) {
                best = Some((id, d));
            }
        }
    }
    best.map(|(id, _)| id)
}

/// Parse a single token like "8ms", "52", "5Oms", "52rns", "<10ms" into (value, had_ms_suffix).
/// Accepts 1–999 ms; a leading "<" or ">" is ignored (the bound itself is reported).
fn parse_ms_token(tok: &str) -> Option<(f64, bool)> {
    let t = tok.trim_matches(|c: char| !c.is_alphanumeric());
    if t.is_empty() {
        return None;
    }
    let lower = t.to_ascii_lowercase();
    let (num_part, suffix) = if let Some(p) = lower.strip_suffix("ms") {
        (p, true)
    } else if let Some(p) = lower.strip_suffix("rns") {
        (p, true)
    } else if let Some(p) = lower.strip_suffix("m5") {
        (p, true)
    } else {
        (lower.as_str(), false)
    };
    // 1–3 digits: the game shows 1–999 ms (single digits are real for nearby servers)
    if num_part.is_empty() || num_part.len() > 3 {
        return None;
    }
    if !num_part.chars().any(|c| c.is_ascii_digit()) {
        return None;
    }
    let mut digits = String::new();
    for c in num_part.chars() {
        let d = match c {
            '0'..='9' => c,
            'o' => '0',
            'l' | 'i' | '|' => '1',
            _ => return None,
        };
        digits.push(d);
    }
    let v: f64 = digits.parse().ok()?;
    if !(1.0..=999.0).contains(&v) {
        return None;
    }
    Some((v, suffix))
}

/// Find an ms value in free text: "8ms", "52 ms", "52 m s", "<10ms". Returns the first one.
pub fn find_ms(text: &str) -> Option<f64> {
    let toks: Vec<&str> = text.split_whitespace().collect();
    for (i, tok) in toks.iter().enumerate() {
        if let Some((v, suffix)) = parse_ms_token(tok) {
            if suffix {
                return Some(v);
            }
            let next = toks.get(i + 1).map(|s| s.to_ascii_lowercase());
            let next2 = toks.get(i + 2).map(|s| s.to_ascii_lowercase());
            match next.as_deref() {
                Some("ms") | Some("rns") | Some("m5") => return Some(v),
                Some("m") if next2.as_deref() == Some("s") => return Some(v),
                _ => {}
            }
        }
    }
    None
}

/// A region label found inside a line, plus the rest of the line's text.
fn find_label_in_line(text: &str) -> Option<(RegionId, String, String)> {
    let words: Vec<&str> = text.split_whitespace().collect();
    // try 3-, 2- then 1-word windows so "Middle East" wins over "East"
    for size in [3usize, 2, 1] {
        if words.len() < size {
            continue;
        }
        for start in 0..=(words.len() - size) {
            let joined: String = words[start..start + size].join(" ");
            // a window that contains digits-only words is not a label
            if words[start..start + size].iter().any(|w| parse_ms_token(w).is_some()) {
                continue;
            }
            if let Some(id) = match_region_label(&joined) {
                let rest: Vec<&str> = words[..start].iter().chain(words[start + size..].iter()).copied().collect();
                return Some((id, joined, rest.join(" ")));
            }
        }
    }
    None
}

/// Turn OCR lines into region readings: each label takes the ms value on its own line, else
/// the nearest unused value on the same row (to the right preferred), else the nearest value
/// just below it. Each value is used once; each region at most once.
pub fn parse_lines(lines: &[OcrLine]) -> Vec<GameRegionReading> {
    struct Label {
        region: RegionId,
        raw: String,
        line: usize,
        ms: Option<f64>,
    }
    let mut labels: Vec<Label> = Vec::new();
    let mut values: Vec<(usize, f64)> = Vec::new(); // (line idx, value) for value-only lines
    for (i, l) in lines.iter().enumerate() {
        if let Some((region, raw, rest)) = find_label_in_line(&l.text) {
            labels.push(Label { region, raw, line: i, ms: find_ms(&rest) });
        } else if let Some(v) = find_ms(&l.text) {
            values.push((i, v));
        }
    }
    let mut used = vec![false; values.len()];
    // candidate pairs (distance, label idx, value idx)
    let mut pairs: Vec<(f64, usize, usize)> = Vec::new();
    for (li, lab) in labels.iter().enumerate() {
        if lab.ms.is_some() {
            continue;
        }
        let a = &lines[lab.line];
        for (vi, (vline, _)) in values.iter().enumerate() {
            let b = &lines[*vline];
            let row_tol = a.h.max(b.h) * 0.7;
            let dy = b.cy() - a.cy();
            let same_row = dy.abs() <= row_tol;
            let dist = if same_row {
                let dx = b.x - (a.x + a.w);
                if dx >= -a.w * 0.2 {
                    dx.abs()
                } else {
                    // value to the left of the label: allowed but less likely
                    1.0 + (a.x - (b.x + b.w)).abs()
                }
            } else if dy > 0.0 && dy <= a.h.max(b.h) * 2.5 && b.x < a.x + a.w && b.x + b.w > a.x {
                // stacked layout: value under the label, horizontally overlapping
                2.0 + dy
            } else {
                continue;
            };
            pairs.push((dist, li, vi));
        }
    }
    pairs.sort_by(|a, b| a.0.total_cmp(&b.0));
    for (_, li, vi) in pairs {
        if labels[li].ms.is_none() && !used[vi] {
            labels[li].ms = Some(values[vi].1);
            used[vi] = true;
        }
    }
    let mut out: Vec<GameRegionReading> = Vec::new();
    for lab in labels {
        if let Some(existing) = out.iter_mut().find(|r| r.region_id == lab.region) {
            if existing.ms.is_none() && lab.ms.is_some() {
                existing.ms = lab.ms;
                existing.raw_label = lab.raw;
            }
            continue;
        }
        out.push(GameRegionReading { region_id: lab.region, ms: lab.ms, raw_label: lab.raw });
    }
    out
}

/// Parse plain text (one row per line), e.g. pasted or typed by the user.
pub fn parse_text(text: &str) -> Vec<GameRegionReading> {
    let lines: Vec<OcrLine> = text
        .lines()
        .enumerate()
        .map(|(i, t)| OcrLine::new(t, 0.0, i as f64 * 0.05, 1.0, 0.04))
        .collect();
    parse_lines(&lines)
}

/// Build a full [`GamePingReading`] from OCR lines.
pub fn reading_from_lines(lines: &[OcrLine], source: &str, at: &str) -> GamePingReading {
    let raw_text = lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>().join("\n");
    GamePingReading {
        source: source.to_string(),
        at: at.to_string(),
        regions: parse_lines(lines),
        raw_text: if raw_text.is_empty() { None } else { Some(raw_text) },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(r: &[GameRegionReading], id: RegionId) -> Option<f64> {
        r.iter().find(|x| x.region_id == id).and_then(|x| x.ms)
    }

    #[test]
    fn labels_with_ocr_errors() {
        assert_eq!(match_region_label("Middle East"), Some(RegionId::Me));
        assert_eq!(match_region_label("MiddleEast"), Some(RegionId::Me));
        assert_eq!(match_region_label("Midd1e East"), Some(RegionId::Me));
        assert_eq!(match_region_label("Asla"), Some(RegionId::Asia));
        assert_eq!(match_region_label("ASIA"), Some(RegionId::Asia));
        assert_eq!(match_region_label("Eur0pe"), Some(RegionId::Eu));
        assert_eq!(match_region_label("Europe"), Some(RegionId::Eu));
        assert_eq!(match_region_label("North America"), Some(RegionId::Na));
        assert_eq!(match_region_label("N0rth Amerlca"), Some(RegionId::Na));
        assert_eq!(match_region_label("South America"), Some(RegionId::Sa));
        assert_eq!(match_region_label("KRJP"), Some(RegionId::Krjp));
        assert_eq!(match_region_label("KR/JP"), Some(RegionId::Krjp));
        assert_eq!(match_region_label("Africa"), Some(RegionId::Af));
        assert_eq!(match_region_label("Afrlca"), Some(RegionId::Af));
        assert_eq!(match_region_label("Server"), None);
        assert_eq!(match_region_label("Ping"), None);
        assert_eq!(match_region_label("America"), None);
    }

    #[test]
    fn ms_tokens() {
        assert_eq!(find_ms("52ms"), Some(52.0));
        assert_eq!(find_ms("52 ms"), Some(52.0));
        assert_eq!(find_ms("52 MS"), Some(52.0));
        assert_eq!(find_ms("148rns"), Some(148.0));
        assert_eq!(find_ms("5Oms"), Some(50.0));
        assert_eq!(find_ms("ping: 7 m s"), Some(7.0));
        assert_eq!(find_ms("52"), None);
        assert_eq!(find_ms("ms"), None);
        assert_eq!(find_ms("0ms"), None);
        assert_eq!(find_ms("12345ms"), None);
        assert_eq!(find_ms("1000ms"), None);
        assert_eq!(find_ms("999ms"), Some(999.0));
        // low pings for nearby servers: single and double digits are real values
        assert_eq!(find_ms("8ms"), Some(8.0));
        assert_eq!(find_ms("8 ms"), Some(8.0));
        assert_eq!(find_ms("1ms"), Some(1.0));
        assert_eq!(find_ms("14 ms"), Some(14.0));
        assert_eq!(find_ms("19ms"), Some(19.0));
        assert_eq!(find_ms("<10ms"), Some(10.0));
        assert_eq!(find_ms("< 10 ms"), Some(10.0));
        assert_eq!(find_ms("8"), None, "a bare digit without ms is not a ping");
    }

    #[test]
    fn low_ping_rows() {
        let r = parse_text("Middle East 8ms\nAsia 14 ms\nEurope 19ms\nKRJP <10ms\nAfrica 9 ms");
        assert_eq!(ms(&r, RegionId::Me), Some(8.0));
        assert_eq!(ms(&r, RegionId::Asia), Some(14.0));
        assert_eq!(ms(&r, RegionId::Eu), Some(19.0));
        assert_eq!(ms(&r, RegionId::Krjp), Some(10.0));
        assert_eq!(ms(&r, RegionId::Af), Some(9.0));
        // separate boxes: a single-digit value in the right column still pairs with its label
        let lines = vec![
            OcrLine::new("Middle East", 0.10, 0.200, 0.20, 0.04),
            OcrLine::new("8ms", 0.60, 0.198, 0.04, 0.04),
            OcrLine::new("Asia", 0.10, 0.300, 0.08, 0.04),
            OcrLine::new("14 ms", 0.60, 0.302, 0.06, 0.04),
            OcrLine::new("Europe", 0.10, 0.400, 0.12, 0.04),
            OcrLine::new("19ms", 0.60, 0.401, 0.05, 0.04),
        ];
        let r = parse_lines(&lines);
        assert_eq!(ms(&r, RegionId::Me), Some(8.0));
        assert_eq!(ms(&r, RegionId::Asia), Some(14.0));
        assert_eq!(ms(&r, RegionId::Eu), Some(19.0));
    }

    #[test]
    fn same_line_labels() {
        let r = parse_text("Middle East 52ms\nAsla 98 ms\nEur0pe 148ms\nNorth America 260ms\nKRJP 180ms\nSouth America 330ms\nAfrica 210ms");
        assert_eq!(r.len(), 7);
        assert_eq!(ms(&r, RegionId::Me), Some(52.0));
        assert_eq!(ms(&r, RegionId::Asia), Some(98.0));
        assert_eq!(ms(&r, RegionId::Eu), Some(148.0));
        assert_eq!(ms(&r, RegionId::Na), Some(260.0));
        assert_eq!(ms(&r, RegionId::Krjp), Some(180.0));
        assert_eq!(ms(&r, RegionId::Sa), Some(330.0));
        assert_eq!(ms(&r, RegionId::Af), Some(210.0));
        assert_eq!(r[0].raw_label, "Middle East");
    }

    #[test]
    fn separate_boxes_on_same_row() {
        // labels on the left column, values on the right column, rows slightly misaligned
        let lines = vec![
            OcrLine::new("Middle East", 0.10, 0.200, 0.20, 0.04),
            OcrLine::new("Asia", 0.10, 0.300, 0.08, 0.04),
            OcrLine::new("Europe", 0.10, 0.400, 0.12, 0.04),
            OcrLine::new("98ms", 0.60, 0.305, 0.07, 0.04),
            OcrLine::new("52ms", 0.60, 0.195, 0.07, 0.04),
            OcrLine::new("152 ms", 0.60, 0.402, 0.08, 0.04),
            OcrLine::new("Select server", 0.10, 0.05, 0.3, 0.05),
        ];
        let r = parse_lines(&lines);
        assert_eq!(ms(&r, RegionId::Me), Some(52.0));
        assert_eq!(ms(&r, RegionId::Asia), Some(98.0));
        assert_eq!(ms(&r, RegionId::Eu), Some(152.0));
    }

    #[test]
    fn stacked_tiles() {
        // label above the value (tile layout)
        let lines = vec![
            OcrLine::new("Asia", 0.10, 0.20, 0.10, 0.04),
            OcrLine::new("85ms", 0.11, 0.25, 0.08, 0.04),
            OcrLine::new("Europe", 0.40, 0.20, 0.12, 0.04),
            OcrLine::new("140ms", 0.41, 0.25, 0.09, 0.04),
        ];
        let r = parse_lines(&lines);
        assert_eq!(ms(&r, RegionId::Asia), Some(85.0));
        assert_eq!(ms(&r, RegionId::Eu), Some(140.0));
    }

    #[test]
    fn value_used_once_and_missing_values() {
        let lines = vec![
            OcrLine::new("Asia", 0.1, 0.30, 0.1, 0.04),
            OcrLine::new("Europe", 0.1, 0.31, 0.1, 0.04), // same row as Asia (bad OCR geometry)
            OcrLine::new("90ms", 0.3, 0.30, 0.1, 0.04),
            OcrLine::new("Africa", 0.1, 0.80, 0.1, 0.04),
        ];
        let r = parse_lines(&lines);
        let with_values = r.iter().filter(|x| x.ms.is_some()).count();
        assert_eq!(with_values, 1);
        assert_eq!(ms(&r, RegionId::Af), None);
        assert!(r.iter().any(|x| x.region_id == RegionId::Af));
    }

    #[test]
    fn duplicates_keep_value() {
        let r = parse_text("Asia\nAsia 77ms");
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].ms, Some(77.0));
    }

    #[test]
    fn reading_wrapper() {
        let lines = vec![OcrLine::new("Middle East 61ms", 0.0, 0.0, 1.0, 0.1)];
        let g = reading_from_lines(&lines, "ocr-file", "2026-12-21T00:00:00.000Z");
        assert_eq!(g.source, "ocr-file");
        assert_eq!(g.regions.len(), 1);
        assert_eq!(g.raw_text.as_deref(), Some("Middle East 61ms"));
        let empty = reading_from_lines(&[], "ocr-file", "x");
        assert!(empty.raw_text.is_none() && empty.regions.is_empty());
    }
}
