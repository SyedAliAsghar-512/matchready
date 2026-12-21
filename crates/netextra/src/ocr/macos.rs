//! macOS OCR with the Vision framework (`VNRecognizeTextRequest`, accurate level) and screen
//! capture with `/usr/sbin/screencapture`.

use super::parse::OcrLine;
use crate::util::{run_cmd, TempFile};
use mrtypes::AppError;
use objc2::rc::autoreleasepool;
use objc2::AllocAnyThread;
use objc2_foundation::{NSArray, NSData, NSDictionary};
use objc2_vision::{VNImageRequestHandler, VNRecognizeTextRequest, VNRequest, VNRequestTextRecognitionLevel};
use std::time::Duration;

/// System Settings page for the Screen Recording permission.
pub const SCREEN_RECORDING_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

pub(super) fn recognize(bytes: &[u8]) -> Result<Vec<OcrLine>, AppError> {
    autoreleasepool(|_| {
        let data = NSData::with_bytes(bytes);
        let options = NSDictionary::new();
        let handler = VNImageRequestHandler::initWithData_options(VNImageRequestHandler::alloc(), &data, &options);
        let request = VNRecognizeTextRequest::new();
        request.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
        // Region names are short words and the values are numbers: language correction only
        // hurts here ("52ms" -> "52 ms." etc.). The parser handles OCR slips itself.
        request.setUsesLanguageCorrection(false);
        let as_request: &VNRequest = &request;
        let requests = NSArray::from_slice(&[as_request]);
        handler
            .performRequests_error(&requests)
            .map_err(|e| AppError::new("ocr-failed", format!("Text recognition failed: {}", e.localizedDescription())))?;
        let mut lines = Vec::new();
        if let Some(results) = request.results() {
            for obs in results.iter() {
                let cands = obs.topCandidates(1);
                let Some(top) = cands.firstObject() else { continue };
                let text = top.string().to_string();
                // SAFETY: plain struct getter on a valid observation.
                let bb = unsafe { obs.boundingBox() };
                lines.push(OcrLine {
                    text,
                    x: bb.origin.x,
                    // Vision uses a bottom-left origin; convert to top-left.
                    y: 1.0 - bb.origin.y - bb.size.height,
                    w: bb.size.width,
                    h: bb.size.height,
                });
            }
        }
        lines.sort_by(|a, b| a.y.total_cmp(&b.y).then(a.x.total_cmp(&b.x)));
        Ok(lines)
    })
}

/// Capture the main display as PNG. Needs the Screen Recording permission; without it macOS
/// returns only the wallpaper, so we check first and ask (the system shows its prompt once).
pub(super) async fn capture_screen_png() -> Result<Vec<u8>, AppError> {
    // SAFETY: simple CoreGraphics queries with no arguments.
    let allowed = unsafe { CGPreflightScreenCaptureAccess() };
    if !allowed {
        // SAFETY: as above; shows the system prompt the first time only.
        unsafe { CGRequestScreenCaptureAccess() };
        return Err(AppError::new(
            "screen-permission",
            format!("Allow Screen Recording for MatchReady in System Settings > Privacy & Security, then try again ({SCREEN_RECORDING_SETTINGS_URL})."),
        ));
    }
    let tmp = TempFile::new("screen", "png")?;
    let path = tmp.path().to_string_lossy().to_string();
    let out = run_cmd("/usr/sbin/screencapture", &["-x", "-t", "png", &path], Duration::from_secs(15)).await?;
    if !out.status_ok {
        return Err(AppError::new("screen-failed", format!("screencapture failed: {}", out.stderr.trim())));
    }
    tokio::fs::read(tmp.path())
        .await
        .map_err(|e| AppError::new("screen-failed", format!("Could not read the screenshot: {e}")))
}
