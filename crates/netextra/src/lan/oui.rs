//! MAC vendor lookup from a compact table generated from the official IEEE MA-L registry
//! (`assets/oui.bin`, regenerated with `examples/gen_oui.rs`).
//!
//! `oui.bin` layout: `b"MROUI1\n"`, `u32 LE` name count, that many `\n`-terminated UTF-8 short
//! names, `u32 LE` entry count, then sorted 5-byte records `[prefix: 3 bytes BE][name index: u16 LE]`.

use std::sync::OnceLock;

static OUI_BIN: &[u8] = include_bytes!("../../assets/oui.bin");
const MAGIC: &[u8] = b"MROUI1\n";

struct Table {
    names: Vec<&'static str>,
    records: &'static [u8],
}

static TABLE: OnceLock<Option<Table>> = OnceLock::new();

/// Vendor label for randomised (locally administered) MAC addresses.
pub const PRIVATE_ADDRESS: &str = "Private address (phone or tablet)";

fn read_u32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

/// Parse the binary table (pure; also used by tests and the generator).
fn parse_table(b: &'static [u8]) -> Option<Table> {
    if !b.starts_with(MAGIC) {
        return None;
    }
    let mut pos = MAGIC.len();
    let n_names = read_u32(b, pos)? as usize;
    pos += 4;
    let mut names = Vec::with_capacity(n_names);
    for _ in 0..n_names {
        let end = pos + b.get(pos..)?.iter().position(|&c| c == b'\n')?;
        names.push(std::str::from_utf8(&b[pos..end]).ok()?);
        pos = end + 1;
    }
    let n = read_u32(b, pos)? as usize;
    pos += 4;
    let records = b.get(pos..pos + n * 5)?;
    Some(Table { names, records })
}

fn table() -> Option<&'static Table> {
    TABLE.get_or_init(|| parse_table(OUI_BIN)).as_ref()
}

/// Number of prefixes in the bundled table.
pub fn table_len() -> usize {
    table().map(|t| t.records.len() / 5).unwrap_or(0)
}

fn lookup_prefix(key: u32) -> Option<&'static str> {
    let t = table()?;
    let n = t.records.len() / 5;
    let (mut lo, mut hi) = (0usize, n);
    while lo < hi {
        let mid = (lo + hi) / 2;
        let r = &t.records[mid * 5..mid * 5 + 5];
        let p = (u32::from(r[0]) << 16) | (u32::from(r[1]) << 8) | u32::from(r[2]);
        match p.cmp(&key) {
            std::cmp::Ordering::Equal => {
                let idx = u16::from_le_bytes([r[3], r[4]]) as usize;
                return t.names.get(idx).copied();
            }
            std::cmp::Ordering::Less => lo = mid + 1,
            std::cmp::Ordering::Greater => hi = mid,
        }
    }
    None
}

/// Encode `(prefix, name)` pairs into the `oui.bin` format (used by `examples/gen_oui.rs`).
pub fn encode_table(entries: &std::collections::BTreeMap<u32, String>) -> Vec<u8> {
    let mut names: Vec<&str> = entries.values().map(String::as_str).collect();
    names.sort_unstable();
    names.dedup();
    let index: std::collections::HashMap<&str, u16> =
        names.iter().enumerate().map(|(i, n)| (*n, i as u16)).collect();
    let mut out = MAGIC.to_vec();
    out.extend((names.len() as u32).to_le_bytes());
    for n in &names {
        out.extend(n.as_bytes());
        out.push(b'\n');
    }
    out.extend((entries.len() as u32).to_le_bytes());
    for (p, n) in entries {
        out.extend(&p.to_be_bytes()[1..4]);
        out.extend(index.get(n.as_str()).copied().unwrap_or(0).to_le_bytes());
    }
    out
}

/// Parse "aa:bb:cc:dd:ee:ff", "aa-bb-cc-dd-ee-ff", "aabb.ccdd.eeff" or macOS short form
/// "a:b:c:d:e:f" into 6 bytes.
pub fn parse_mac(s: &str) -> Option<[u8; 6]> {
    let s = s.trim();
    let hex: String;
    let parts: Vec<&str> = if s.contains(':') {
        s.split(':').collect()
    } else if s.contains('-') {
        s.split('-').collect()
    } else {
        hex = s.chars().filter(|c| *c != '.').collect();
        if hex.len() != 12 || !hex.is_ascii() {
            return None;
        }
        (0..6).map(|i| &hex[i * 2..i * 2 + 2]).collect::<Vec<_>>()
    };
    if parts.len() != 6 {
        return None;
    }
    let mut out = [0u8; 6];
    for (i, p) in parts.iter().enumerate() {
        if p.is_empty() || p.len() > 2 {
            return None;
        }
        out[i] = u8::from_str_radix(p, 16).ok()?;
    }
    Some(out)
}

/// Canonical "AA:BB:CC:DD:EE:FF".
pub fn format_mac(m: &[u8; 6]) -> String {
    m.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":")
}

/// Locally administered (randomised / "private Wi-Fi address") MAC.
pub fn is_locally_administered(m: &[u8; 6]) -> bool {
    m[0] & 0x02 != 0
}

/// Multicast / broadcast MAC (not a device).
pub fn is_multicast(m: &[u8; 6]) -> bool {
    m[0] & 0x01 != 0
}

/// Vendor for a MAC: the IEEE owner, or [`PRIVATE_ADDRESS`] for randomised MACs.
pub fn vendor_for(m: &[u8; 6]) -> Option<&'static str> {
    if is_locally_administered(m) {
        return Some(PRIVATE_ADDRESS);
    }
    lookup_prefix((u32::from(m[0]) << 16) | (u32::from(m[1]) << 8) | u32::from(m[2]))
}

const BRANDS: &[(&str, &str)] = &[
    ("apple, inc", "Apple"),
    ("apple inc", "Apple"),
    ("samsung", "Samsung"),
    ("xiaomi", "Xiaomi"),
    ("huawei", "Huawei"),
    ("honor device", "Honor"),
    ("tp-link", "TP-Link"),
    ("tp link", "TP-Link"),
    ("transsion", "Transsion (Infinix/Tecno/itel)"),
    ("tecno mobile", "Transsion (Infinix/Tecno/itel)"),
    ("infinix", "Transsion (Infinix/Tecno/itel)"),
    ("itel mobile", "Transsion (Infinix/Tecno/itel)"),
    ("oppo mobile", "Oppo"),
    ("vivo mobile", "Vivo"),
    ("realme", "realme"),
    ("oneplus", "OnePlus"),
    ("nothing technology", "Nothing"),
    ("motorola mobility", "Motorola"),
    ("hmd global", "Nokia (HMD)"),
    ("zte corporation", "ZTE"),
    ("shenzhen tenda", "Tenda"),
    ("tenda technology", "Tenda"),
    ("d-link", "D-Link"),
    ("netgear", "Netgear"),
    ("ubiquiti", "Ubiquiti"),
    ("routerboard", "MikroTik"),
    ("mikrotik", "MikroTik"),
    ("cisco", "Cisco"),
    ("google", "Google"),
    ("amazon technologies", "Amazon"),
    ("sony interactive", "Sony PlayStation"),
    ("sony", "Sony"),
    ("microsoft", "Microsoft"),
    ("nintendo", "Nintendo"),
    ("intel corporate", "Intel"),
    ("realtek", "Realtek"),
    ("liteon", "Lite-On"),
    ("lite-on", "Lite-On"),
    ("azurewave", "AzureWave"),
    ("murata", "Murata"),
    ("hon hai", "Foxconn"),
    ("lg electronics", "LG"),
    ("lg innotek", "LG"),
    ("lenovo", "Lenovo"),
    ("dell inc", "Dell"),
    ("hewlett packard", "HP"),
    ("hp inc", "HP"),
    ("asustek", "ASUS"),
    ("micro-star", "MSI"),
    ("giga-byte", "Gigabyte"),
    ("espressif", "Espressif"),
    ("tuya", "Tuya"),
    ("roku", "Roku"),
    ("tcl ", "TCL"),
    ("hisense", "Hisense"),
    ("skyworth", "Skyworth"),
    ("fiberhome", "FiberHome"),
    ("zyxel", "Zyxel"),
    ("sagemcom", "Sagemcom"),
    ("arris group", "Arris"),
    ("technicolor", "Technicolor"),
    ("meizu", "Meizu"),
    ("nubia", "Nubia"),
    ("raspberry pi", "Raspberry Pi"),
    ("vizio", "Vizio"),
    ("xbox", "Microsoft"),
    ("valve corporation", "Valve"),
    ("cloud network technology", "Foxconn"),
    ("chongqing fugui", "Foxconn"),
];

const DROP_WORDS: &[&str] = &[
    "inc", "inc.", "corp", "corp.", "corporation", "co", "co.", "co.,ltd", "co.,ltd.", "co.ltd", "ltd", "ltd.", "limited", "llc",
    "l.l.c.", "gmbh", "ag", "s.a.", "sa", "sas", "s.a.s.", "b.v.", "bv", "pty", "plc", "kk", "k.k.", "company", "technologies",
    "technology", "tech", "electronics", "electronic", "communications", "communication", "international", "industrial",
    "group", "holdings", "holding", "corporate", "co.,", "s.p.a.", "spa", "srl", "s.r.l.", "oy", "ab", "a/s", "as", "nv", "n.v.",
    "&", "and", "manufacturing", "mfg", "enterprise", "enterprises",
];

const DROP_PLACES: &[&str] = &[
    "shenzhen", "guangdong", "beijing", "shanghai", "hangzhou", "zhejiang", "jiangsu", "dongguan", "xiamen", "fujian", "wuhan",
    "chengdu", "suzhou", "qingdao", "nanjing", "tianjin", "guangzhou", "zhuhai", "foshan", "ningbo", "chongqing", "hefei",
    "sichuan", "shandong", "hunan", "hubei", "anhui",
];

fn title(word: &str) -> String {
    let letters = word.chars().filter(|c| c.is_alphabetic()).count();
    let all_caps = word.chars().filter(|c| c.is_alphabetic()).all(|c| c.is_uppercase());
    if all_caps && letters > 4 {
        let mut out = String::new();
        let mut first = true;
        for c in word.chars() {
            if c.is_alphabetic() {
                if first {
                    out.extend(c.to_uppercase());
                } else {
                    out.extend(c.to_lowercase());
                }
                first = false;
            } else {
                out.push(c);
                first = c == '-' || c == ' ';
            }
        }
        out
    } else {
        word.to_string()
    }
}

/// Short, human vendor name from an IEEE organisation name
/// ("Apple, Inc." → "Apple", "Shenzhen Tenda Technology Co.,Ltd." → "Tenda").
pub fn short_vendor_name(org: &str) -> String {
    let org = org.trim();
    let lower = org.to_ascii_lowercase();
    for (needle, short) in BRANDS {
        if lower.contains(needle) {
            return (*short).to_string();
        }
    }
    // drop parenthesised parts and everything after the first comma
    let mut s = String::new();
    let mut depth = 0;
    for c in org.chars() {
        match c {
            '(' => depth += 1,
            ')' => depth = (depth - 1).max(0),
            _ if depth == 0 => s.push(c),
            _ => {}
        }
    }
    let s = s.split(',').next().unwrap_or("").trim().to_string();
    let mut words: Vec<&str> = s.split_whitespace().collect();
    while words.len() > 1 && DROP_PLACES.contains(&words[0].to_ascii_lowercase().as_str()) {
        words.remove(0);
    }
    while words.len() > 1 && DROP_WORDS.contains(&words[words.len() - 1].to_ascii_lowercase().trim_end_matches(',')) {
        words.pop();
    }
    let words: Vec<String> = words.iter().take(3).map(|w| title(w)).collect();
    let mut name = words.join(" ");
    if name.chars().count() > 28 {
        name = name.chars().take(28).collect::<String>().trim_end().to_string();
    }
    name.trim_matches(|c: char| c == '.' || c == ',' || c.is_whitespace()).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mac_parsing() {
        assert_eq!(parse_mac("a4:2b:b0:1:2:3"), Some([0xa4, 0x2b, 0xb0, 1, 2, 3]));
        assert_eq!(parse_mac("A4-2B-B0-01-02-03"), Some([0xa4, 0x2b, 0xb0, 1, 2, 3]));
        assert_eq!(parse_mac("a42b.b001.0203"), Some([0xa4, 0x2b, 0xb0, 1, 2, 3]));
        assert_eq!(parse_mac("(incomplete)"), None);
        assert_eq!(parse_mac("a4:2b:b0:1:2"), None);
        assert_eq!(parse_mac("zz:2b:b0:1:2:3"), None);
        assert_eq!(format_mac(&[0xa4, 0x2b, 0xb0, 1, 2, 3]), "A4:2B:B0:01:02:03");
    }

    #[test]
    fn private_and_multicast() {
        let m = parse_mac("da:a1:19:00:00:01").unwrap();
        assert!(is_locally_administered(&m));
        assert_eq!(vendor_for(&m), Some(PRIVATE_ADDRESS));
        assert!(is_multicast(&parse_mac("01:00:5e:00:00:fb").unwrap()));
        assert!(is_multicast(&parse_mac("ff:ff:ff:ff:ff:ff").unwrap()));
        assert!(!is_multicast(&parse_mac("a4:2b:b0:00:00:01").unwrap()));
    }

    #[test]
    fn short_names() {
        assert_eq!(short_vendor_name("Apple, Inc."), "Apple");
        assert_eq!(short_vendor_name("SAMSUNG ELECTRO-MECHANICS(THAILAND)"), "Samsung");
        assert_eq!(short_vendor_name("Shenzhen Tenda Technology Co.,Ltd."), "Tenda");
        assert_eq!(short_vendor_name("TP-LINK TECHNOLOGIES CO.,LTD."), "TP-Link");
        assert_eq!(short_vendor_name("SHENZHEN TRANSSION HOLDINGS CO.,LTD."), "Transsion (Infinix/Tecno/itel)");
        assert_eq!(short_vendor_name("GUANGDONG OPPO MOBILE TELECOMMUNICATIONS CORP.,LTD"), "Oppo");
        assert_eq!(short_vendor_name("Katun Corporation"), "Katun");
        assert_eq!(short_vendor_name("Nokia Shanghai Bell Co., Ltd."), "Nokia Shanghai Bell");
        assert_eq!(short_vendor_name("TOSHIBA CORPORATION"), "Toshiba");
        assert_eq!(short_vendor_name("AVM Audiovisuelles Marketing und Computersysteme GmbH"), "AVM Audiovisuelles Marketing");
        assert_eq!(short_vendor_name("Shenzhen Bilian Electronic Co.,Ltd"), "Bilian");
    }

    #[test]
    fn bundled_table_lookups() {
        assert!(table_len() > 30_000, "table has {}", table_len());
        // Apple and Samsung prefixes from the IEEE registry
        assert_eq!(vendor_for(&parse_mac("00:03:93:00:00:01").unwrap()), Some("Apple"));
        assert_eq!(vendor_for(&parse_mac("00:00:F0:00:00:01").unwrap()), Some("Samsung"));
        assert_eq!(vendor_for(&parse_mac("A4:2B:B0:00:00:01").unwrap()), Some("TP-Link"));
        assert_eq!(vendor_for(&parse_mac("02:00:00:00:00:01").unwrap()), Some(PRIVATE_ADDRESS));
    }

    #[test]
    fn encode_decode_round_trip() {
        let mut m = std::collections::BTreeMap::new();
        m.insert(0x000393, "Apple".to_string());
        m.insert(0x0000F0, "Samsung".to_string());
        m.insert(0xA42BB0, "Apple".to_string());
        let bin: &'static [u8] = Box::leak(encode_table(&m).into_boxed_slice());
        let t = parse_table(bin).unwrap();
        assert_eq!(t.names, vec!["Apple", "Samsung"]);
        assert_eq!(t.records.len(), 15);
        assert!(parse_table(b"nope").is_none());
    }
}
