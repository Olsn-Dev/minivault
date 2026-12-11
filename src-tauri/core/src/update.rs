//! Self-update: finds newer releases on GitHub, downloads the zip for this system, checks its
//! SHA-256 against SHA256SUMS and builds the small script that swaps the app folder after
//! MiniVault has quit. Ported from src/core/update.ts and src/main/updater.ts; the install
//! scripts are 1.x's, word for word (checked by a test). No Tauri here.

use crate::error::Error;
use regex::Regex;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

/// Where releases are read from. Overridable for tests: MINIVAULT_UPDATE_API.
pub const DEFAULT_UPDATE_API: &str = "https://api.github.com/repos/Olsn-Dev/minivault";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UpdateErrorCode {
    Network,
    Http,
    NoAsset,
    Checksum,
    Unpack,
    Folder,
    Launch,
}

impl UpdateErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Network => "network",
            Self::Http => "http",
            Self::NoAsset => "noAsset",
            Self::Checksum => "checksum",
            Self::Unpack => "unpack",
            Self::Folder => "folder",
            Self::Launch => "launch",
        }
    }
}

#[derive(Clone, Debug)]
pub struct UpdateError {
    pub code: UpdateErrorCode,
    pub message: String,
}

pub fn update_err(code: UpdateErrorCode, message: impl Into<String>) -> UpdateError {
    UpdateError { code, message: message.into() }
}

impl From<UpdateError> for Error {
    fn from(e: UpdateError) -> Self {
        let mut params = Map::new();
        params.insert("details".into(), json!(e.message));
        Error::App { key: format!("update.err.{}", e.code.as_str()), params }
    }
}

type URes<T> = Result<T, UpdateError>;

#[derive(Clone, Debug, PartialEq)]
pub struct ReleaseAsset {
    pub name: String,
    pub url: String,
    pub size: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ReleaseInfo {
    pub version: String,
    pub tag: String,
    pub date: String,
    pub page_url: String,
    pub notes: String,
    pub assets: Vec<ReleaseAsset>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct UpdatePlan {
    pub current: String,
    pub latest: ReleaseInfo,
    /// All releases newer than the current version, newest first.
    pub newer: Vec<ReleaseInfo>,
    pub asset: Option<ReleaseAsset>,
    pub checksums: Option<ReleaseAsset>,
    /// Going back from a beta to the newest normal release (beta versions turned off).
    pub back: bool,
}

// ---------- Versions ----------

/// Parses "v1.2.3" or "1.2.3" (pre-release suffixes are ignored).
pub fn parse_version(v: &str) -> Option<[u64; 3]> {
    static V: OnceLock<Regex> = OnceLock::new();
    let c = V.get_or_init(|| Regex::new(r"^v?(\d+)\.(\d+)\.(\d+)").unwrap()).captures(v.trim())?;
    Some([c[1].parse().ok()?, c[2].parse().ok()?, c[3].parse().ok()?])
}

/// The pre-release part of a version ("2.0.0-beta.1" gives ["beta", "1"]), empty for a normal release.
pub fn pre_release(v: &str) -> Vec<String> {
    static P: OnceLock<Regex> = OnceLock::new();
    P.get_or_init(|| Regex::new(r"^v?\d+\.\d+\.\d+-([0-9A-Za-z.-]+)").unwrap())
        .captures(v.trim())
        .map(|c| c[1].split('.').map(str::to_string).collect())
        .unwrap_or_default()
}

/// >0 if a is newer than b, <0 if older, 0 if equal or unparseable. Follows semver like 1.2.8:
/// 2.0.0-beta.1 < 2.0.0-beta.2 < 2.0.0, and parts of a pre-release compare as numbers when both are.
pub fn compare_versions(a: &str, b: &str) -> i64 {
    let (Some(x), Some(y)) = (parse_version(a), parse_version(b)) else { return 0 };
    if let Some(i) = (0..3).find(|&i| x[i] != y[i]) {
        return x[i] as i64 - y[i] as i64;
    }
    let (pa, pb) = (pre_release(a), pre_release(b));
    if pa.is_empty() || pb.is_empty() {
        return pb.len() as i64 - pa.len() as i64;
    }
    for (sa, sb) in pa.iter().zip(&pb) {
        let (na, nb) = (sa.parse::<u64>().ok().filter(|_| sa.chars().all(|c| c.is_ascii_digit())), sb.parse::<u64>().ok().filter(|_| sb.chars().all(|c| c.is_ascii_digit())));
        match (na, nb) {
            (Some(p), Some(q)) if p != q => return if p > q { 1 } else { -1 },
            (Some(_), Some(_)) => {}
            (Some(_), None) => return -1,
            (None, Some(_)) => return 1,
            (None, None) if sa != sb => return if sa < sb { -1 } else { 1 },
            _ => {}
        }
    }
    pa.len() as i64 - pb.len() as i64
}

/// This system as Node names it: ("win32" | "darwin" | other, "x64" | "arm64" | other).
pub fn this_system() -> (&'static str, &'static str) {
    let os = match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        o => o,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        a => a,
    };
    (os, arch)
}

/// File name of the release file for this system: `MiniVault-<v>-<os>-<arch>.zip`, or with
/// `installer` the Windows installer `MiniVault-<v>-win-<arch>-setup.exe`.
pub fn asset_name(version: &str, platform: &str, arch: &str, installer: bool) -> Option<String> {
    let os = match platform {
        "win32" => "win",
        "darwin" => "mac",
        _ => return None,
    };
    if arch != "x64" && arch != "arm64" {
        return None;
    }
    if installer {
        return (os == "win").then(|| format!("MiniVault-{version}-win-{arch}-setup.exe"));
    }
    Some(format!("MiniVault-{version}-{os}-{arch}.zip"))
}

// ---------- GitHub releases ----------

fn agent(timeout: Option<Duration>) -> ureq::Agent {
    ureq::Agent::config_builder().timeout_global(timeout).http_status_as_error(false).build().into()
}

pub struct CheckOptions<'a> {
    pub api_base: &'a str,
    pub current: &'a str,
    pub platform: &'a str,
    pub arch: &'a str,
    /// This copy was installed with the Windows installer, so update it with the next one.
    pub installer: bool,
    /// Also offer pre-releases (beta versions); off unless the person chose it in Settings.
    pub beta: bool,
    pub token: Option<&'a str>,
}

/// Reads the releases and returns what to install, or None if this version is the newest.
pub fn check_for_update(o: &CheckOptions) -> URes<Option<UpdatePlan>> {
    let a = agent(Some(Duration::from_secs(20)));
    let url = format!("{}/releases?per_page=30", o.api_base);
    let mut req = a.get(&url).header("Accept", "application/vnd.github+json").header("User-Agent", "MiniVault");
    let auth;
    if let Some(t) = o.token {
        auth = format!("Bearer {t}");
        req = req.header("Authorization", &auth);
    }
    let mut res = req.call().map_err(|e| update_err(UpdateErrorCode::Network, e.to_string()))?;
    let status = res.status().as_u16();
    // A revoked or expired token must not block update checks: retry without it.
    if status == 401 && o.token.is_some() {
        return check_for_update(&CheckOptions { token: None, ..*o });
    }
    if !(200..300).contains(&status) {
        return Err(update_err(UpdateErrorCode::Http, format!("HTTP {status}")));
    }
    let text = res.body_mut().read_to_string().map_err(|e| update_err(UpdateErrorCode::Network, e.to_string()))?;
    let list: Vec<Value> = serde_json::from_str(&text).map_err(|e| update_err(UpdateErrorCode::Http, e.to_string()))?;
    let mut releases: Vec<ReleaseInfo> = list
        .iter()
        .filter(|r| r["draft"] != json!(true) && (r["prerelease"] != json!(true) || o.beta) && r["tag_name"].as_str().and_then(parse_version).is_some())
        .map(|r| {
            let tag = r["tag_name"].as_str().unwrap_or("").to_string();
            ReleaseInfo {
                version: tag.strip_prefix('v').unwrap_or(&tag).to_string(),
                tag: tag.clone(),
                date: r["published_at"].as_str().unwrap_or("").into(),
                page_url: r["html_url"].as_str().unwrap_or("").into(),
                notes: r["body"].as_str().unwrap_or("").trim().into(),
                assets: r["assets"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|a| ReleaseAsset { name: a["name"].as_str().unwrap_or("").into(), url: a["browser_download_url"].as_str().unwrap_or("").into(), size: a["size"].as_u64().unwrap_or(0) })
                    .collect(),
            }
        })
        .collect();
    releases.sort_by(|a, b| compare_versions(&b.version, &a.version).cmp(&0));
    let has_file = |r: &ReleaseInfo| r.assets.iter().any(|a| Some(&a.name) == asset_name(&r.version, o.platform, o.arch, o.installer).as_ref());
    // The way back: a beta (v2) whose person turned beta versions off is offered the newest normal
    // release (1.x) that has a file for this system, until a normal release newer than the beta exists.
    let back = (!o.beta && !pre_release(o.current).is_empty() && !releases.iter().any(|r| compare_versions(&r.version, o.current) > 0))
        .then(|| releases.iter().find(|r| has_file(r) && compare_versions(&r.version, o.current) < 0).cloned())
        .flatten();
    let mut newer: Vec<ReleaseInfo> = releases.into_iter().filter(|r| compare_versions(&r.version, o.current) > 0).collect();
    // A beta may be built for some systems only: then offer the newest release that has a file for
    // this one, so nobody is stuck on a beta they cannot install while a newer normal release exists.
    if o.beta {
        newer = match newer.iter().position(has_file) {
            Some(first) => newer.split_off(first),
            None => newer.into_iter().filter(|r| pre_release(&r.version).is_empty()).collect(),
        };
    }
    if let Some(r) = &back {
        newer = vec![r.clone()];
    }
    let Some(latest) = newer.first().cloned() else { return Ok(None) };
    let name = asset_name(&latest.version, o.platform, o.arch, o.installer);
    Ok(Some(UpdatePlan {
        current: o.current.into(),
        asset: latest.assets.iter().find(|a| Some(&a.name) == name.as_ref()).cloned(),
        checksums: latest.assets.iter().find(|a| a.name == "SHA256SUMS").cloned(),
        latest,
        newer,
        back: back.is_some(),
    }))
}

/// Downloads a small text asset (checksums).
pub fn fetch_text(url: &str) -> URes<String> {
    let mut res = agent(Some(Duration::from_secs(20))).get(url).header("User-Agent", "MiniVault").call().map_err(|e| update_err(UpdateErrorCode::Network, e.to_string()))?;
    let status = res.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(update_err(UpdateErrorCode::Http, format!("HTTP {status}")));
    }
    res.body_mut().read_to_string().map_err(|e| update_err(UpdateErrorCode::Network, e.to_string()))
}

/// Parses `sha256sum` output: "<hex>  <file name>" per line.
pub fn parse_checksums(text: &str) -> Vec<(String, String)> {
    static L: OnceLock<Regex> = OnceLock::new();
    let re = L.get_or_init(|| Regex::new(r"(?i)^([0-9a-f]{64})\s+\*?(.+)$").unwrap());
    let mut out: Vec<(String, String)> = Vec::new();
    for line in text.split('\n') {
        if let Some(c) = re.captures(line.trim()) {
            let name = c[2].trim().to_string();
            out.retain(|(n, _)| *n != name);
            out.push((name, c[1].to_lowercase()));
        }
    }
    out
}

/// Downloads `asset` to `dest` and verifies it against the SHA-256 from SHA256SUMS. Written to
/// `dest.part` first and renamed only when the checksum matches.
pub fn download_verified(asset: &ReleaseAsset, expected_sha256: &str, dest: &Path, on_progress: &mut dyn FnMut(u64, u64)) -> URes<()> {
    let part = PathBuf::from(format!("{}.part", dest.to_string_lossy()));
    let io = |e: std::io::Error| update_err(UpdateErrorCode::Network, e.to_string());
    if let Some(d) = dest.parent() {
        std::fs::create_dir_all(d).map_err(io)?;
    }
    let res = agent(None).get(&asset.url).header("User-Agent", "MiniVault").call().map_err(|e| update_err(UpdateErrorCode::Network, e.to_string()))?;
    let status = res.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(update_err(UpdateErrorCode::Http, format!("HTTP {status}")));
    }
    let total = res.headers().get("content-length").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok()).filter(|n| *n > 0).unwrap_or(asset.size);
    let mut reader = res.into_body().into_reader();
    let mut out = std::fs::File::create(&part).map_err(io)?;
    let mut hash = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut received = 0u64;
    loop {
        let n = match reader.read(&mut buf) {
            Ok(n) => n,
            Err(e) => {
                drop(out);
                let _ = std::fs::remove_file(&part);
                return Err(io(e));
            }
        };
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
        out.write_all(&buf[..n]).map_err(io)?;
        received += n as u64;
        on_progress(received, total);
    }
    drop(out);
    let actual: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if actual != expected_sha256.to_lowercase() {
        let _ = std::fs::remove_file(&part);
        return Err(update_err(UpdateErrorCode::Checksum, format!("expected {expected_sha256}, got {actual}")));
    }
    std::fs::rename(&part, dest).map_err(io)
}

// ---------- Release notes ----------

/// Everything after this line in a release text (download help) is not shown in the app.
pub const NOTES_END: &str = "<!-- end of notes -->";

/// Turns the simple Markdown used in CHANGELOG.md into blocks ({kind, text}) the UI shows.
pub fn parse_notes(md: &str) -> Vec<Value> {
    static R: OnceLock<[Regex; 6]> = OnceLock::new();
    let [bold, code, link, h, li, indent] = R.get_or_init(|| {
        [
            Regex::new(r"\*\*(.+?)\*\*").unwrap(),
            Regex::new(r"`([^`]+)`").unwrap(),
            Regex::new(r"\[([^\]]+)\]\([^)]+\)").unwrap(),
            Regex::new(r"^#{1,6}\s+(.*)$").unwrap(),
            Regex::new(r"^\s*[-*]\s+(.*)$").unwrap(),
            Regex::new(r"^\s{2,}").unwrap(),
        ]
    });
    let clean = |s: &str| link.replace_all(&code.replace_all(&bold.replace_all(s, "$1"), "$1"), "$1").trim().to_string();
    let mut blocks: Vec<(String, String)> = Vec::new();
    for raw in md.split('\n') {
        let raw = raw.strip_suffix('\r').unwrap_or(raw);
        if raw.trim() == NOTES_END {
            break;
        }
        let line = raw.trim_end();
        if line.trim().is_empty() || line.trim().starts_with("<!--") {
            continue;
        }
        if let Some(c) = h.captures(line) {
            blocks.push(("heading".into(), clean(&c[1])));
        } else if let Some(c) = li.captures(line) {
            blocks.push(("item".into(), clean(&c[1])));
        } else if blocks.last().is_some_and(|b| b.0 == "item") && indent.is_match(raw) {
            let t = clean(line);
            blocks.last_mut().unwrap().1.push_str(&format!(" {t}"));
        } else {
            blocks.push(("text".into(), clean(line)));
        }
    }
    blocks.into_iter().map(|(k, t)| json!({ "kind": k, "text": t })).collect()
}

// ---------- Install scripts ----------

/// Files in the installed app folder that the new version does not have (the Windows update
/// replaces the whole folder, so it refuses when the folder holds anything else).
pub fn foreign_entries(installed: &[String], incoming: &[String]) -> Vec<String> {
    static H: OnceLock<Regex> = OnceLock::new();
    let harmless = H.get_or_init(|| Regex::new(r"(?i)^(debug\.log|.*\.tmp|thumbs\.db|desktop\.ini)$").unwrap());
    let known: Vec<String> = incoming.iter().map(|x| x.to_lowercase()).collect();
    installed.iter().filter(|x| !known.contains(&x.to_lowercase()) && !harmless.is_match(x)).cloned().collect()
}

/// PowerShell script for Windows: waits until MiniVault has quit, swaps the folders, starts the
/// new one; puts the old one back if anything fails.
pub const WINDOWS_INSTALL_SCRIPT: &str = include_str!("update/install-update.ps1");

/// Shell script for macOS: the same steps for MiniVault.app.
pub const MAC_INSTALL_SCRIPT: &str = include_str!("update/install-update.sh");

/// Arguments for an installed copy's update: the next installer runs silently, waits for the
/// app (pid) to quit, writes a log and starts MiniVault again (build/installer/minivault.iss).
pub fn windows_setup_args(pid: u32, log_file: &str) -> Vec<String> {
    ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/NOCANCEL", "/SP-", "/CLOSEAPPLICATIONS", "/FORCECLOSEAPPLICATIONS", "/update=1"]
        .iter()
        .map(|s| s.to_string())
        .chain([format!("/waitpid={pid}"), format!("/LOG={log_file}")])
        .collect()
}
