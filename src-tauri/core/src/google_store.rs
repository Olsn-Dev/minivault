//! The Google sign-in for Drive storage, kept like the GitHub one (see token_store.rs): files in
//! MiniVault's own settings folder, readable only by your user account. Ported from the file
//! formats of src/main/google-store.ts. Never the macOS Keychain or Windows Credential Manager.
//!
//! - google-session.json: the refresh token, only with "Remember me".
//! - google-access.json: the current access token (valid for one hour) and nothing else. Git LFS
//!   starts MiniVault's Drive transfer agent as a separate program, which reads it from here.
//!
//! Finding the OAuth client (google-client.json, ~/MiniVault-google) comes with Drive storage
//! in Fas 4.

use crate::files;
use crate::github::TokenSet;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

fn session_file(user_data: &Path) -> PathBuf {
    user_data.join("google-session.json")
}

pub fn access_token_file(user_data: &Path) -> PathBuf {
    user_data.join("google-access.json")
}

pub fn load_google_session(user_data: &Path) -> Option<TokenSet> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(session_file(user_data)).ok()?).ok()?;
    let refresh = v.get("refreshToken").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    Some(TokenSet {
        token: match v.get("token") {
            Some(Value::String(s)) => s.clone(),
            None | Some(Value::Null) => String::new(),
            Some(other) => other.to_string(),
        },
        refresh_token: Some(refresh.to_string()),
        expires_at: v.get("expiresAt").and_then(Value::as_f64).map(|f| f as i64),
        refresh_expires_at: None,
    })
}

/// Saves the session (with "Remember me") and always the access token for the agent.
pub fn save_google_session(user_data: &Path, t: &TokenSet, remember: bool) -> std::io::Result<()> {
    if remember {
        files::write_private(&session_file(user_data), &serde_json::to_string(t).unwrap_or_default())?;
    } else {
        files::remove(&session_file(user_data));
    }
    let mut access = serde_json::Map::new();
    access.insert("accessToken".into(), t.token.clone().into());
    if let Some(e) = t.expires_at {
        access.insert("expiresAt".into(), json!(e));
    }
    files::write_private(&access_token_file(user_data), &Value::Object(access).to_string())
}

pub fn delete_google_session(user_data: &Path, keep_refresh: bool) {
    if !keep_refresh {
        files::remove(&session_file(user_data));
    }
    files::remove(&access_token_file(user_data));
}
