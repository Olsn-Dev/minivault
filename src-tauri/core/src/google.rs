//! Google sign-in for vaults that keep their files in Google Drive. Ported from
//! src/core/google.ts and the client-file part of src/main/google-store.ts.
//!
//! OAuth device flow, like the GitHub sign-in: MiniVault shows a code, the person approves it at
//! google.com/device. Only the drive.file scope is asked for. Google's token endpoint wants the
//! client secret even for this kind of client; it is never in this repository: development reads
//! it from the client file the developer downloaded (never shown or copied anywhere by MiniVault).

use crate::drive::DRIVE_SCOPE;
use crate::error::Error;
use crate::github::{DeviceCode, TokenSet};
use crate::token_keeper::{RefreshError, Refresher};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GoogleErrorCode {
    NotConfigured,
    Expired,
    Denied,
    Unauthorized,
    Network,
    Unknown,
}

impl GoogleErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotConfigured => "notConfigured",
            Self::Expired => "expired",
            Self::Denied => "denied",
            Self::Unauthorized => "unauthorized",
            Self::Network => "network",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Clone, Debug)]
pub struct GoogleError {
    pub code: GoogleErrorCode,
    pub message: String,
}

impl GoogleError {
    fn new(code: GoogleErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

impl From<GoogleError> for Error {
    fn from(e: GoogleError) -> Self {
        let mut params = Map::new();
        params.insert("details".into(), json!(e.message));
        Error::App { key: format!("google.err.{}", e.code.as_str()), params }
    }
}

type GRes<T> = Result<T, GoogleError>;

pub struct GoogleAuth {
    pub oauth_url: String,
    pub client_id: String,
    /// Put together only when a request needs it.
    secret: Box<dyn Fn() -> Option<String> + Send + Sync>,
    agent: ureq::Agent,
}

impl GoogleAuth {
    pub fn new(oauth_url: &str, client_id: &str, secret: Box<dyn Fn() -> Option<String> + Send + Sync>) -> Self {
        let agent = ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(20))).http_status_as_error(false).build().into();
        Self { oauth_url: oauth_url.trim_end_matches('/').to_string(), client_id: client_id.to_string(), secret, agent }
    }

    pub fn configured(&self) -> bool {
        !self.client_id.is_empty() && (self.secret)().is_some_and(|s| !s.is_empty())
    }

    fn credentials(&self) -> GRes<(String, String)> {
        match (self.client_id.is_empty(), (self.secret)().filter(|s| !s.is_empty())) {
            (false, Some(s)) => Ok((self.client_id.clone(), s)),
            _ => Err(GoogleError::new(GoogleErrorCode::NotConfigured, "No Google OAuth client configured on this computer.")),
        }
    }

    fn form(&self, path: &str, params: &[(&str, &str)]) -> GRes<Value> {
        let mut res = self
            .agent
            .post(format!("{}{path}", self.oauth_url))
            .header("Accept", "application/json")
            .send_form(params.iter().copied())
            .map_err(|e| GoogleError::new(GoogleErrorCode::Network, format!("Could not reach Google: {e}")))?;
        let status = res.status().as_u16();
        let text = res.body_mut().read_to_string().unwrap_or_default();
        serde_json::from_str::<Value>(&text).ok().filter(Value::is_object).ok_or_else(|| {
            GoogleError::new(if status >= 500 { GoogleErrorCode::Network } else { GoogleErrorCode::Unknown }, format!("Unexpected answer from Google (HTTP {status})."))
        })
    }

    pub fn request_device_code(&self) -> GRes<DeviceCode> {
        if !self.configured() {
            return Err(GoogleError::new(GoogleErrorCode::NotConfigured, "No Google OAuth client configured on this computer."));
        }
        let b = self.form("/device/code", &[("client_id", &self.client_id), ("scope", DRIVE_SCOPE)])?;
        let Some(device_code) = b["device_code"].as_str() else {
            return Err(GoogleError::new(GoogleErrorCode::Unknown, describe(&b, "Unexpected answer from Google.")));
        };
        let uri = b["verification_url"].as_str().or(b["verification_uri"].as_str()).unwrap_or("");
        Ok(DeviceCode {
            device_code: device_code.into(),
            user_code: text_of(&b["user_code"]),
            verification_uri: uri.into(),
            interval: b["interval"].as_u64().unwrap_or(5),
            expires_in: b["expires_in"].as_u64().unwrap_or(1800),
        })
    }

    /// Polls until the person has approved the code. `sleep` returns false when cancelled.
    pub fn poll_for_token(&self, code: &DeviceCode, sleep: &mut dyn FnMut(Duration) -> bool) -> GRes<TokenSet> {
        let mut interval = code.interval;
        let deadline = crate::now_ms() + code.expires_in as i64 * 1000;
        while crate::now_ms() < deadline {
            if !sleep(Duration::from_secs(interval)) {
                return Err(GoogleError::new(GoogleErrorCode::Unknown, "cancelled"));
            }
            let (id, secret) = self.credentials()?;
            let b = self.form(
                "/token",
                &[("client_id", &id), ("client_secret", &secret), ("device_code", &code.device_code), ("grant_type", "urn:ietf:params:oauth:grant-type:device_code")],
            )?;
            if b["access_token"].is_string() {
                return Ok(token_set(&b));
            }
            match b["error"].as_str() {
                Some("authorization_pending") => continue,
                Some("slow_down") => interval += 5,
                Some("expired_token") => return Err(GoogleError::new(GoogleErrorCode::Expired, "The code expired.")),
                Some("access_denied") => return Err(GoogleError::new(GoogleErrorCode::Denied, "Sign-in was cancelled.")),
                _ => return Err(GoogleError::new(GoogleErrorCode::Unknown, describe(&b, "Unknown error"))),
            }
        }
        Err(GoogleError::new(GoogleErrorCode::Expired, "The code expired."))
    }

    /// A new access token from the refresh token (Google keeps the refresh token, so it is carried over).
    pub fn refresh_token(&self, refresh: &str) -> GRes<TokenSet> {
        let (id, secret) = self.credentials()?;
        let b = self.form("/token", &[("client_id", &id), ("client_secret", &secret), ("grant_type", "refresh_token"), ("refresh_token", refresh)])?;
        if b["access_token"].is_string() {
            let mut t = token_set(&b);
            if t.refresh_token.is_none() {
                t.refresh_token = Some(refresh.to_string());
            }
            return Ok(t);
        }
        if matches!(b["error"].as_str(), Some("invalid_grant" | "unauthorized_client" | "invalid_client")) {
            return Err(GoogleError::new(GoogleErrorCode::Unauthorized, describe(&b, "")));
        }
        Err(GoogleError::new(GoogleErrorCode::Unknown, describe(&b, "Unknown error")))
    }
}

impl Refresher for GoogleAuth {
    fn refresh(&self, refresh_token: &str) -> Result<TokenSet, RefreshError> {
        self.refresh_token(refresh_token).map_err(|e| if e.code == GoogleErrorCode::Unauthorized { RefreshError::Unauthorized } else { RefreshError::Other(e.message) })
    }
}

fn text_of(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "undefined".into(),
        other => other.to_string(),
    }
}

fn describe(b: &Value, fallback: &str) -> String {
    b["error_description"].as_str().or(b["error"].as_str()).unwrap_or(fallback).to_string()
}

fn token_set(b: &Value) -> TokenSet {
    TokenSet {
        token: text_of(&b["access_token"]),
        refresh_token: b["refresh_token"].as_str().map(str::to_string),
        expires_at: b["expires_in"].as_f64().map(|s| crate::now_ms() + (s * 1000.0) as i64),
        refresh_expires_at: None,
    }
}

/// The client id and secret in the JSON file Google Cloud lets you download for an OAuth client.
pub fn parse_client_file(text: &str) -> Option<(String, String)> {
    let v: Value = serde_json::from_str(text).ok()?;
    let c = if v["installed"].is_object() { &v["installed"] } else if v["web"].is_object() { &v["web"] } else { &v };
    match (c["client_id"].as_str(), c["client_secret"].as_str()) {
        (Some(id), Some(s)) if !id.is_empty() && !s.is_empty() => Some((id.into(), s.into())),
        _ => None,
    }
}

/// Where the developer's own OAuth client file may be, in this order: MINIVAULT_GOOGLE_CLIENT_FILE,
/// google-client.json in the settings folder, then client_secret*.json in ~/MiniVault-google/.
fn client_file_candidates(user_data: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(f) = std::env::var("MINIVAULT_GOOGLE_CLIENT_FILE") {
        out.push(PathBuf::from(f));
    }
    out.push(user_data.join("google-client.json"));
    if let Some(home) = dirs::home_dir().map(|h| h.join("MiniVault-google")) {
        if let Ok(rd) = std::fs::read_dir(&home) {
            let mut names: Vec<String> = rd.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            names.sort();
            out.extend(names.into_iter().filter(|n| n.to_lowercase().starts_with("client_secret") && n.to_lowercase().ends_with(".json")).map(|n| home.join(n)));
        }
    }
    out
}

/// The Google client secret of release builds, as 1.x has it (src/main/embedded-secret.ts): the
/// release workflow scrambles the GitHub Actions secret GOOGLE_CLIENT_SECRET with
/// `scripts/scramble.mjs` (a new key for every build) and passes the result as
/// MINIVAULT_GOOGLE_CLIENT_BLOB when the app is compiled, so it is not in the app as plain text.
/// None in development builds, which read the client file instead.
pub fn embedded_client_secret() -> Option<String> {
    option_env!("MINIVAULT_GOOGLE_CLIENT_BLOB").filter(|b| !b.is_empty()).and_then(unscramble)
}

/// Inverse of `scramble()` in scripts/scramble.mjs: "<key>.<data>", each base64 written backwards.
pub fn unscramble(blob: &str) -> Option<String> {
    use base64::Engine;
    let part = |p: &str| base64::engine::general_purpose::STANDARD.decode(p.chars().rev().collect::<String>()).ok();
    let (k, d) = blob.split_once('.')?;
    let (k, d) = (part(k)?, part(d)?);
    if k.is_empty() {
        return None;
    }
    let out: Vec<u8> = d.iter().enumerate().map(|(i, b)| b ^ k[(i * 7 + 3) % k.len()] ^ ((i * 31) & 0xff) as u8).collect();
    String::from_utf8(out).ok()
}

/// The client secret for `client_id`, read from the first matching client file.
pub fn load_client_secret(user_data: &Path, client_id: &str) -> Option<String> {
    client_file_candidates(user_data).iter().find_map(|f| std::fs::read_to_string(f).ok().and_then(|t| parse_client_file(&t)).filter(|(id, _)| id == client_id).map(|(_, s)| s))
}

/// Where to put the client file, for the message shown when it is missing.
pub fn client_file_hint() -> String {
    dirs::home_dir().map(|h| h.join("MiniVault-google").to_string_lossy().into_owned()).unwrap_or_default()
}
