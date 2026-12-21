//! ISP report: a printable PDF plus a short WhatsApp-ready text, built from one or more
//! saved checks. Everything is generated on this computer.

use chrono::{DateTime, Local, Timelike};
use genpdf::{elements, fonts, style, Alignment, Element};
use mrtypes::{AppError, CheckReport, Hop, LatencyStats, RegionId};
use serde::Deserialize;
use std::path::{Path, PathBuf};

const PTA_JITTER_MS: f64 = 15.0;
const PTA_LOSS_PCT: f64 = 1.0;
const PTA_INTL_MS: f64 = 110.0;

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DslStats {
    pub snr_db: Option<f64>,
    pub attenuation_db: Option<f64>,
    pub crc_errors: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Ticket {
    pub number: String,
    pub opened_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RankRow {
    pub brand: String,
    pub median_ms: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ReportOptions {
    pub hide_ips: bool,
    pub include_screenshot: bool,
    /// Cropped in-game server list screenshot (PNG/JPEG, base64) — optional proof.
    pub screenshot_base64: Option<String>,
    /// The single clear request, already filled in by the UI from content/isp-report.json.
    pub request: String,
    pub account_id: Option<String>,
    pub fibre_rx_dbm: Option<f64>,
    pub dsl: Option<DslStats>,
    pub ticket: Option<Ticket>,
    pub package_mbps: Option<f64>,
    pub measured_down_mbps: Option<f64>,
    /// Other ISPs in the same city, same region (community data).
    pub rankings: Vec<RankRow>,
    /// e.g. "Fully wired: Phone → Ethernet → PC → Ethernet → Router"
    pub setup_note: Option<String>,
    pub region_id: Option<RegionId>,
    pub city: Option<String>,
}

pub struct BuiltReport {
    pub pdf_path: PathBuf,
    pub text: String,
}

// ------------------------------------------------------------------ helpers

pub fn mask_ip(ip: &str, hide: bool) -> String {
    if !hide {
        return ip.to_string();
    }
    if ip.contains(':') {
        let parts: Vec<&str> = ip.split(':').collect();
        return format!("{}:{}:…", parts.first().unwrap_or(&""), parts.get(1).unwrap_or(&""));
    }
    let p: Vec<&str> = ip.split('.').collect();
    if p.len() == 4 {
        format!("{}.{}.x.x", p[0], p[1])
    } else {
        "hidden".into()
    }
}

fn ms(v: Option<f64>) -> String {
    v.map(|x| format!("{:.0} ms", x)).unwrap_or_else(|| "—".into())
}

fn pct(v: f64) -> String {
    if v == 0.0 { "0%".into() } else { format!("{:.1}%", v) }
}

fn local_time(iso: &str) -> Option<DateTime<Local>> {
    DateTime::parse_from_rfc3339(iso).ok().map(|d| d.with_timezone(&Local))
}

fn when_label(iso: &str) -> String {
    match local_time(iso) {
        Some(t) => format!("{} ({})", t.format("%-d %b %Y, %-I:%M %p"), if is_peak(&t) { "peak hours" } else { "off-peak" }),
        None => iso.to_string(),
    }
}

/// Evening peak in Pakistan is roughly 6 PM – midnight.
pub fn is_peak(t: &DateTime<Local>) -> bool {
    t.hour() >= 18
}

fn chosen_region(r: &CheckReport, opt: &ReportOptions) -> Option<RegionId> {
    opt.region_id.or_else(|| {
        r.regions
            .iter()
            .filter(|p| p.estimate.as_ref().and_then(|e| e.median_ms).is_some())
            .min_by(|a, b| {
                let am = a.estimate.as_ref().and_then(|e| e.median_ms).unwrap_or(f64::MAX);
                let bm = b.estimate.as_ref().and_then(|e| e.median_ms).unwrap_or(f64::MAX);
                am.partial_cmp(&bm).unwrap_or(std::cmp::Ordering::Equal)
            })
            .map(|p| p.region_id)
    })
}

/// The best "real" ping we have for a region in a report: a live community server if
/// measured, else calibrated estimate, else raw estimate.
fn region_ms(r: &CheckReport, region: RegionId) -> Option<f64> {
    let server = r
        .servers
        .iter()
        .filter(|s| s.server.region_id == region)
        .filter_map(|s| s.stats.as_ref().and_then(|st| st.median_ms))
        .fold(None, |acc: Option<f64>, v| Some(acc.map_or(v, |a| a.min(v))));
    server.or_else(|| {
        r.regions.iter().find(|p| p.region_id == region).and_then(|p| p.calibrated_ms.or_else(|| p.estimate.as_ref().and_then(|e| e.median_ms)))
    })
}

fn exact_server(r: &CheckReport, region: RegionId) -> Option<(String, String, Option<f64>)> {
    r.servers
        .iter()
        .filter(|s| s.server.region_id == region && s.stats.as_ref().and_then(|x| x.median_ms).is_some())
        .min_by(|a, b| {
            let am = a.stats.as_ref().and_then(|x| x.median_ms).unwrap_or(f64::MAX);
            let bm = b.stats.as_ref().and_then(|x| x.median_ms).unwrap_or(f64::MAX);
            am.partial_cmp(&bm).unwrap_or(std::cmp::Ordering::Equal)
        })
        .map(|s| {
            let dc = match (&s.server.owner, &s.server.city) {
                (Some(o), Some(c)) => format!("{o}, {c}"),
                (Some(o), None) => o.clone(),
                (None, Some(c)) => c.clone(),
                _ => "unknown data center".into(),
            };
            (s.server.ip.clone(), dc, s.stats.as_ref().and_then(|x| x.median_ms))
        })
}

fn problem_hop(r: &CheckReport) -> Option<&Hop> {
    let route = r.route.as_ref()?;
    let ttl = route.problem_hop?;
    route.hops.iter().find(|h| h.ttl == ttl)
}

// ------------------------------------------------------------------ text version

pub fn build_text(reports: &[CheckReport], opt: &ReportOptions) -> String {
    let mut out = String::new();
    let Some(first) = reports.first() else { return String::new() };
    let isp = first.isp.as_ref().map(|i| i.brand.clone()).unwrap_or_else(|| "my ISP".into());
    let city = opt.city.clone().or_else(|| first.isp.as_ref().and_then(|i| i.city.clone()));
    out.push_str(&format!("*Internet quality report* — {}{}\n", isp, city.map(|c| format!(", {c}")).unwrap_or_default()));
    if let Some(acc) = opt.account_id.as_ref().filter(|a| !a.trim().is_empty()) {
        out.push_str(&format!("Account: {acc}\n"));
    }
    if let Some(t) = &opt.ticket {
        if !t.number.trim().is_empty() {
            out.push_str(&format!("Complaint ticket: {}\n", t.number));
        }
    }
    if let Some(s) = &opt.setup_note {
        out.push_str(&format!("Setup: {s}\n"));
    } else if first.link.kind == "ethernet" {
        out.push_str("Setup: tested on an Ethernet cable (not Wi-Fi)\n");
    }
    out.push('\n');
    for r in reports {
        out.push_str(&format!("Test: {}\n", when_label(&r.started_at)));
        if let Some(region) = chosen_region(r, opt) {
            let name = region.display_name();
            if let Some((ip, dc, m)) = exact_server(r, region) {
                out.push_str(&format!("- Ping to {name} game server {} ({dc}): {}\n", mask_ip(&ip, false), ms(m)));
            } else {
                out.push_str(&format!("- Ping to {name} region (estimate): {}\n", ms(region_ms(r, region))));
            }
            if let Some(p) = r.regions.iter().find(|p| p.region_id == region) {
                if let Some(g) = p.game_ms {
                    out.push_str(&format!("- Ping shown in the game: {:.0} ms\n", g));
                }
                if let Some(min) = p.physics_min_ms {
                    out.push_str(&format!("- Lowest possible by distance: about {:.0} ms\n", min));
                }
            }
        }
        if let Some(i) = &r.internet {
            let j = i.jitter_ms.unwrap_or(0.0);
            out.push_str(&format!(
                "- Jitter: {:.0} ms (PTA limit {PTA_JITTER_MS:.0} ms){}\n",
                j,
                if j > PTA_JITTER_MS { " — ABOVE LIMIT" } else { "" }
            ));
            out.push_str(&format!(
                "- Packet loss: {} (PTA limit {PTA_LOSS_PCT:.0}%){}\n",
                pct(i.loss_pct),
                if i.loss_pct > PTA_LOSS_PCT { " — ABOVE LIMIT" } else { "" }
            ));
        }
        if let Some(h) = problem_hop(r) {
            out.push_str(&format!("- Delay starts at hop {} ({})\n", h.ttl, h.label));
        }
        out.push('\n');
    }
    if !opt.rankings.is_empty() {
        out.push_str("Other ISPs in my city, same region:\n");
        for row in &opt.rankings {
            out.push_str(&format!("- {}: {}\n", row.brand, ms(row.median_ms)));
        }
        out.push('\n');
    }
    if let (Some(p), Some(m)) = (opt.package_mbps, opt.measured_down_mbps) {
        out.push_str(&format!("Speed: I pay for {p:.0} Mbps, measured {m:.0} Mbps.\n"));
    }
    if let Some(rx) = opt.fibre_rx_dbm {
        out.push_str(&format!("Fibre signal (ONT Rx power): {rx:.1} dBm\n"));
    }
    if !opt.request.trim().is_empty() {
        out.push_str(&format!("\n*Request:* {}\n", opt.request.trim()));
    }
    out.push_str("\nFull PDF report attached. Generated with MatchReady.\n");
    out
}

// ------------------------------------------------------------------ PDF version

fn font_family() -> Result<fonts::FontFamily<fonts::FontData>, AppError> {
    #[cfg(target_os = "macos")]
    let (regular, bold) = (
        vec!["/System/Library/Fonts/Supplemental/Arial.ttf", "/Library/Fonts/Arial.ttf"],
        vec!["/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/Library/Fonts/Arial Bold.ttf"],
    );
    #[cfg(target_os = "windows")]
    let (regular, bold) = {
        let win = std::env::var("WINDIR").unwrap_or_else(|_| "C:\\Windows".into());
        (
            vec![format!("{win}\\Fonts\\arial.ttf"), format!("{win}\\Fonts\\segoeui.ttf")],
            vec![format!("{win}\\Fonts\\arialbd.ttf"), format!("{win}\\Fonts\\segoeuib.ttf")],
        )
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let (regular, bold) = (
        vec!["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"],
        vec!["/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"],
    );
    let load = |paths: &[_]| -> Result<fonts::FontData, AppError> {
        for p in paths {
            let p: &str = AsRef::<str>::as_ref(p);
            if let Ok(bytes) = std::fs::read(p) {
                if let Ok(f) = fonts::FontData::new(bytes, None) {
                    return Ok(f);
                }
            }
        }
        Err(AppError::new("report-font", "Couldn't find a system font to write the PDF."))
    };
    let r = load(&regular)?;
    let b = load(&bold)?;
    Ok(fonts::FontFamily { regular: r.clone(), bold: b.clone(), italic: r, bold_italic: b })
}

/// Hook for text clean-up before it goes into the PDF.
pub fn clean(s: &str) -> String {
    s.to_string()
}

fn para(text: impl AsRef<str>) -> elements::Paragraph {
    elements::Paragraph::new(clean(text.as_ref()))
}

fn heading(text: &str) -> impl Element {
    para(text)
        .styled(style::Style::new().bold().with_font_size(12))
        .padded(genpdf::Margins::trbl(4, 0, 1, 0))
}

fn small(text: &str) -> impl Element {
    para(text).styled(style::Style::new().with_font_size(8).with_color(style::Color::Rgb(90, 96, 110)))
}

fn cell(text: impl Into<String>) -> impl Element {
    para(text.into()).padded(1)
}

fn bold_cell(text: impl Into<String>) -> impl Element {
    para(text.into()).styled(style::Style::new().bold()).padded(1)
}

fn table(weights: Vec<usize>) -> elements::TableLayout {
    let mut t = elements::TableLayout::new(weights);
    t.set_cell_decorator(elements::FrameCellDecorator::new(true, true, false));
    t
}

fn tbl_err(e: genpdf::error::Error) -> AppError {
    AppError::new("report", e.to_string())
}

/// Line chart of per-probe ping samples as an RGB PNG (no alpha: genpdf can't embed alpha).
pub fn chart_png(stats: &LatencyStats, width: u32, height: u32) -> Option<Vec<u8>> {
    let vals: Vec<Option<f64>> = stats.samples.clone();
    if vals.len() < 2 {
        return None;
    }
    let max = vals.iter().flatten().cloned().fold(0.0_f64, f64::max).max(20.0) * 1.15;
    let w = width as f64;
    let h = height as f64;
    let pad_l = 52.0;
    let pad_b = 26.0;
    let plot_w = w - pad_l - 20.0;
    let plot_h = h - pad_b - 20.0;
    let step = plot_w / (vals.len() - 1) as f64;
    let mut path = String::new();
    let mut losses = String::new();
    let mut pen_down = false;
    for (i, v) in vals.iter().enumerate() {
        let x = pad_l + i as f64 * step;
        match v {
            Some(ms) => {
                let y = 20.0 + plot_h - (ms / max) * plot_h;
                path.push_str(&format!("{}{:.1},{:.1} ", if pen_down { "L" } else { "M" }, x, y));
                pen_down = true;
            }
            None => {
                pen_down = false;
                losses.push_str(&format!(r##"<line x1="{x:.1}" y1="20" x2="{x:.1}" y2="{:.1}" stroke="#e5484d" stroke-width="2" opacity="0.55"/>"##, 20.0 + plot_h));
            }
        }
    }
    let mut grid = String::new();
    for i in 0..=4 {
        let y = 20.0 + plot_h * i as f64 / 4.0;
        let label = max * (4 - i) as f64 / 4.0;
        grid.push_str(&format!(
            r##"<line x1="{pad_l}" y1="{y:.1}" x2="{:.1}" y2="{y:.1}" stroke="#e3e6ec" stroke-width="1.5"/><text x="{:.1}" y="{:.1}" font-family="Arial" font-size="13" fill="#5a6070" text-anchor="end">{:.0} ms</text>"##,
            w - 20.0,
            pad_l - 10.0,
            y + 7.0,
            label
        ));
    }
    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}"><rect width="100%" height="100%" fill="#ffffff"/>{grid}{losses}<path d="{path}" fill="none" stroke="#0b8f86" stroke-width="2" stroke-linejoin="round"/><text x="{pad_l}" y="{:.1}" font-family="Arial" font-size="13" fill="#5a6070">{} probes · red lines = lost packets</text></svg>"##,
        h - 8.0,
        vals.len()
    );
    svg_to_rgb_png(&svg)
}

/// System fonts for SVG text, loaded once.
pub fn system_fonts() -> &'static resvg::usvg::FontdbResolver {
    static FONTS: std::sync::OnceLock<resvg::usvg::FontdbResolver> = std::sync::OnceLock::new();
    FONTS.get_or_init(resvg::usvg::FontdbResolver::system)
}

pub fn parse_svg(svg: &str) -> Option<resvg::usvg::Tree> {
    let resolvers = resvg::usvg::Resolvers { font: system_fonts(), ..Default::default() };
    resvg::usvg::Tree::from_str(svg, &resvg::usvg::Options::default(), &resolvers).ok()
}

pub fn svg_to_rgb_png(svg: &str) -> Option<Vec<u8>> {
    let tree = parse_svg(svg)?;
    let size = tree.size().to_int_size();
    let mut pm = resvg::tiny_skia::Pixmap::new(size.width(), size.height())?;
    pm.fill(resvg::tiny_skia::Color::WHITE);
    resvg::render(&tree, resvg::tiny_skia::Transform::default(), &mut pm.as_mut());
    let rgb: Vec<u8> = pm.data().chunks(4).flat_map(|c| [c[0], c[1], c[2]]).collect();
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, size.width(), size.height());
        enc.set_color(png::ColorType::Rgb);
        enc.set_depth(png::BitDepth::Eight);
        let mut w = enc.write_header().ok()?;
        w.write_image_data(&rgb).ok()?;
    }
    Some(out)
}

pub fn build_pdf(reports: &[CheckReport], opt: &ReportOptions, out_dir: &Path, app_version: &str) -> Result<BuiltReport, AppError> {
    let first = reports.first().ok_or_else(|| AppError::new("report-empty", "Pick at least one check for the report."))?;
    let mut doc = genpdf::Document::new(font_family()?);
    doc.set_title("Internet quality report");
    doc.set_font_size(10);
    doc.set_line_spacing(1.2);
    let mut deco = genpdf::SimplePageDecorator::new();
    deco.set_margins(16);
    let footer_version = app_version.to_string();
    deco.set_header(move |page| {
        let mut l = elements::LinearLayout::vertical();
        if page > 1 {
            l.push(small(&format!("Internet quality report · page {page} · MatchReady {footer_version}")));
            l.push(elements::Break::new(1));
        }
        l
    });
    doc.set_page_decorator(deco);

    // ---- title
    let isp = first.isp.as_ref().map(|i| i.brand.clone()).unwrap_or_else(|| "Your ISP".into());
    let city = opt.city.clone().or_else(|| first.isp.as_ref().and_then(|i| i.city.clone()));
    doc.push(para("Internet quality report").styled(style::Style::new().bold().with_font_size(20)));
    doc.push(para(format!("{}{}", isp, city.as_ref().map(|c| format!(" · {c}")).unwrap_or_default())).styled(style::Style::new().with_font_size(12)));
    doc.push(small(&format!(
        "Generated {} with MatchReady {} (free network test tool). Measurements were taken on the customer's own connection.",
        Local::now().format("%-d %b %Y, %-I:%M %p"),
        app_version
    )));
    doc.push(elements::Break::new(1));

    // ---- connection
    doc.push(heading("Connection"));
    let mut t = table(vec![2, 5]);
    let mut row = |k: &str, v: String| -> Result<(), AppError> { t.row().element(bold_cell(k.to_owned())).element(cell(v)).push().map_err(tbl_err) };
    row("ISP", match first.isp.as_ref().and_then(|i| i.asn) { Some(a) => format!("{isp} (AS{a})"), None => isp.clone() })?;
    if let Some(acc) = opt.account_id.as_ref().filter(|a| !a.trim().is_empty()) {
        row("Account ID", acc.clone())?;
    }
    row(
        "Test setup",
        opt.setup_note.clone().unwrap_or_else(|| match first.link.kind.as_str() {
            "ethernet" => format!("Computer on an Ethernet cable ({}), not Wi-Fi", first.link.speed_mbps.map(|s| format!("{s:.0} Mbps link")).unwrap_or_else(|| "wired".into())),
            "wifi" => "Computer on Wi-Fi".into(),
            other => other.to_string(),
        }),
    )?;
    if let Some(ri) = &first.router_info {
        if let Some(model) = ri.model.as_ref().or(ri.friendly_name.as_ref()) {
            row("Router / ONT", format!("{}{}", ri.manufacturer.clone().map(|m| format!("{m} ")).unwrap_or_default(), model))?;
        }
    }
    if let Some(nat) = &first.nat {
        if let Some(p) = &nat.public_ip {
            row("Public IP", mask_ip(p, opt.hide_ips))?;
        }
        if let Some(w) = &nat.wan_ip {
            row("Router WAN IP", mask_ip(w, opt.hide_ips))?;
        }
        row(
            "CGNAT",
            match nat.cgnat.as_str() {
                "yes" => "Yes — this connection shares a public IP (CGNAT)".into(),
                "likely" => "Likely".into(),
                "no" => "No".into(),
                _ => "Unknown".into(),
            },
        )?;
    }
    if let Some(tk) = &opt.ticket {
        if !tk.number.trim().is_empty() {
            row("Complaint ticket", format!("{}{}", tk.number, tk.opened_at.as_ref().map(|d| format!(" (opened {d})")).unwrap_or_default()))?;
        }
    }
    doc.push(t);

    // ---- results per test vs PTA limits
    doc.push(heading("Results compared with PTA quality limits"));
    let mut t = table(vec![4, 2, 2, 3, 3]);
    t.row()
        .element(bold_cell("Test time"))
        .element(bold_cell("Jitter"))
        .element(bold_cell("Loss"))
        .element(bold_cell("Game region ping"))
        .element(bold_cell("Router ping"))
        .push()
        .map_err(tbl_err)?;
    for r in reports {
        let region = chosen_region(r, opt);
        let rp = region.and_then(|g| region_ms(r, g));
        let (j, l) = r.internet.as_ref().map(|i| (i.jitter_ms.unwrap_or(0.0), i.loss_pct)).unwrap_or((0.0, 0.0));
        let flag = |bad: bool| if bad { " (above limit)" } else { "" };
        t.row()
            .element(cell(when_label(&r.started_at)))
            .element(cell(format!("{j:.0} ms{}", flag(j > PTA_JITTER_MS))))
            .element(cell(format!("{}{}", pct(l), flag(l > PTA_LOSS_PCT))))
            .element(cell(format!("{}{}{}", region.map(|g| format!("{}: ", g.display_name())).unwrap_or_default(), ms(rp), flag(rp.map(|x| x > PTA_INTL_MS).unwrap_or(false)))))
            .element(cell(ms(r.router.as_ref().and_then(|x| x.median_ms))))
            .push()
            .map_err(tbl_err)?;
    }
    doc.push(t);
    doc.push(small(&format!(
        "PTA limits used: jitter ≤ {PTA_JITTER_MS:.0} ms, packet loss ≤ {PTA_LOSS_PCT:.0}%, international latency ≤ {PTA_INTL_MS:.0} ms. A low router ping shows the home network is healthy."
    )));

    // ---- game server details (from the worst test = highest region ping)
    let worst = reports
        .iter()
        .max_by(|a, b| {
            let ra = chosen_region(a, opt).and_then(|g| region_ms(a, g)).unwrap_or(0.0);
            let rb = chosen_region(b, opt).and_then(|g| region_ms(b, g)).unwrap_or(0.0);
            ra.partial_cmp(&rb).unwrap_or(std::cmp::Ordering::Equal)
        })
        .unwrap_or(first);
    if let Some(region) = chosen_region(worst, opt) {
        doc.push(heading(&format!("{} game region", region.display_name())));
        let mut t = table(vec![2, 5]);
        let mut row = |k: &str, v: String| -> Result<(), AppError> { t.row().element(bold_cell(k.to_owned())).element(cell(v)).push().map_err(tbl_err) };
        if let Some((ip, dc, m)) = exact_server(worst, region) {
            row("Game server", format!("{ip} — {dc}"))?;
            row("Measured ping", ms(m))?;
        } else if let Some(p) = worst.regions.iter().find(|p| p.region_id == region) {
            row("Estimated ping", format!("{} (measured to a cloud data center in the same region)", ms(p.calibrated_ms.or_else(|| p.estimate.as_ref().and_then(|e| e.median_ms)))))?;
            if let Some(c) = &p.likely_city {
                row("Likely server location", c.clone())?;
            }
        }
        if let Some(p) = worst.regions.iter().find(|p| p.region_id == region) {
            if let Some(g) = p.game_ms {
                row("Ping shown in the game", format!("{g:.0} ms"))?;
            }
            if let Some(min) = p.physics_min_ms {
                row("Lowest possible by distance", format!("about {min:.0} ms"))?;
            }
            if let Some(c) = p.community_median_ms {
                row("Other players on this ISP", format!("{c:.0} ms (median)"))?;
            }
        }
        for rk in &opt.rankings {
            row(&format!("{} (same city)", rk.brand), ms(rk.median_ms))?;
        }
        doc.push(t);
    }

    // ---- chart
    if let Some(stats) = worst.internet.as_ref() {
        if let Some(png) = chart_png(stats, 1000, 260) {
            doc.push(heading("Ping over the test"));
            if let Ok(img) = elements::Image::from_reader(std::io::Cursor::new(png)) {
                // 1000 px at 300 dpi is ~85 mm; scale to the page width (~175 mm).
                doc.push(img.with_scale(genpdf::Scale::new(2.05, 2.05)).with_alignment(Alignment::Center));
            }
        }
    }

    // ---- route
    if let Some(route) = worst.route.as_ref().filter(|r| !r.hops.is_empty()) {
        doc.push(heading(&format!("Route to {}", route.target_label)));
        let mut t = table(vec![1, 4, 4, 2, 2]);
        t.row()
            .element(bold_cell("Hop"))
            .element(bold_cell("Address"))
            .element(bold_cell("Network"))
            .element(bold_cell("Ping"))
            .element(bold_cell("Loss"))
            .push()
            .map_err(tbl_err)?;
        for h in &route.hops {
            let mark = if h.delay_starts_here { "  ← delay starts here" } else { "" };
            let addr = h.ip.as_ref().map(|ip| if h.ttl == 1 { mask_ip(ip, opt.hide_ips) } else { ip.clone() }).unwrap_or_else(|| "(no reply)".into());
            let net = format!(
                "{}{}{}",
                h.asn_name.clone().unwrap_or_else(|| h.label.clone()),
                h.asn.map(|a| format!(" AS{a}")).unwrap_or_default(),
                h.city.as_ref().map(|c| format!(", {c}")).unwrap_or_default()
            );
            let loss = if h.stats.sent == 0 { "—".into() } else if h.loss_carries_forward || h.stats.loss_pct == 0.0 { pct(h.stats.loss_pct) } else { format!("{} (harmless)", pct(h.stats.loss_pct)) };
            t.row()
                .element(cell(format!("{}{}", h.ttl, mark)))
                .element(cell(addr))
                .element(cell(net))
                .element(cell(ms(h.stats.median_ms)))
                .element(cell(loss))
                .push()
                .map_err(tbl_err)?;
        }
        doc.push(t);
        if let Some(d) = &route.detour {
            doc.push(para(format!("The route passes through {} — about {:.0} ms longer than a direct path.", d.via, d.extra_ms)));
        }
        doc.push(small("Loss shown only at a middle hop (not carried to later hops) is normal: routers give test packets low priority."));
    }

    // ---- line details
    let mut extras: Vec<(String, String)> = vec![];
    if let (Some(p), Some(m)) = (opt.package_mbps, opt.measured_down_mbps) {
        extras.push(("Speed".into(), format!("Package {p:.0} Mbps, measured {m:.0} Mbps ({:.0}%)", m / p * 100.0)));
    }
    if let Some(rx) = opt.fibre_rx_dbm {
        let verdict = if rx < -27.0 { "too weak" } else if rx < -25.0 { "weak" } else { "normal" };
        extras.push(("Fibre signal (ONT Rx)".into(), format!("{rx:.1} dBm — {verdict}")));
    }
    if let Some(d) = &opt.dsl {
        extras.push((
            "DSL line".into(),
            format!(
                "SNR margin {}, attenuation {}, CRC errors {}",
                d.snr_db.map(|v| format!("{v:.1} dB")).unwrap_or_else(|| "—".into()),
                d.attenuation_db.map(|v| format!("{v:.1} dB")).unwrap_or_else(|| "—".into()),
                d.crc_errors.map(|v| format!("{v:.0}")).unwrap_or_else(|| "—".into())
            ),
        ));
    }
    if let Some(bb) = worst.bufferbloat.as_ref() {
        extras.push(("Latency under load".into(), format!("Grade {} — ping rises {} when the line is busy", bb.grade.as_str(), ms(match (bb.download.added_ms, bb.upload.added_ms) { (Some(a), Some(b)) => Some(a.max(b)), (a, b) => a.or(b) }))));
    }
    if !extras.is_empty() {
        doc.push(heading("Line details"));
        let mut t = table(vec![2, 5]);
        for (k, v) in extras {
            t.row().element(bold_cell(k)).element(cell(v)).push().map_err(tbl_err)?;
        }
        doc.push(t);
    }

    // ---- screenshot proof
    if opt.include_screenshot {
        if let Some(b64) = &opt.screenshot_base64 {
            use base64::Engine as _;
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64.trim().trim_start_matches("data:image/png;base64,").trim_start_matches("data:image/jpeg;base64,")) {
                if let Some(rgb_png) = reencode_rgb(&bytes) {
                    if let Ok(img) = elements::Image::from_reader(std::io::Cursor::new(rgb_png)) {
                        doc.push(heading("In-game server list (screenshot)"));
                        doc.push(img.with_scale(genpdf::Scale::new(2.0, 2.0)).with_alignment(Alignment::Center));
                    }
                }
            }
        }
    }

    // ---- request
    if !opt.request.trim().is_empty() {
        doc.push(heading("Request"));
        doc.push(para(opt.request.trim()));
    }
    doc.push(elements::Break::new(1));
    doc.push(small("How these numbers were measured: ICMP and TCP probes from the customer's computer (several hundred packets per test), a hop-by-hop route trace, and a load test. MatchReady is not affiliated with KRAFTON, Level Infinite or Tencent."));

    std::fs::create_dir_all(out_dir).map_err(|e| AppError::new("report-io", e.to_string()))?;
    let stamp = Local::now().format("%Y-%m-%d-%H%M");
    let pdf_path = out_dir.join(format!("MatchReady-ISP-report-{stamp}.pdf"));
    let mut raw = Vec::new();
    doc.render(&mut raw).map_err(|e| AppError::new("report-render", e.to_string()))?;
    // genpdf writes fonts and images uncompressed; compressing keeps the file WhatsApp-friendly.
    let bytes = match lopdf::Document::load_mem(&raw) {
        Ok(mut pdf) => {
            pdf.compress();
            let mut out = Vec::new();
            if pdf.save_to(&mut out).is_ok() && out.len() < raw.len() { out } else { raw }
        }
        Err(_) => raw,
    };
    std::fs::write(&pdf_path, bytes).map_err(|e| AppError::new("report-io", e.to_string()))?;
    Ok(BuiltReport { pdf_path, text: build_text(reports, opt) })
}

fn reencode_rgb(bytes: &[u8]) -> Option<Vec<u8>> {
    let img = image::load_from_memory(bytes).ok()?;
    // keep the PDF small: max 1400 px wide
    let img = if img.width() > 800 { img.resize(800, 800 * img.height() / img.width().max(1), image::imageops::FilterType::Triangle) } else { img };
    let rgb = img.to_rgb8();
    let mut out = std::io::Cursor::new(Vec::new());
    rgb.write_to(&mut out, image::ImageFormat::Png).ok()?;
    Some(out.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_ipv4_and_ipv6() {
        assert_eq!(mask_ip("203.99.12.34", true), "203.99.x.x");
        assert_eq!(mask_ip("203.99.12.34", false), "203.99.12.34");
        assert!(mask_ip("2001:db8:1::5", true).starts_with("2001:db8"));
    }

    fn fixture() -> CheckReport {
        serde_json::from_str(include_str!("../tests/fixtures/report.json")).unwrap()
    }

    #[test]
    fn builds_pdf_and_text_from_a_real_check() {
        let r = fixture();
        let opt = ReportOptions {
            hide_ips: true,
            request: "Please check routing to the Middle East from my connection.".into(),
            account_id: Some("1234567".into()),
            fibre_rx_dbm: Some(-26.4),
            package_mbps: Some(20.0),
            measured_down_mbps: Some(11.0),
            rankings: vec![RankRow { brand: "Nayatel".into(), median_ms: Some(24.0) }],
            setup_note: Some("Fully wired: Phone → Ethernet → PC → Ethernet → Router".into()),
            ..Default::default()
        };
        let dir = std::env::temp_dir().join(format!("mr-report-{}", uuid::Uuid::new_v4()));
        let built = build_pdf(&[r.clone(), r], &opt, &dir, "1.0.0").expect("pdf builds");
        let bytes = std::fs::read(&built.pdf_path).unwrap();
        assert!(bytes.starts_with(b"%PDF"));
        assert!(bytes.len() > 10_000);
        assert!(built.text.contains("Internet quality report"));
        assert!(built.text.contains("PTA limit"));
        assert!(built.text.contains("Request:"));
        std::fs::copy(&built.pdf_path, std::env::temp_dir().join("mr-report-latest.pdf")).ok();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn chart_renders_without_alpha() {
        let r = fixture();
        let png = chart_png(r.internet.as_ref().unwrap(), 800, 200).expect("chart");
        assert!(png.starts_with(&[0x89, b'P', b'N', b'G']));
    }
}
