//! The window's saved choices (favorites, read marks, glass level, columns…) carried between
//! 1.x and v2. They live in the web view's localStorage, which Chromium (1.x) and WebKit or
//! WebView2 (v2) keep in different places, so 1.2.8 and later copy them to `local-data.json` in
//! the settings folder (keepLocalData in main.ts). v2 writes the same file, so going back to 1.x
//! and forward again keeps them too.
//!
//! When the window opens, v2 puts the copy into its localStorage if 1.x wrote it and v2 has not
//! taken it before (`import_script`): after the update from 1.x, and after 1.x was used again.
//! v2's own copies are never taken back: both versions write one shortly after every start, so
//! taking our own would put back an older state over later changes.

use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

/// The largest copy that is kept (as in 1.2.8).
const MAX_BYTES: usize = 4_000_000;
/// The localStorage key that remembers which copy was taken.
pub const TAKEN_KEY: &str = "minivault.localDataTaken";

pub fn file(user_data: &Path) -> PathBuf {
    user_data.join("local-data.json")
}

/// keepLocalData: only string values, at most 4 MB, written through a .tmp file.
pub fn keep(user_data: &Path, data: &Value, version: &str) -> std::io::Result<()> {
    let Some(map) = data.as_object() else { return Ok(()) };
    let clean: Map<String, Value> = map.iter().filter(|(_, v)| v.is_string()).map(|(k, v)| (k.clone(), v.clone())).collect();
    let text = serde_json::to_string_pretty(&json!({ "savedAt": crate::iso_now(), "version": version, "data": clean })).unwrap_or_default();
    if text.len() > MAX_BYTES {
        return Ok(());
    }
    std::fs::create_dir_all(user_data)?;
    let f = file(user_data);
    let tmp = f.with_extension("json.tmp");
    std::fs::write(&tmp, text)?;
    std::fs::rename(tmp, f)
}

/// The copy in the settings folder: (savedAt, version that wrote it, data). None when there is
/// none or it is unreadable.
pub fn read(user_data: &Path) -> Option<(String, String, Map<String, Value>)> {
    let text = std::fs::read_to_string(file(user_data)).ok()?;
    if text.len() > MAX_BYTES {
        return None;
    }
    let v: Value = serde_json::from_str(&text).ok()?;
    let saved = v["savedAt"].as_str()?.to_string();
    let version = v["version"].as_str().unwrap_or("").to_string();
    let data = v["data"].as_object()?.iter().filter(|(_, v)| v.is_string()).map(|(k, v)| (k.clone(), v.clone())).collect();
    Some((saved, version, data))
}

/// JavaScript run before the window's own code: puts the copy into localStorage unless this
/// copy was taken before. Empty when there is nothing to take.
pub fn import_script(user_data: &Path) -> String {
    let Some((saved, version, data)) = read(user_data) else { return String::new() };
    let from_1x = crate::update::parse_version(&version).is_some_and(|v| v[0] == 1);
    if !from_1x || data.is_empty() {
        return String::new();
    }
    // JSON is valid JavaScript; </script> cannot occur in an init script, but keep it safe anyway.
    let data = Value::Object(data).to_string().replace("</", "<\\/");
    let saved = Value::String(saved).to_string();
    format!(
        "try {{ const s = {saved}; if (localStorage.getItem('{TAKEN_KEY}') !== s) {{ const d = {data}; for (const k of Object.keys(d)) localStorage.setItem(k, d[k]); localStorage.setItem('{TAKEN_KEY}', s); }} }} catch (e) {{ console.error('local data', e); }}\n"
    )
}
