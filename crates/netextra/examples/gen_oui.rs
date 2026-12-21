//! Regenerate `assets/oui.bin` (MAC prefix -> short vendor name) from the official IEEE MA-L
//! registry.
//!
//! ```text
//! curl -o /tmp/oui.csv https://standards-oui.ieee.org/oui/oui.csv
//! cargo run -p netextra --example gen_oui -- /tmp/oui.csv crates/netextra/assets/oui.bin
//! ```
//! The raw CSV is not kept in the repo; only the compact file is bundled (include_bytes).

use std::collections::BTreeMap;

/// Split one CSV record (RFC 4180 quoting).
fn split_csv(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' if quoted && chars.peek() == Some(&'"') => {
                cur.push('"');
                chars.next();
            }
            '"' => quoted = !quoted,
            ',' if !quoted => out.push(std::mem::take(&mut cur)),
            _ => cur.push(c),
        }
    }
    out.push(cur);
    out
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (input, output) = match (args.first(), args.get(1)) {
        (Some(i), Some(o)) => (i.clone(), o.clone()),
        _ => {
            eprintln!("usage: gen_oui <oui.csv> <out.bin>");
            std::process::exit(2);
        }
    };
    let text = match std::fs::read_to_string(&input) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("cannot read {input}: {e}");
            std::process::exit(1);
        }
    };
    let mut map: BTreeMap<u32, String> = BTreeMap::new();
    for line in text.lines().skip(1) {
        let f = split_csv(line);
        if f.len() < 3 || f[0] != "MA-L" {
            continue;
        }
        let Ok(prefix) = u32::from_str_radix(f[1].trim(), 16) else { continue };
        if f[1].trim().len() != 6 {
            continue;
        }
        let name = netextra::lan::oui::short_vendor_name(&f[2]);
        // block owners and "Private" registrations say nothing about the device
        if name.is_empty() || name == "IEEE Registration Authority" || name.eq_ignore_ascii_case("private") {
            continue;
        }
        map.insert(prefix, name);
    }
    let out = netextra::lan::oui::encode_table(&map);
    if let Err(e) = std::fs::write(&output, &out) {
        eprintln!("cannot write {output}: {e}");
        std::process::exit(1);
    }
    println!("wrote {} prefixes ({} bytes) to {output}", map.len(), out.len());
}
