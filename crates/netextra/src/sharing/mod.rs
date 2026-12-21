//! Share this PC's internet with the phone over a cable (phone USB-C Ethernet adapter → PC's
//! second Ethernet port), so the phone's game traffic can be measured.
//!
//! * Windows: one-click Internet Connection Sharing through the `HNetCfg.HNetShare` COM object
//!   in an elevated PowerShell (one UAC prompt). The previous sharing state of every
//!   connection is recorded in the returned undo token; [`sharing_stop`] disables exactly what
//!   was enabled and restores any sharing that was on before.
//! * macOS: never edits system files. Returns plain steps and opens the System Settings
//!   Internet Sharing pane (`x-apple.systempreferences:com.apple.Sharing-Settings.extension?Internet`,
//!   macOS 13+; the `Internet` anchor was checked against the Sharing extension's search terms
//!   on macOS 15).
//!
//! Nothing changes without the user's explicit click and the system's own admin prompt.

pub mod scripts;

use mrtypes::AppError;

/// System Settings URL for Internet Sharing (macOS 13+).
pub const MACOS_INTERNET_SHARING_URL: &str = "x-apple.systempreferences:com.apple.Sharing-Settings.extension?Internet";

/// Result of [`sharing_start`] (`{ ok, undoToken, steps? }`).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharingStart {
    /// Sharing is on (Windows) or the guided steps are ready (macOS).
    pub ok: bool,
    /// Pass to [`sharing_stop`] to undo (Windows only).
    pub undo_token: Option<String>,
    /// Guided steps (macOS).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<String>>,
}

fn check_name(n: &str) -> Result<(), AppError> {
    if n.trim().is_empty() || n.len() > 256 || n.chars().any(|c| c.is_control()) {
        return Err(AppError::new("bad-interface", "That network adapter name is not valid."));
    }
    Ok(())
}

/// Start sharing `from_interface` (has internet) to `to_interface` (goes to the phone).
pub async fn sharing_start(from_interface: &str, to_interface: &str) -> Result<SharingStart, AppError> {
    check_name(from_interface)?;
    check_name(to_interface)?;
    if from_interface == to_interface {
        return Err(AppError::new("bad-interface", "Choose two different adapters: one with internet, one going to the phone."));
    }
    #[cfg(windows)]
    {
        windows::start(from_interface, to_interface).await
    }
    #[cfg(target_os = "macos")]
    {
        let _ = open_macos_settings().await;
        Ok(SharingStart { ok: true, undo_token: None, steps: Some(scripts::macos_steps(from_interface, to_interface)) })
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        Err(AppError::new("unsupported", "Connection sharing is not available on this system."))
    }
}

/// Undo [`sharing_start`]. On macOS this only opens the settings pane so the user can switch
/// Internet Sharing off (see [`scripts::macos_stop_steps`]).
pub async fn sharing_stop(undo_token: &str) -> Result<(), AppError> {
    #[cfg(windows)]
    {
        let state = scripts::decode_token(undo_token)?;
        windows::stop(&state).await
    }
    #[cfg(target_os = "macos")]
    {
        let _ = undo_token;
        open_macos_settings().await
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = undo_token;
        Ok(())
    }
}

/// Open System Settings at Internet Sharing (macOS).
#[cfg(target_os = "macos")]
pub async fn open_macos_settings() -> Result<(), AppError> {
    let out = crate::util::run_cmd("/usr/bin/open", &[MACOS_INTERNET_SHARING_URL], std::time::Duration::from_secs(10)).await?;
    if out.status_ok {
        Ok(())
    } else {
        Err(AppError::new("open-failed", "Could not open System Settings. Open it from the Apple menu, then General > Sharing."))
    }
}

#[cfg(windows)]
mod windows {
    use super::scripts::{decode_result, enable_script, encode_token, launcher_wait, restore_script, IcsState};
    use super::SharingStart;
    use crate::util::{run_cmd, TempFile};
    use mrtypes::AppError;
    use std::time::Duration;

    async fn run_elevated(body: String) -> Result<String, AppError> {
        let io = |e: std::io::Error| AppError::new("sharing-failed", format!("Could not prepare: {e}"));
        let script = TempFile::new("ics", "ps1")?;
        let result = TempFile::new("ics-result", "json")?;
        let body = body.replace("__RESULT__", &crate::util::ps_quote(&result.path().to_string_lossy()));
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend(body.as_bytes());
        tokio::fs::write(script.path(), bytes).await.map_err(io)?;
        let launcher = launcher_wait(&script.path().to_string_lossy());
        let out = run_cmd("powershell.exe", &["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &launcher], Duration::from_secs(240)).await?;
        if out.code == Some(5) {
            return Err(AppError::new("admin-declined", "Sharing needs administrator approval. Nothing was changed."));
        }
        tokio::fs::read_to_string(result.path())
            .await
            .map_err(|_| AppError::new("sharing-failed", format!("Windows did not report a result. {}", out.stderr.trim())))
    }

    pub(super) async fn start(from: &str, to: &str) -> Result<SharingStart, AppError> {
        let raw = run_elevated(enable_script(from, to)).await?;
        let before = decode_result(&raw)?;
        let token = encode_token(&IcsState { public: from.to_string(), private: to.to_string(), before });
        Ok(SharingStart { ok: true, undo_token: Some(token), steps: None })
    }

    pub(super) async fn stop(state: &IcsState) -> Result<(), AppError> {
        let raw = run_elevated(restore_script(state)).await?;
        decode_result(&raw).map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_bad_names() {
        assert_eq!(sharing_start("", "Ethernet 2").await.unwrap_err().code, "bad-interface");
        assert_eq!(sharing_start("Ethernet", "Ethernet").await.unwrap_err().code, "bad-interface");
        assert_eq!(sharing_start("Eth\nernet", "Ethernet 2").await.unwrap_err().code, "bad-interface");
    }

    #[test]
    fn json_shape() {
        let s = SharingStart { ok: true, undo_token: Some("ics1.x".into()), steps: None };
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["undoToken"], "ics1.x");
        assert!(v.get("steps").is_none());
    }
}
