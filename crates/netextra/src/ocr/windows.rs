//! Windows OCR with Windows.Media.Ocr and screen capture with GDI BitBlt.

use super::parse::OcrLine;
use mrtypes::AppError;
use windows::Globalization::Language;
use windows::Graphics::Imaging::{
    BitmapAlphaMode, BitmapDecoder, BitmapInterpolationMode, BitmapPixelFormat, BitmapTransform, ColorManagementMode,
    ExifOrientationMode,
};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};

fn err(e: windows_core::Error) -> AppError {
    AppError::new("ocr-failed", format!("Text recognition failed: {}", e.message()))
}

fn engine() -> Result<OcrEngine, AppError> {
    if let Ok(e) = OcrEngine::TryCreateFromUserProfileLanguages() {
        return Ok(e);
    }
    let lang = Language::CreateLanguage(&windows_core::HSTRING::from("en-US")).map_err(err)?;
    OcrEngine::TryCreateFromLanguage(&lang).map_err(|_| {
        AppError::new(
            "ocr-unavailable",
            "Windows has no text-recognition language installed. Add English in Settings > Time & language > Language.",
        )
    })
}

pub(super) fn recognize(bytes: &[u8]) -> Result<Vec<OcrLine>, AppError> {
    let stream = InMemoryRandomAccessStream::new().map_err(err)?;
    let writer = DataWriter::CreateDataWriter(&stream).map_err(err)?;
    writer.WriteBytes(bytes).map_err(err)?;
    writer.StoreAsync().map_err(err)?.join().map_err(err)?;
    writer.FlushAsync().map_err(err)?.join().map_err(err)?;
    writer.DetachStream().map_err(err)?;
    stream.Seek(0).map_err(err)?;
    let decoder = BitmapDecoder::CreateAsync(&stream)
        .map_err(err)?
        .join()
        .map_err(|_| AppError::new("bad-image", "This file is not a picture Windows can read."))?;
    let (w, h) = (decoder.PixelWidth().map_err(err)?, decoder.PixelHeight().map_err(err)?);
    if w == 0 || h == 0 {
        return Err(AppError::new("bad-image", "The picture is empty."));
    }
    let max = OcrEngine::MaxImageDimension().map_err(err)?.max(1);
    let scale = (max as f64 / w.max(h) as f64).min(1.0);
    let (sw, sh) = (((w as f64 * scale) as u32).max(1), ((h as f64 * scale) as u32).max(1));
    let transform = BitmapTransform::new().map_err(err)?;
    transform.SetScaledWidth(sw).map_err(err)?;
    transform.SetScaledHeight(sh).map_err(err)?;
    transform.SetInterpolationMode(BitmapInterpolationMode::Fant).map_err(err)?;
    let bitmap = decoder
        .GetSoftwareBitmapTransformedAsync(
            BitmapPixelFormat::Bgra8,
            BitmapAlphaMode::Premultiplied,
            &transform,
            ExifOrientationMode::RespectExifOrientation,
            ColorManagementMode::DoNotColorManage,
        )
        .map_err(err)?
        .join()
        .map_err(err)?;
    let (bw, bh) = (bitmap.PixelWidth().map_err(err)? as f64, bitmap.PixelHeight().map_err(err)? as f64);
    let result = engine()?.RecognizeAsync(&bitmap).map_err(err)?.join().map_err(err)?;
    let mut lines = Vec::new();
    for line in result.Lines().map_err(err)? {
        let text = line.Text().map_err(err)?.to_string();
        let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
        for word in line.Words().map_err(err)? {
            let r = word.BoundingRect().map_err(err)?;
            x0 = x0.min(r.X as f64);
            y0 = y0.min(r.Y as f64);
            x1 = x1.max((r.X + r.Width) as f64);
            y1 = y1.max((r.Y + r.Height) as f64);
        }
        if x0 > x1 || bw <= 0.0 || bh <= 0.0 {
            continue;
        }
        lines.push(OcrLine { text, x: x0 / bw, y: y0 / bh, w: (x1 - x0) / bw, h: (y1 - y0) / bh });
    }
    lines.sort_by(|a, b| a.y.total_cmp(&b.y).then(a.x.total_cmp(&b.x)));
    Ok(lines)
}

/// Capture the primary screen with GDI BitBlt and encode it as PNG.
pub(super) fn capture_screen_png() -> Result<Vec<u8>, AppError> {
    use windows::Win32::Graphics::Gdi::*;
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
    let fail = |what: &str| AppError::new("screen-failed", format!("Screen capture failed ({what})."));
    // SAFETY: standard GDI sequence; every object created here is released before returning.
    let bgra = unsafe {
        let w = GetSystemMetrics(SM_CXSCREEN);
        let h = GetSystemMetrics(SM_CYSCREEN);
        if w <= 0 || h <= 0 {
            return Err(fail("no screen"));
        }
        let screen = GetDC(None);
        if screen.is_invalid() {
            return Err(fail("GetDC"));
        }
        let mem = CreateCompatibleDC(Some(screen));
        let bmp = CreateCompatibleBitmap(screen, w, h);
        let old = SelectObject(mem, bmp.into());
        let blt = BitBlt(mem, 0, 0, w, h, Some(screen), 0, 0, SRCCOPY | CAPTUREBLT);
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
        let rows = GetDIBits(mem, bmp, 0, h as u32, Some(buf.as_mut_ptr().cast()), &mut info, DIB_RGB_COLORS);
        SelectObject(mem, old);
        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);
        if blt.is_err() || rows == 0 {
            return Err(fail("BitBlt"));
        }
        (w as u32, h as u32, buf)
    };
    let (w, h, mut buf) = bgra;
    for px in buf.as_chunks_mut::<4>().0 {
        px.swap(0, 2);
        px[3] = 255;
    }
    let img = image::RgbaImage::from_raw(w, h, buf).ok_or_else(|| fail("buffer"))?;
    let mut png = Vec::new();
    img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .map_err(|e| AppError::new("screen-failed", format!("PNG encode failed: {e}")))?;
    Ok(png)
}
