//! Keeps the GitHub sign-in between app starts, without the macOS Keychain or Windows
//! Credential Manager. Ported from src/main/token-store.ts: the same session.json.
//!
//! - "Remember me" on: the tokens are stored in MiniVault's own settings folder, readable only by
//!   your user account (file mode 0600 on macOS; on Windows the AppData folder is private to
//!   your account).
//! - "Remember me" off: the tokens are kept in memory only; you sign in again at the next start.
//!
//! The token reaches only the repositories you chose for MiniVault on GitHub, and expires after
//! 8 hours; the refresh token (valid for 6 months) renews it. Signing out deletes the file.

use crate::files;
use crate::github::TokenSet;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

/// Marks sessions of the GitHub App (0.3.0 and later); older files hold an OAuth app token.
const KIND: &str = "github-app";

#[derive(Clone, Debug, PartialEq)]
pub enum StoredSession {
    Session(TokenSet),
    /// A token of the old OAuth app: dropped, the user signs in again.
    OldSignIn,
    None,
}

pub fn file(user_data: &Path) -> PathBuf {
    user_data.join("session.json")
}

/// Files written by earlier versions (0.1.0). Removed without being read.
fn legacy(user_data: &Path) -> [PathBuf; 2] {
    [user_data.join("token.bin"), user_data.join("token.dev.txt")]
}

/// A millisecond time as JSON has it (1.x writes whole numbers; a fraction is cut off).
fn num(v: Option<&Value>) -> Option<i64> {
    v.and_then(Value::as_f64).map(|f| f as i64)
}

pub fn load_session(user_data: &Path) -> StoredSession {
    for f in legacy(user_data) {
        files::remove(&f);
    }
    let Some(data) = std::fs::read_to_string(file(user_data))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.as_object().cloned())
    else {
        return StoredSession::None;
    };
    let Some(token) = data.get("token").and_then(Value::as_str).filter(|t| !t.is_empty()) else {
        return StoredSession::None;
    };
    // A token of the old OAuth app reaches every repository. Drop it, so the user signs in
    // again and chooses which repositories MiniVault may use.
    if data.get("kind").and_then(Value::as_str) != Some(KIND) {
        delete_token(user_data);
        return StoredSession::OldSignIn;
    }
    StoredSession::Session(TokenSet {
        token: token.to_string(),
        refresh_token: data.get("refreshToken").and_then(Value::as_str).map(str::to_string),
        expires_at: num(data.get("expiresAt")),
        refresh_expires_at: num(data.get("refreshExpiresAt")),
    })
}

/// `JSON.stringify({ kind: KIND, ...tokens })`.
pub fn session_json(tokens: &TokenSet) -> String {
    let mut m = Map::new();
    m.insert("kind".into(), KIND.into());
    if let Value::Object(t) = serde_json::to_value(tokens).unwrap_or_default() {
        m.extend(t);
    }
    Value::Object(m).to_string()
}

pub fn save_session(user_data: &Path, tokens: &TokenSet, remember: bool) -> std::io::Result<()> {
    if !remember {
        delete_token(user_data);
        return Ok(());
    }
    files::write_private(&file(user_data), &session_json(tokens))
}

pub fn delete_token(user_data: &Path) {
    files::remove(&file(user_data));
}
