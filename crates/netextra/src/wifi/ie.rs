//! Pure parser for 802.11 information elements (beacon / probe-response IEs).
//! Used on both platforms to get channel width (HT / VHT / HE operation) and security
//! (RSN / WPA cipher suites).

use mrtypes::Band;

const CIPHER_WEP40: u8 = 1;
const CIPHER_TKIP: u8 = 2;
const CIPHER_CCMP: u8 = 4;
const CIPHER_WEP104: u8 = 5;
const AKM_8021X: u8 = 1;
const AKM_PSK: u8 = 2;
const AKM_8021X_SHA256: u8 = 5;
const AKM_PSK_SHA256: u8 = 6;
const AKM_SAE: u8 = 8;
const AKM_SUITE_B: u8 = 11;
const AKM_SUITE_B_192: u8 = 12;
const AKM_OWE: u8 = 18;
const AKM_SAE_EXT: u8 = 24;

/// Facts pulled from an IE blob.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct IeInfo {
    /// Raw SSID bytes (IE 0).
    pub ssid: Option<Vec<u8>>,
    /// HT secondary channel offset: 1 = above, -1 = below, 0 = none.
    pub ht_secondary: i8,
    /// HT "STA channel width" bit (any width allowed).
    pub ht_any_width: bool,
    /// An HT Operation element was present.
    pub has_ht: bool,
    /// VHT operation channel width field (0 = 20/40, 1 = 80/160/80+80, 2 = 160, 3 = 80+80).
    pub vht_width: Option<u8>,
    /// VHT channel centre frequency segment 0.
    pub vht_ccfs0: u8,
    /// VHT channel centre frequency segment 1.
    pub vht_ccfs1: u8,
    /// HE 6 GHz operation width field (0 = 20, 1 = 40, 2 = 80, 3 = 160 / 80+80).
    pub he_6ghz_width: Option<u8>,
    /// An HE Operation element was present.
    pub has_he: bool,
    /// RSN pairwise cipher suite types (00-0F-AC:x).
    pub rsn_pairwise: Vec<u8>,
    /// RSN AKM suite types (00-0F-AC:x).
    pub rsn_akm: Vec<u8>,
    /// An RSN (WPA2/WPA3) element was present.
    pub has_rsn: bool,
    /// WPA (vendor IE) pairwise cipher suite types.
    pub wpa_pairwise: Vec<u8>,
    /// A WPA1 vendor element was present.
    pub has_wpa: bool,
}

/// Parse a raw IE buffer (sequence of `id, len, data`). Truncated trailing elements are ignored.
pub fn parse_ies(data: &[u8]) -> IeInfo {
    let mut out = IeInfo::default();
    let mut i = 0usize;
    while i + 2 <= data.len() {
        let id = data[i];
        let len = data[i + 1] as usize;
        let start = i + 2;
        let end = start + len;
        if end > data.len() {
            break;
        }
        let body = &data[start..end];
        match id {
            0 => out.ssid = Some(body.to_vec()),
            48 => {
                out.has_rsn = true;
                parse_rsn(body, &mut out);
            }
            61 if body.len() >= 2 => {
                out.has_ht = true;
                let info = body[1];
                out.ht_secondary = match info & 0x03 {
                    1 => 1,
                    3 => -1,
                    _ => 0,
                };
                out.ht_any_width = info & 0x04 != 0;
            }
            192 if body.len() >= 3 => {
                out.vht_width = Some(body[0]);
                out.vht_ccfs0 = body[1];
                out.vht_ccfs1 = body[2];
            }
            221 if body.len() >= 4 && body[0..4] == [0x00, 0x50, 0xF2, 0x01] => {
                out.has_wpa = true;
                parse_wpa(&body[4..], &mut out);
            }
            255 if !body.is_empty() && body[0] == 36 => {
                out.has_he = true;
                parse_he_operation(&body[1..], &mut out);
            }
            _ => {}
        }
        i = end;
    }
    out
}

fn read_suites(body: &[u8], pos: &mut usize, oui: [u8; 3]) -> Option<Vec<u8>> {
    if *pos + 2 > body.len() {
        return None;
    }
    let count = u16::from_le_bytes([body[*pos], body[*pos + 1]]) as usize;
    *pos += 2;
    let mut v = Vec::new();
    for _ in 0..count {
        if *pos + 4 > body.len() {
            return Some(v);
        }
        if body[*pos..*pos + 3] == oui {
            v.push(body[*pos + 3]);
        }
        *pos += 4;
    }
    Some(v)
}

fn parse_rsn(body: &[u8], out: &mut IeInfo) {
    // version(2) group(4) pairwise_count(2) pairwise(4n) akm_count(2) akm(4n) ...
    let mut pos = 2 + 4;
    if body.len() < pos {
        return;
    }
    if let Some(p) = read_suites(body, &mut pos, [0x00, 0x0F, 0xAC]) {
        out.rsn_pairwise = p;
    }
    if let Some(a) = read_suites(body, &mut pos, [0x00, 0x0F, 0xAC]) {
        out.rsn_akm = a;
    }
}

fn parse_wpa(body: &[u8], out: &mut IeInfo) {
    let mut pos = 2 + 4;
    if body.len() < pos {
        return;
    }
    if let Some(p) = read_suites(body, &mut pos, [0x00, 0x50, 0xF2]) {
        out.wpa_pairwise = p;
    }
}

fn parse_he_operation(body: &[u8], out: &mut IeInfo) {
    // HE Operation Parameters (3) | BSS Color (1) | Basic HE-MCS (2) | [VHT op info (3)] |
    // [Max co-hosted BSSID (1)] | [6 GHz op info (5)]
    if body.len() < 6 {
        return;
    }
    let params = u32::from_le_bytes([body[0], body[1], body[2], 0]);
    let vht_present = params & (1 << 14) != 0;
    let cohosted = params & (1 << 15) != 0;
    let six_present = params & (1 << 17) != 0;
    let mut pos = 6;
    if vht_present {
        pos += 3;
    }
    if cohosted {
        pos += 1;
    }
    if six_present && pos + 5 <= body.len() {
        // primary channel, control, ccfs0, ccfs1, min rate
        let control = body[pos + 1];
        out.he_6ghz_width = Some(control & 0x03);
    }
}

impl IeInfo {
    /// Channel width in MHz for a network on `band`, when the IEs say so.
    pub fn width_mhz(&self, band: Band) -> Option<u32> {
        match band {
            Band::B6 => self.he_6ghz_width.map(|w| match w {
                0 => 20,
                1 => 40,
                2 => 80,
                _ => 160,
            }),
            Band::B5 => {
                if let Some(w) = self.vht_width {
                    match w {
                        1 => {
                            if self.vht_ccfs1 != 0 && self.vht_ccfs0.abs_diff(self.vht_ccfs1) == 8 {
                                return Some(160);
                            }
                            return Some(80);
                        }
                        2 => return Some(160),
                        3 => return Some(80),
                        _ => {}
                    }
                }
                self.ht_width()
            }
            Band::B2_4 => self.ht_width(),
        }
    }

    fn ht_width(&self) -> Option<u32> {
        if !self.has_ht {
            return None;
        }
        Some(if self.ht_secondary != 0 && self.ht_any_width { 40 } else { 20 })
    }

    /// Plain security label: "WPA3", "WPA2/WPA3", "WPA2-AES", "WPA2-TKIP", "WPA-TKIP",
    /// "WPA-AES", "WPA2-Enterprise", "WPA3-Enterprise", "OWE", "WEP", "Open".
    /// `privacy` is the capability-info privacy bit (0x0010) when known.
    pub fn security_label(&self, privacy: Option<bool>) -> String {
        if self.has_rsn {
            let akm = &self.rsn_akm;
            let sae = akm.contains(&AKM_SAE) || akm.contains(&AKM_SAE_EXT);
            let psk = akm.contains(&AKM_PSK) || akm.contains(&AKM_PSK_SHA256);
            let ent = akm.contains(&AKM_8021X) || akm.contains(&AKM_8021X_SHA256);
            let suite_b = akm.contains(&AKM_SUITE_B) || akm.contains(&AKM_SUITE_B_192);
            if akm.contains(&AKM_OWE) {
                return "OWE".into();
            }
            if suite_b {
                return "WPA3-Enterprise".into();
            }
            if ent {
                return "WPA2-Enterprise".into();
            }
            if sae && psk {
                return "WPA2/WPA3".into();
            }
            if sae {
                return "WPA3".into();
            }
            let tkip_only = !self.rsn_pairwise.is_empty()
                && self.rsn_pairwise.iter().all(|&c| c == CIPHER_TKIP);
            return if tkip_only { "WPA2-TKIP".into() } else { "WPA2-AES".into() };
        }
        if self.has_wpa {
            let has_ccmp = self.wpa_pairwise.contains(&CIPHER_CCMP);
            return if has_ccmp { "WPA-AES".into() } else { "WPA-TKIP".into() };
        }
        match privacy {
            Some(true) => "WEP".into(),
            Some(false) => "Open".into(),
            None => {
                if self.rsn_pairwise.iter().any(|&c| c == CIPHER_WEP40 || c == CIPHER_WEP104) {
                    "WEP".into()
                } else {
                    "Open".into()
                }
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub fn rsn(pairwise: &[u8], akm: &[u8]) -> Vec<u8> {
        let mut b = vec![1, 0, 0x00, 0x0F, 0xAC, 4];
        b.extend((pairwise.len() as u16).to_le_bytes());
        for p in pairwise {
            b.extend([0x00, 0x0F, 0xAC, *p]);
        }
        b.extend((akm.len() as u16).to_le_bytes());
        for a in akm {
            b.extend([0x00, 0x0F, 0xAC, *a]);
        }
        b.extend([0, 0]);
        let mut ie = vec![48, b.len() as u8];
        ie.extend(b);
        ie
    }

    fn ht(sec: u8, any: bool) -> Vec<u8> {
        let mut body = vec![0u8; 22];
        body[0] = 6;
        body[1] = sec | if any { 0x04 } else { 0 };
        let mut ie = vec![61, 22];
        ie.extend(body);
        ie
    }

    fn vht(w: u8, c0: u8, c1: u8) -> Vec<u8> {
        vec![192, 5, w, c0, c1, 0, 0]
    }

    #[test]
    fn ssid_and_rsn_wpa3_transition() {
        let mut ies = vec![0, 4, b'h', b'o', b'm', b'e'];
        ies.extend(rsn(&[CIPHER_CCMP], &[AKM_PSK, AKM_SAE]));
        let i = parse_ies(&ies);
        assert_eq!(i.ssid.as_deref(), Some(&b"home"[..]));
        assert_eq!(i.security_label(Some(true)), "WPA2/WPA3");
    }

    #[test]
    fn security_variants() {
        assert_eq!(parse_ies(&rsn(&[CIPHER_CCMP], &[AKM_PSK])).security_label(None), "WPA2-AES");
        assert_eq!(parse_ies(&rsn(&[CIPHER_TKIP], &[AKM_PSK])).security_label(None), "WPA2-TKIP");
        assert_eq!(parse_ies(&rsn(&[CIPHER_TKIP, CIPHER_CCMP], &[AKM_PSK])).security_label(None), "WPA2-AES");
        assert_eq!(parse_ies(&rsn(&[CIPHER_CCMP], &[AKM_SAE])).security_label(None), "WPA3");
        assert_eq!(parse_ies(&rsn(&[CIPHER_CCMP], &[AKM_8021X])).security_label(None), "WPA2-Enterprise");
        assert_eq!(parse_ies(&rsn(&[CIPHER_CCMP], &[AKM_OWE])).security_label(None), "OWE");
        let wpa = vec![221, 22, 0x00, 0x50, 0xF2, 0x01, 1, 0, 0x00, 0x50, 0xF2, 2, 1, 0, 0x00, 0x50, 0xF2, 2, 1, 0, 0x00, 0x50, 0xF2, 2];
        assert_eq!(parse_ies(&wpa).security_label(Some(true)), "WPA-TKIP");
        assert_eq!(parse_ies(&[]).security_label(Some(true)), "WEP");
        assert_eq!(parse_ies(&[]).security_label(Some(false)), "Open");
    }

    #[test]
    fn widths() {
        assert_eq!(parse_ies(&ht(1, true)).width_mhz(Band::B2_4), Some(40));
        assert_eq!(parse_ies(&ht(1, false)).width_mhz(Band::B2_4), Some(20));
        assert_eq!(parse_ies(&ht(0, true)).width_mhz(Band::B2_4), Some(20));
        let mut ies = ht(1, true);
        ies.extend(vht(1, 42, 0));
        assert_eq!(parse_ies(&ies).width_mhz(Band::B5), Some(80));
        let mut ies = ht(1, true);
        ies.extend(vht(1, 42, 50));
        assert_eq!(parse_ies(&ies).width_mhz(Band::B5), Some(160));
        let mut ies = ht(3, true);
        ies.extend(vht(0, 0, 0));
        assert_eq!(parse_ies(&ies).width_mhz(Band::B5), Some(40));
        assert_eq!(parse_ies(&[]).width_mhz(Band::B5), None);
        // HE operation with 6 GHz info (bit 17), 80 MHz
        let params: u32 = 1 << 17;
        let p = params.to_le_bytes();
        let he = vec![255, 1 + 6 + 5, 36, p[0], p[1], p[2], 0, 0, 0, 37, 2, 39, 0, 0];
        assert_eq!(parse_ies(&he).width_mhz(Band::B6), Some(80));
    }

    #[test]
    fn truncated_is_safe() {
        let ies = vec![0, 10, 1, 2];
        let i = parse_ies(&ies);
        assert!(i.ssid.is_none());
        let bad_rsn = vec![48, 3, 1, 0, 0];
        let i = parse_ies(&bad_rsn);
        assert!(i.has_rsn);
        assert_eq!(i.security_label(None), "WPA2-AES");
    }
}
