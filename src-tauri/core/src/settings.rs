//! Small JSON settings file in the user's app data folder (settings.json). Ported from
//! src/main/settings.ts; the same file, in the same format, so 1.x can read what v2 writes.
//!
//! One difference on purpose: keys this version does not know (added by a later 1.x) are kept
//! and written back, so going back to 1.x loses nothing.

use crate::files;
use crate::i18n::{detect_language, is_lang};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    /// "en" or "sv".
    pub language: String,
    /// The vaults this computer knows: `{ dir, owner, repo }` objects, kept as written.
    pub vaults: Vec<Value>,
    pub last_vault: Option<String>,
    /// Light, dark, or follow the operating system ("system").
    pub theme: String,
    /// The getting-started guide has been shown once.
    pub tutorial_seen: bool,
    /// Write the version and revision into SolidWorks files (Windows, needs SolidWorks).
    pub write_properties: bool,
    /// Notifications for mentions, to-dos and reviews (None: not chosen yet).
    pub notifications: Option<bool>,
    /// What to share with the team: "off", "online" or "activity" (None: not chosen yet).
    pub presence: Option<String>,
    /// Shown as away until changed back, whether the computer is in use or not.
    pub away: bool,
    /// What was shared before the person hid themself, given back when they show themself again.
    pub presence_before: Option<String>,
    /// Also offer beta versions (GitHub pre-releases) when looking for updates (1.2.8).
    pub beta_updates: bool,
    /// Which SolidWorks property gets which vault field on check-in and release (wish 13):
    /// `{ version, revision, checkedInBy }`, each a property name; empty means the default
    /// ("Version", "Revision") or, for checkedInBy, not written.
    pub property_names: Map<String, Value>,
    /// Keys of a later 1.x, written back unchanged.
    pub extra: Map<String, Value>,
}

const KNOWN: [&str; 12] = [
    "language", "vaults", "lastVault", "theme", "tutorialSeen", "writeProperties", "notifications", "presence", "away", "presenceBefore",
    "betaUpdates", "propertyNames",
];

pub fn file(user_data: &Path) -> PathBuf {
    user_data.join("settings.json")
}

pub fn is_presence_mode(v: &str) -> bool {
    v == "off" || v == "online" || v == "activity"
}

/// `loadSettings()`. `system_locale` is asked only when no language is stored.
pub fn load(user_data: &Path, system_locale: impl FnOnce() -> Option<String>) -> Settings {
    let stored: Map<String, Value> = std::fs::read_to_string(file(user_data))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default(); // first start or unreadable file: use defaults
    let s = |k: &str| stored.get(k).and_then(Value::as_str);
    let language = match s("language") {
        Some(l) if is_lang(l) => l.to_string(),
        _ => detect_language(system_locale().as_deref()).to_string(),
    };
    let vaults = stored
        .get("vaults")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter(|v| v.get("dir").map_or(false, Value::is_string)).cloned().collect())
        .unwrap_or_default();
    Settings {
        language,
        vaults,
        last_vault: s("lastVault").map(str::to_string),
        theme: match s("theme") {
            Some(t @ ("light" | "dark")) => t.to_string(),
            _ => "system".into(),
        },
        tutorial_seen: stored.get("tutorialSeen") == Some(&Value::Bool(true)),
        write_properties: stored.get("writeProperties") == Some(&Value::Bool(true)),
        notifications: stored.get("notifications").and_then(Value::as_bool),
        presence: s("presence").filter(|p| is_presence_mode(p)).map(str::to_string),
        away: stored.get("away") == Some(&Value::Bool(true)),
        presence_before: s("presenceBefore").filter(|p| is_presence_mode(p)).map(str::to_string),
        beta_updates: stored.get("betaUpdates") == Some(&Value::Bool(true)),
        property_names: clean_property_names(stored.get("propertyNames")),
        extra: stored.into_iter().filter(|(k, _)| !KNOWN.contains(&k.as_str())).collect(),
    }
}

impl Settings {
    /// The file's JSON, in 1.x's key order; unset choices are left out (`undefined` in 1.x).
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("language".into(), self.language.clone().into());
        m.insert("vaults".into(), Value::Array(self.vaults.clone()));
        if let Some(v) = &self.last_vault {
            m.insert("lastVault".into(), v.clone().into());
        }
        m.insert("theme".into(), self.theme.clone().into());
        m.insert("tutorialSeen".into(), self.tutorial_seen.into());
        m.insert("writeProperties".into(), self.write_properties.into());
        if let Some(v) = self.notifications {
            m.insert("notifications".into(), v.into());
        }
        if let Some(v) = &self.presence {
            m.insert("presence".into(), v.clone().into());
        }
        m.insert("away".into(), self.away.into());
        if let Some(v) = &self.presence_before {
            m.insert("presenceBefore".into(), v.clone().into());
        }
        m.insert("betaUpdates".into(), self.beta_updates.into());
        if !self.property_names.is_empty() {
            m.insert("propertyNames".into(), Value::Object(self.property_names.clone()));
        }
        for (k, v) in &self.extra {
            m.insert(k.clone(), v.clone());
        }
        Value::Object(m)
    }
}

/// `saveSettings()`: `JSON.stringify(settings, null, 2)`, via a .tmp file.
pub fn save(user_data: &Path, settings: &Settings) -> std::io::Result<()> {
    let text = serde_json::to_string_pretty(&settings.to_json()).unwrap_or_default();
    files::write_atomic(&file(user_data), &text)
}

/// Keeps only the known keys with a non-empty name (at most 64 characters).
pub fn clean_property_names(v: Option<&Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for k in ["version", "revision", "checkedInBy"] {
        if let Some(name) = v.and_then(|v| v.get(k)).and_then(Value::as_str).map(str::trim).filter(|n| !n.is_empty() && n.chars().count() <= 64) {
            out.insert(k.into(), name.into());
        }
    }
    out
}
