//! Windows capture: pktmon in one elevated PowerShell (single UAC prompt).

use super::winscript::{build_list, elevated_script, launcher_command};
use super::{CaptureInterface, PacketMeta};
use crate::util::{run_cmd, TempFile};
use mrtypes::AppError;
use std::time::Duration;

pub(crate) struct Platform {
    pcapng: TempFile,
    etl: TempFile,
    sentinel: TempFile,
    started: TempFile,
    done: TempFile,
    _script: TempFile,
}

impl Platform {
    pub(crate) async fn start(_iface: &str, max_secs: u64) -> Result<Platform, AppError> {
        let io = |e: std::io::Error| AppError::new("capture-failed", format!("Could not prepare the capture: {e}"));
        let pcapng = TempFile::new("cap", "pcapng")?;
        let etl = TempFile::new("cap", "etl")?;
        let sentinel = TempFile::new("cap-run", "flag")?;
        let started = TempFile::new("cap-started", "txt")?;
        let done = TempFile::new("cap-done", "txt")?;
        let script = TempFile::new("cap-script", "ps1")?;
        let s = |t: &TempFile| t.path().to_string_lossy().to_string();
        tokio::fs::write(sentinel.path(), b"run").await.map_err(io)?;
        let body = elevated_script(&s(&etl), &s(&pcapng), &s(&sentinel), &s(&started), &s(&done), max_secs);
        // UTF-8 with BOM so Windows PowerShell 5.1 reads non-ASCII paths correctly
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend(body.as_bytes());
        tokio::fs::write(script.path(), bytes).await.map_err(io)?;
        let launcher = launcher_command(&s(&script));
        let out = run_cmd("powershell.exe", &["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &launcher], Duration::from_secs(180)).await?;
        if out.code == Some(5) {
            return Err(AppError::new("admin-declined", "Packet capture needs administrator approval. Nothing was changed."));
        }
        if !out.status_ok {
            return Err(AppError::new("capture-failed", format!("Could not start the elevated capture: {}", out.stderr.trim())));
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
        loop {
            if tokio::fs::metadata(started.path()).await.is_ok() {
                break;
            }
            if let Ok(msg) = tokio::fs::read_to_string(done.path()).await {
                return Err(AppError::new(
                    "capture-failed",
                    format!("Packet Monitor (pktmon) could not start. It needs Windows 10 version 2004 or newer. {}", msg.trim()),
                ));
            }
            if tokio::time::Instant::now() >= deadline {
                let _ = tokio::fs::remove_file(sentinel.path()).await;
                return Err(AppError::new("capture-timeout", "The capture did not start in time."));
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        Ok(Platform { pcapng, etl, sentinel, started, done, _script: script })
    }

    pub(crate) async fn progress(&self) -> (u64, u64) {
        // pktmon writes ETL, which is only converted at the end.
        (0, 0)
    }

    pub(crate) async fn stop(self) -> Result<(Vec<PacketMeta>, bool), AppError> {
        let _ = tokio::fs::remove_file(self.sentinel.path()).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
        loop {
            if let Ok(msg) = tokio::fs::read_to_string(self.done.path()).await {
                if !msg.trim_start_matches('\u{feff}').starts_with("ok") {
                    return Err(AppError::new("capture-failed", format!("Packet Monitor failed: {}", msg.trim())));
                }
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(AppError::new("capture-timeout", "Packet Monitor did not finish converting the capture."));
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        let path = self.pcapng.path().to_path_buf();
        let packets = tokio::task::spawn_blocking(move || super::parse_capture_file(&path))
            .await
            .map_err(|e| AppError::new("capture-failed", e.to_string()))??;
        drop(self.etl);
        drop(self.started);
        Ok((packets, true))
    }
}

/// Interface list from the IP Helper adapters (pure part in `winscript::build_list`).
pub(crate) fn list_interfaces() -> Vec<CaptureInterface> {
    let ads = crate::winnet::adapters();
    let default_ip = crate::util::default_route_ipv4();
    build_list(
        ads.iter()
            .filter(|a| a.up && a.if_type != 24 && !a.ipv4.is_empty())
            .map(|a| (a.friendly.clone(), a.description.clone(), a.if_type, a.ipv4.clone()))
            .collect(),
        default_ip,
    )
}
