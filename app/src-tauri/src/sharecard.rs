//! Share card: a clean 1200×630 PNG of a check result for WhatsApp / Discord.

use mrtypes::{AppError, CheckReport, Verdict};
use std::path::{Path, PathBuf};

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn score_color(score: f64) -> &'static str {
    if score >= 80.0 { "#3ccb7f" } else if score >= 50.0 { "#f0b43c" } else { "#f05252" }
}

pub fn card_svg(r: &CheckReport) -> String {
    let score = r.score.clamp(0.0, 100.0);
    let color = score_color(score);
    let verdict = match r.verdict {
        Verdict::Ready => "Ready to play",
        Verdict::Playable => "Playable",
        Verdict::NotRecommended => "Not recommended right now",
    };
    let isp = r.isp.as_ref().map(|i| format!("{}{}", i.brand, i.city.as_ref().map(|c| format!(" · {c}")).unwrap_or_default())).unwrap_or_default();
    // ring geometry
    let (cx, cy, rad) = (250.0, 315.0, 150.0);
    let circ = 2.0 * std::f64::consts::PI * rad;
    let dash = circ * score / 100.0;
    // region rows (up to 4, best first)
    let mut regions: Vec<(String, f64)> = r
        .regions
        .iter()
        .filter_map(|p| p.calibrated_ms.or_else(|| p.estimate.as_ref().and_then(|e| e.median_ms)).map(|m| (p.name.clone(), m)))
        .collect();
    regions.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
    let mut rows = String::new();
    for (i, (name, ms)) in regions.iter().take(4).enumerate() {
        let y = 300.0 + i as f64 * 58.0;
        rows.push_str(&format!(
            r##"<text x="520" y="{y}" font-size="30" fill="#a3abbb">{}</text><text x="1100" y="{y}" font-size="30" fill="#eceef3" text-anchor="end" font-weight="600">{:.0} ms</text><line x1="520" y1="{:.0}" x2="1100" y2="{:.0}" stroke="#222734" stroke-width="2"/>"##,
            esc(name),
            ms,
            y + 20.0,
            y + 20.0
        ));
    }
    let (jitter, loss) = r.internet.as_ref().map(|i| (i.jitter_ms.unwrap_or(0.0), i.loss_pct)).unwrap_or((0.0, 0.0));
    let date = chrono::DateTime::parse_from_rfc3339(&r.started_at)
        .map(|d| d.with_timezone(&chrono::Local).format("%-d %b %Y, %-I:%M %p").to_string())
        .unwrap_or_default();
    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" font-family="Helvetica Neue, Segoe UI, Arial, sans-serif">
<rect width="1200" height="630" fill="#08090c"/>
<rect x="24" y="24" width="1152" height="582" rx="20" fill="#12151c" stroke="#222734" stroke-width="2"/>
<circle cx="{cx}" cy="{cy}" r="{rad}" fill="none" stroke="#222734" stroke-width="22"/>
<circle cx="{cx}" cy="{cy}" r="{rad}" fill="none" stroke="{color}" stroke-width="22" stroke-linecap="round" stroke-dasharray="{dash:.1} {circ:.1}" transform="rotate(-90 {cx} {cy})"/>
<text x="{cx}" y="{:.0}" font-size="104" font-weight="700" fill="#eceef3" text-anchor="middle">{:.0}</text>
<text x="{cx}" y="{:.0}" font-size="18" letter-spacing="1.5" fill="#6b7385" text-anchor="middle">MATCH READINESS</text>
<text x="520" y="120" font-size="44" font-weight="700" fill="#eceef3">{}</text>
<text x="520" y="168" font-size="28" fill="#a3abbb">{}</text>
<text x="520" y="230" font-size="24" fill="#6b7385">JITTER {:.0} MS · LOSS {:.1}%</text>
{rows}
<text x="520" y="570" font-size="24" fill="#6b7385">{}</text>
<text x="1100" y="570" font-size="26" font-weight="600" fill="#2ee6d6" text-anchor="end">MatchReady</text>
</svg>"##,
        cy + 30.0,
        score,
        cy + 68.0,
        esc(verdict),
        esc(&isp),
        jitter,
        loss,
        esc(&date)
    )
}

pub fn render_card(r: &CheckReport, out_dir: &Path) -> Result<PathBuf, AppError> {
    let svg = card_svg(r);
    let tree = crate::report::parse_svg(&svg).ok_or_else(|| AppError::new("share-card", "Couldn't draw the share card."))?;
    let mut pm = resvg::tiny_skia::Pixmap::new(1200, 630).ok_or_else(|| AppError::new("share-card", "out of memory"))?;
    resvg::render(&tree, resvg::tiny_skia::Transform::default(), &mut pm.as_mut());
    std::fs::create_dir_all(out_dir).map_err(|e| AppError::new("share-card-io", e.to_string()))?;
    let path = out_dir.join(format!("MatchReady-result-{}.png", chrono::Local::now().format("%Y-%m-%d-%H%M%S")));
    pm.save_png(&path).map_err(|e| AppError::new("share-card-io", e.to_string()))?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    #[test]
    fn renders_card_png() {
        let r: mrtypes::CheckReport = serde_json::from_str(include_str!("../tests/fixtures/report.json")).unwrap();
        let dir = std::env::temp_dir().join(format!("mr-card-{}", uuid::Uuid::new_v4()));
        let p = super::render_card(&r, &dir).unwrap();
        let bytes = std::fs::read(&p).unwrap();
        assert!(bytes.len() > 5_000);
        std::fs::copy(&p, std::env::temp_dir().join("mr-card-latest.png")).ok();
        let _ = std::fs::remove_dir_all(dir);
    }
}
