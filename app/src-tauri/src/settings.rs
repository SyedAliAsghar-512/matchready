//! User settings, stored as JSON in the app config folder. Mirrors `Settings` in
//! shared/contracts/types.ts. Unknown/missing fields fall back to defaults so old files
//! keep working after updates.

use mrtypes::{AppError, CheckKind, RegionId};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Notifications {
    pub spikes: bool,
    pub incidents: bool,
    pub evening_congestion: bool,
    pub weekly: bool,
    pub evidence: bool,
}

impl Default for Notifications {
    fn default() -> Self {
        Self { spikes: true, incidents: true, evening_congestion: false, weekly: true, evidence: true }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub onboarded: bool,
    pub city: Option<String>,
    pub country: String,
    pub isp_override: Option<String>,
    pub game_region: RegionId,
    /// "android" | "iphone" | "ipad" | "emulator"
    pub device: String,
    /// "wifi" | "ethernet"
    pub phone_connection: String,
    pub phone_brand: Option<String>,
    pub share_anonymous: bool,
    pub hide_ips_in_reports: bool,
    /// "dark" | "black"
    pub theme: String,
    pub reduce_motion: bool,
    pub light_mode: bool,
    pub start_with_computer: bool,
    pub minimize_to_tray: bool,
    pub default_check: CheckKind,
    pub data_saver: bool,
    pub auto_update: bool,
    pub notifications: Notifications,
    pub advanced_enabled: bool,
    pub install_id: String,
    pub calibration: HashMap<RegionId, f64>,
    pub package_mbps: Option<f64>,
    pub account_id: Option<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            onboarded: false,
            city: None,
            country: "PK".into(),
            isp_override: None,
            game_region: RegionId::Me,
            device: "android".into(),
            phone_connection: "wifi".into(),
            phone_brand: None,
            share_anonymous: true,
            hide_ips_in_reports: true,
            theme: "dark".into(),
            reduce_motion: false,
            light_mode: false,
            start_with_computer: false,
            minimize_to_tray: true,
            default_check: CheckKind::Full,
            data_saver: false,
            auto_update: true,
            notifications: Notifications::default(),
            advanced_enabled: false,
            install_id: uuid::Uuid::new_v4().to_string(),
            calibration: HashMap::new(),
            package_mbps: None,
            account_id: None,
        }
    }
}

pub struct SettingsStore {
    path: PathBuf,
    current: Settings,
}

impl SettingsStore {
    pub fn load(dir: &Path) -> Self {
        let path = dir.join("settings.json");
        let current = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice::<Settings>(&b).ok())
            .map(|mut s| {
                if s.install_id.trim().is_empty() {
                    s.install_id = uuid::Uuid::new_v4().to_string();
                }
                s
            })
            .unwrap_or_default();
        let store = Self { path, current };
        // Persist immediately so the install id stays stable.
        let _ = store.save();
        store
    }

    pub fn get(&self) -> Settings {
        self.current.clone()
    }

    /// Apply a partial JSON patch (camelCase keys) and save.
    pub fn patch(&mut self, patch: serde_json::Value) -> Result<Settings, AppError> {
        let mut value = serde_json::to_value(&self.current).map_err(|e| AppError::new("settings", e.to_string()))?;
        merge(&mut value, patch);
        let mut next: Settings = serde_json::from_value(value).map_err(|e| AppError::new("settings-invalid", e.to_string()))?;
        // The install id can only be reset by delete_my_data, never by a patch.
        next.install_id = self.current.install_id.clone();
        self.current = next;
        self.save()?;
        Ok(self.get())
    }

    pub fn reset_install_id(&mut self) -> Result<(), AppError> {
        self.current.install_id = uuid::Uuid::new_v4().to_string();
        self.current.calibration.clear();
        self.current.account_id = None;
        self.save()
    }

    fn save(&self) -> Result<(), AppError> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| AppError::new("settings-io", e.to_string()))?;
        }
        let tmp = self.path.with_extension("json.tmp");
        let bytes = serde_json::to_vec_pretty(&self.current).map_err(|e| AppError::new("settings", e.to_string()))?;
        std::fs::write(&tmp, bytes).map_err(|e| AppError::new("settings-io", e.to_string()))?;
        std::fs::rename(&tmp, &self.path).map_err(|e| AppError::new("settings-io", e.to_string()))
    }
}

fn merge(target: &mut serde_json::Value, patch: serde_json::Value) {
    match (target, patch) {
        (serde_json::Value::Object(t), serde_json::Value::Object(p)) => {
            for (k, v) in p {
                match t.get_mut(&k) {
                    Some(existing) if existing.is_object() && v.is_object() => merge(existing, v),
                    _ => {
                        t.insert(k, v);
                    }
                }
            }
        }
        (t, p) => *t = p,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patch_merges_nested_and_keeps_install_id() {
        let dir = std::env::temp_dir().join(format!("mr-settings-{}", uuid::Uuid::new_v4()));
        let mut s = SettingsStore::load(&dir);
        let id = s.get().install_id;
        let out = s
            .patch(serde_json::json!({ "city": "Lahore", "notifications": { "weekly": false }, "installId": "hacked", "gameRegion": "asia" }))
            .unwrap();
        assert_eq!(out.city.as_deref(), Some("Lahore"));
        assert!(!out.notifications.weekly);
        assert!(out.notifications.spikes);
        assert_eq!(out.install_id, id);
        assert_eq!(out.game_region, RegionId::Asia);
        // reload from disk
        let again = SettingsStore::load(&dir).get();
        assert_eq!(again.city.as_deref(), Some("Lahore"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn bad_patch_is_rejected_without_changing_state() {
        let dir = std::env::temp_dir().join(format!("mr-settings-{}", uuid::Uuid::new_v4()));
        let mut s = SettingsStore::load(&dir);
        assert!(s.patch(serde_json::json!({ "gameRegion": "mars" })).is_err());
        assert_eq!(s.get().game_region, RegionId::Me);
        let _ = std::fs::remove_dir_all(dir);
    }
}
