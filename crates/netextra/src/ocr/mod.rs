//! Read the in-game server list ("Middle East 52 ms") from a screenshot.
//!
//! * macOS: Vision `VNRecognizeTextRequest` (accurate). Screen read uses `screencapture` and
//!   needs the Screen Recording permission (error code `screen-permission` with a hint).
//! * Windows: `Windows.Media.Ocr` (user-profile languages, English fallback). Screen read
//!   uses GDI BitBlt of the primary screen, encoded to PNG.
//!
//! The parser ([`parse_lines`]) is pure and also usable for typed/pasted text ([`parse_text`]).

pub mod parse;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

pub use parse::{find_ms, match_region_label, parse_lines, parse_text, reading_from_lines, OcrLine};

use crate::util::now_iso;
use mrtypes::{AppError, GamePingReading};
use std::path::Path;

/// Largest image accepted (15 MB), same as the phone upload limit.
pub const MAX_IMAGE_BYTES: usize = 15 * 1024 * 1024;

#[cfg(target_os = "macos")]
pub use macos::SCREEN_RECORDING_SETTINGS_URL;

/// A screen read: the PNG that was captured (so the caller can crop/attach it to a report)
/// and the parsed reading.
#[derive(Debug, Clone)]
pub struct ScreenRead {
    /// PNG bytes of the captured screen.
    pub png: Vec<u8>,
    /// Parsed region pings (`source = "ocr-screen"`).
    pub reading: GamePingReading,
}

fn check_size(bytes: &[u8]) -> Result<(), AppError> {
    if bytes.is_empty() {
        return Err(AppError::new("bad-image", "The picture is empty."));
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(AppError::new("image-too-large", "The picture is larger than 15 MB."));
    }
    Ok(())
}

/// Recognise text lines in an image (PNG / JPEG / HEIC on macOS; PNG / JPEG / BMP on Windows).
pub async fn recognize_bytes(bytes: Vec<u8>) -> Result<Vec<OcrLine>, AppError> {
    check_size(&bytes)?;
    tokio::task::spawn_blocking(move || recognize_blocking(&bytes))
        .await
        .map_err(|e| AppError::new("ocr-failed", e.to_string()))?
}

/// Blocking OCR (call from a worker thread).
pub fn recognize_blocking(bytes: &[u8]) -> Result<Vec<OcrLine>, AppError> {
    check_size(bytes)?;
    #[cfg(target_os = "macos")]
    {
        macos::recognize(bytes)
    }
    #[cfg(windows)]
    {
        windows::recognize(bytes)
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        Err(AppError::new("unsupported", "Text recognition is not available on this system."))
    }
}

/// OCR an image and parse the game's region pings. `source` is one of the
/// [`GamePingReading::source`] values (`"ocr-file"`, `"ocr-phone"`, `"ocr-screen"`).
pub async fn read_image(bytes: Vec<u8>, source: &str) -> Result<GamePingReading, AppError> {
    let lines = recognize_bytes(bytes).await?;
    Ok(reading_from_lines(&lines, source, &now_iso()))
}

/// OCR an image file (`source = "ocr-file"`).
pub async fn read_image_file(path: &Path) -> Result<GamePingReading, AppError> {
    let meta = tokio::fs::metadata(path)
        .await
        .map_err(|e| AppError::new("file-not-found", format!("Could not open {}: {e}", path.display())))?;
    if meta.len() as usize > MAX_IMAGE_BYTES {
        return Err(AppError::new("image-too-large", "The picture is larger than 15 MB."));
    }
    let bytes = tokio::fs::read(path)
        .await
        .map_err(|e| AppError::new("file-not-found", format!("Could not read {}: {e}", path.display())))?;
    read_image(bytes, "ocr-file").await
}

/// OCR a base64 image (as sent by the UI's `ocr_image { base64 }`); a `data:` URL prefix is
/// accepted.
pub async fn read_image_base64(b64: &str) -> Result<GamePingReading, AppError> {
    let bytes = decode_base64(b64)?;
    read_image(bytes, "ocr-file").await
}

/// Decode standard or URL-safe base64 (padding optional, whitespace ignored, `data:` prefix ok).
pub fn decode_base64(s: &str) -> Result<Vec<u8>, AppError> {
    use base64::Engine as _;
    let s = match s.find("base64,") {
        Some(i) => &s[i + 7..],
        None => s,
    };
    let clean: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    let clean = clean.trim_end_matches('=').replace('-', "+").replace('_', "/");
    base64::engine::general_purpose::STANDARD_NO_PAD
        .decode(clean.as_bytes())
        .map_err(|_| AppError::new("bad-image", "The picture data is not valid base64."))
}

/// Capture the screen (emulator players) and read the server list from it.
pub async fn read_screen() -> Result<ScreenRead, AppError> {
    #[cfg(target_os = "macos")]
    let png = macos::capture_screen_png().await?;
    #[cfg(windows)]
    let png = tokio::task::spawn_blocking(windows::capture_screen_png)
        .await
        .map_err(|e| AppError::new("screen-failed", e.to_string()))??;
    #[cfg(not(any(target_os = "macos", windows)))]
    let png: Vec<u8> = return Err(AppError::new("unsupported", "Screen reading is not available on this system."));
    let lines = recognize_bytes(png.clone()).await?;
    Ok(ScreenRead { png, reading: reading_from_lines(&lines, "ocr-screen", &now_iso()) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_variants() {
        assert_eq!(decode_base64("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(decode_base64("aGVsbG8").unwrap(), b"hello");
        assert_eq!(decode_base64("data:image/png;base64,aGVs\nbG8=").unwrap(), b"hello");
        assert_eq!(decode_base64("-_8").unwrap(), vec![0xfb, 0xff]);
        assert!(decode_base64("***").is_err());
    }

    #[tokio::test]
    async fn rejects_empty_and_huge() {
        assert_eq!(recognize_bytes(vec![]).await.unwrap_err().code, "bad-image");
        assert_eq!(recognize_bytes(vec![0; MAX_IMAGE_BYTES + 1]).await.unwrap_err().code, "image-too-large");
    }

    /// Real OCR on a rendered server-list picture (tests/fixtures/server_list.png).
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn vision_reads_generated_server_list() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/server_list.png");
        let reading = read_image_file(&path).await.expect("ocr");
        let get = |id: mrtypes::RegionId| reading.regions.iter().find(|r| r.region_id == id).and_then(|r| r.ms);
        assert_eq!(get(mrtypes::RegionId::Me), Some(52.0), "{reading:?}");
        assert_eq!(get(mrtypes::RegionId::Asia), Some(98.0), "{reading:?}");
        assert_eq!(get(mrtypes::RegionId::Eu), Some(148.0), "{reading:?}");
        assert_eq!(get(mrtypes::RegionId::Krjp), Some(183.0), "{reading:?}");
        assert_eq!(get(mrtypes::RegionId::Na), Some(262.0), "{reading:?}");
        assert_eq!(get(mrtypes::RegionId::Sa), Some(331.0), "{reading:?}");
        assert_eq!(get(mrtypes::RegionId::Af), Some(214.0), "{reading:?}");
        assert_eq!(reading.source, "ocr-file");
    }

    /// Real OCR of single- and double-digit pings (tests/fixtures/server_list_low.png).
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn vision_reads_low_pings() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/server_list_low.png");
        let reading = read_image_file(&path).await.expect("ocr");
        let get = |id: mrtypes::RegionId| reading.regions.iter().find(|r| r.region_id == id).and_then(|r| r.ms);
        assert_eq!(get(mrtypes::RegionId::Me), Some(8.0), "{reading:?}");
        assert_eq!(get(mrtypes::RegionId::Asia), Some(14.0), "{reading:?}");
        assert_eq!(get(mrtypes::RegionId::Eu), Some(19.0), "{reading:?}");
        assert_eq!(get(mrtypes::RegionId::Krjp), Some(183.0), "{reading:?}");
    }
}
