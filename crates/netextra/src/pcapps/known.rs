//! Known apps that can use a lot of bandwidth, with a plain note and where to pause them.
//! We never kill or change anything; the UI links to the app's own settings.

/// A recognised app.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KnownApp {
    /// Display name.
    pub name: &'static str,
    /// One-line advice.
    pub note: &'static str,
    /// URI that opens the right settings page, when there is one.
    pub settings_hint: Option<&'static str>,
    /// Likely to download/upload a lot (flags `pc-apps-downloading`).
    pub heavy: bool,
}

const WINDOWS_UPDATE: KnownApp = KnownApp {
    name: "Windows Update",
    note: "Windows Update can download large updates in the background. Pause updates before you play.",
    settings_hint: Some("ms-settings:windowsupdate"),
    heavy: true,
};
const DELIVERY_OPT: KnownApp = KnownApp {
    name: "Delivery Optimization",
    note: "Windows may be sharing updates with other PCs over the internet. Turn off \"Allow downloads from other PCs\".",
    settings_hint: Some("ms-settings:delivery-optimization"),
    heavy: true,
};
const MAC_UPDATE: KnownApp = KnownApp {
    name: "macOS Software Update",
    note: "macOS may be downloading an update. Check Software Update before you play.",
    settings_hint: Some("x-apple.systempreferences:com.apple.Software-Update-Settings.extension"),
    heavy: true,
};
const TORRENT_NOTE: &str = "Torrents use all of your upload and download. Pause them while you play.";
const BROWSER_NOTE: &str = "Close video tabs and pause downloads in the browser while you play.";
const SYNC_NOTE: &str = "Syncing files in the background. Pause syncing from its icon while you play.";

/// (match, app). A match is an exact lower-case process name, or a prefix when it ends in '*'.
const TABLE: &[(&str, KnownApp)] = &[
    ("svc:wuauserv", WINDOWS_UPDATE),
    ("svc:usosvc", WINDOWS_UPDATE),
    ("svc:bits", WINDOWS_UPDATE),
    ("svc:dosvc", DELIVERY_OPT),
    ("wuauclt", WINDOWS_UPDATE),
    ("tiworker", WINDOWS_UPDATE),
    ("mousocoreworker", WINDOWS_UPDATE),
    ("musnotification", WINDOWS_UPDATE),
    ("softwareupdated", MAC_UPDATE),
    ("softwareupdate", MAC_UPDATE),
    ("mobileassetd", MAC_UPDATE),
    ("storedownloadd", KnownApp { name: "App Store", note: "The App Store may be downloading apps or updates.", settings_hint: None, heavy: true }),
    ("appstoreagent", KnownApp { name: "App Store", note: "The App Store may be downloading apps or updates.", settings_hint: None, heavy: true }),
    ("onedrive", KnownApp { name: "OneDrive", note: SYNC_NOTE, settings_hint: None, heavy: true }),
    ("filecoordinationd", KnownApp { name: "iCloud Drive", note: SYNC_NOTE, settings_hint: None, heavy: false }),
    ("bird", KnownApp { name: "iCloud Drive", note: SYNC_NOTE, settings_hint: None, heavy: true }),
    ("cloudd", KnownApp { name: "iCloud", note: SYNC_NOTE, settings_hint: None, heavy: true }),
    ("icloud*", KnownApp { name: "iCloud", note: SYNC_NOTE, settings_hint: None, heavy: true }),
    ("photolibraryd", KnownApp { name: "iCloud Photos", note: "iCloud Photos may be uploading pictures. Pause it in the Photos app.", settings_hint: None, heavy: true }),
    ("dropbox*", KnownApp { name: "Dropbox", note: SYNC_NOTE, settings_hint: None, heavy: true }),
    ("googledrivefs", KnownApp { name: "Google Drive", note: SYNC_NOTE, settings_hint: None, heavy: true }),
    ("google drive*", KnownApp { name: "Google Drive", note: SYNC_NOTE, settings_hint: None, heavy: true }),
    ("steam", KnownApp { name: "Steam", note: "Steam may be downloading game updates. Pause them in Steam > Downloads.", settings_hint: Some("steam://open/downloads"), heavy: true }),
    ("steamwebhelper", KnownApp { name: "Steam", note: "Steam may be downloading game updates. Pause them in Steam > Downloads.", settings_hint: Some("steam://open/downloads"), heavy: true }),
    ("steamservice", KnownApp { name: "Steam", note: "Steam may be downloading game updates. Pause them in Steam > Downloads.", settings_hint: Some("steam://open/downloads"), heavy: true }),
    ("steam_osx", KnownApp { name: "Steam", note: "Steam may be downloading game updates. Pause them in Steam > Downloads.", settings_hint: Some("steam://open/downloads"), heavy: true }),
    ("epicgameslauncher", KnownApp { name: "Epic Games Launcher", note: "The Epic launcher may be downloading games. Pause them in its Downloads page.", settings_hint: None, heavy: true }),
    ("epicwebhelper", KnownApp { name: "Epic Games Launcher", note: "The Epic launcher may be downloading games. Pause them in its Downloads page.", settings_hint: None, heavy: true }),
    ("battle.net*", KnownApp { name: "Battle.net", note: "Battle.net may be downloading game updates. Pause them in the launcher.", settings_hint: None, heavy: true }),
    ("eadesktop", KnownApp { name: "EA app", note: "The EA app may be downloading games. Pause them in the app.", settings_hint: None, heavy: true }),
    ("riotclientservices", KnownApp { name: "Riot Client", note: "The Riot Client may be patching a game.", settings_hint: None, heavy: true }),
    ("ubisoftconnect", KnownApp { name: "Ubisoft Connect", note: "Ubisoft Connect may be downloading games.", settings_hint: None, heavy: true }),
    ("gamingservices", KnownApp { name: "Xbox app", note: "The Xbox app may be installing or updating games.", settings_hint: None, heavy: true }),
    ("idman", KnownApp { name: "Internet Download Manager", note: "IDM downloads use the whole connection. Pause downloads while you play.", settings_hint: None, heavy: true }),
    ("qbittorrent", KnownApp { name: "qBittorrent", note: TORRENT_NOTE, settings_hint: None, heavy: true }),
    ("utorrent*", KnownApp { name: "uTorrent", note: TORRENT_NOTE, settings_hint: None, heavy: true }),
    ("bittorrent*", KnownApp { name: "BitTorrent", note: TORRENT_NOTE, settings_hint: None, heavy: true }),
    ("transmission*", KnownApp { name: "Transmission", note: TORRENT_NOTE, settings_hint: None, heavy: true }),
    ("deluge*", KnownApp { name: "Deluge", note: TORRENT_NOTE, settings_hint: None, heavy: true }),
    ("tixati", KnownApp { name: "Tixati", note: TORRENT_NOTE, settings_hint: None, heavy: true }),
    ("biglybt", KnownApp { name: "BiglyBT", note: TORRENT_NOTE, settings_hint: None, heavy: true }),
    ("frostwire", KnownApp { name: "FrostWire", note: TORRENT_NOTE, settings_hint: None, heavy: true }),
    ("chrome", KnownApp { name: "Google Chrome", note: BROWSER_NOTE, settings_hint: None, heavy: false }),
    ("google chrome*", KnownApp { name: "Google Chrome", note: BROWSER_NOTE, settings_hint: None, heavy: false }),
    ("msedge*", KnownApp { name: "Microsoft Edge", note: BROWSER_NOTE, settings_hint: None, heavy: false }),
    ("microsoft edge*", KnownApp { name: "Microsoft Edge", note: BROWSER_NOTE, settings_hint: None, heavy: false }),
    ("firefox*", KnownApp { name: "Firefox", note: BROWSER_NOTE, settings_hint: None, heavy: false }),
    ("brave*", KnownApp { name: "Brave", note: BROWSER_NOTE, settings_hint: None, heavy: false }),
    ("opera*", KnownApp { name: "Opera", note: BROWSER_NOTE, settings_hint: None, heavy: false }),
    ("safari", KnownApp { name: "Safari", note: BROWSER_NOTE, settings_hint: None, heavy: false }),
    ("com.apple.webkit.networking", KnownApp { name: "Safari", note: BROWSER_NOTE, settings_hint: None, heavy: false }),
    ("zoom*", KnownApp { name: "Zoom", note: "Video calls use upload bandwidth. Finish the call before you play.", settings_hint: None, heavy: false }),
    ("ms-teams", KnownApp { name: "Microsoft Teams", note: "Video calls use upload bandwidth. Finish the call before you play.", settings_hint: None, heavy: false }),
    ("teams", KnownApp { name: "Microsoft Teams", note: "Video calls use upload bandwidth. Finish the call before you play.", settings_hint: None, heavy: false }),
    ("microsoft teams*", KnownApp { name: "Microsoft Teams", note: "Video calls use upload bandwidth. Finish the call before you play.", settings_hint: None, heavy: false }),
    ("obs64", KnownApp { name: "OBS Studio", note: "Streaming uploads a lot. Stop the stream before testing.", settings_hint: None, heavy: true }),
    ("obs", KnownApp { name: "OBS Studio", note: "Streaming uploads a lot. Stop the stream before testing.", settings_hint: None, heavy: true }),
];

/// Normalise a process name: lower case, no ".exe", no path.
pub fn normalize(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name).trim();
    let lower = base.to_ascii_lowercase();
    lower.strip_suffix(".exe").unwrap_or(&lower).to_string()
}

/// Recognise a process (or `svc:<service>` for Windows services inside svchost).
pub fn classify(name: &str) -> Option<KnownApp> {
    let n = if name.starts_with("svc:") { name.to_ascii_lowercase() } else { normalize(name) };
    TABLE.iter().find_map(|(pat, app)| {
        let hit = match pat.strip_suffix('*') {
            Some(prefix) => n.starts_with(prefix),
            None => n == *pat,
        };
        hit.then_some(*app)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert_eq!(normalize("C:\\Program Files\\Steam\\steam.exe"), "steam");
        assert_eq!(normalize("/Applications/Zoom.app/Contents/MacOS/zoom.us"), "zoom.us");
        assert_eq!(normalize("OneDrive.exe"), "onedrive");
    }

    #[test]
    fn classify_known() {
        assert_eq!(classify("svc:wuauserv").unwrap().settings_hint, Some("ms-settings:windowsupdate"));
        assert_eq!(classify("svc:DoSvc").unwrap().settings_hint, Some("ms-settings:delivery-optimization"));
        assert_eq!(classify("steamwebhelper.exe").unwrap().name, "Steam");
        assert_eq!(classify("Google Chrome Helper (Renderer)").unwrap().name, "Google Chrome");
        assert_eq!(classify("msedgewebview2.exe").unwrap().name, "Microsoft Edge");
        assert_eq!(classify("qbittorrent.exe").unwrap().note, TORRENT_NOTE);
        assert!(classify("qbittorrent.exe").unwrap().heavy);
        assert_eq!(classify("IDMan.exe").unwrap().name, "Internet Download Manager");
        assert_eq!(classify("softwareupdated").unwrap().name, "macOS Software Update");
        assert_eq!(classify("Dropbox").unwrap().name, "Dropbox");
        assert!(classify("explorer.exe").is_none());
        assert!(classify("svc:spooler").is_none());
    }
}
