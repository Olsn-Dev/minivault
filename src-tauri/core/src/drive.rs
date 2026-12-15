//! Google Drive storage for file contents. Ported from src/core/drive.ts.
//!
//! Git LFS objects are stored in one Drive folder per vault, one Drive file per object, named by
//! the object's SHA-256 (its LFS oid). GitHub keeps history, locks, the board and access; only
//! the large file contents move to Drive. Only the Drive v3 REST API is used.

use crate::Lk;
use crate::error::Error;
use regex::Regex;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

pub const DRIVE_API: &str = "https://www.googleapis.com";
/// Only files MiniVault creates itself, so Google's app review stays free.
pub const DRIVE_SCOPE: &str = "https://www.googleapis.com/auth/drive.file";
/// Upload chunks must be a multiple of 256 KiB.
pub const CHUNK_UNIT: usize = 256 * 1024;
pub const DEFAULT_CHUNK: usize = 32 * CHUNK_UNIT;
const FOLDER_MIME: &str = "application/vnd.google-apps.folder";
pub const AGENT_NAME: &str = "minivault-drive";

/// Agent error texts that MiniVault turns into its own messages (see vault.rs).
pub const AGENT_MISSING: &str = "MiniVault: object ";
pub const AGENT_NOT_SIGNED_IN: &str = "MiniVault: not signed in to Google";
pub const AGENT_FULL: &str = "MiniVault: Google Drive is full";

pub fn oid_ok(s: &str) -> bool {
    static O: OnceLock<Regex> = OnceLock::new();
    O.get_or_init(|| Regex::new(r"^[0-9a-f]{64}$").unwrap()).is_match(s)
}

/// storage.json on the board: where the vault's file contents live.
pub fn is_storage_setting(v: &Value) -> bool {
    static F: OnceLock<Regex> = OnceLock::new();
    match v["kind"].as_str() {
        Some("github-lfs") => true,
        Some("google-drive") => v["folderId"].as_str().is_some_and(|f| F.get_or_init(|| Regex::new(r"^[A-Za-z0-9_-]{1,200}$").unwrap()).is_match(f)),
        _ => false,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DriveErrorCode {
    Unauthorized,
    NotFound,
    Quota,
    Forbidden,
    Network,
    Corrupt,
    Other,
}

impl DriveErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unauthorized => "unauthorized",
            Self::NotFound => "notFound",
            Self::Quota => "quota",
            Self::Forbidden => "forbidden",
            Self::Network => "network",
            Self::Corrupt => "corrupt",
            Self::Other => "other",
        }
    }
}

#[derive(Clone, Debug)]
pub struct DriveError {
    pub code: DriveErrorCode,
    pub message: String,
    pub status: u16,
}

impl DriveError {
    pub fn new(code: DriveErrorCode, message: impl Into<String>, status: u16) -> Self {
        Self { code, message: message.into(), status }
    }
}

impl std::fmt::Display for DriveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<DriveError> for Error {
    fn from(e: DriveError) -> Self {
        let mut params = Map::new();
        params.insert("details".into(), json!(e.message));
        Error::App { key: format!("drive.err.{}", e.code.as_str()), params }
    }
}

type DRes<T> = Result<T, DriveError>;

/// Reads the access token from a file ({"accessToken": "...", "expiresAt": ms}).
pub fn token_from_file(file: &Path) -> DRes<String> {
    let text = std::fs::read_to_string(file).map_err(|_| DriveError::new(DriveErrorCode::Unauthorized, "Not signed in to Google (no token).", 0))?;
    let v: Value = serde_json::from_str(&text).map_err(|_| DriveError::new(DriveErrorCode::Unauthorized, "Not signed in to Google (no token).", 0))?;
    match v["accessToken"].as_str().filter(|t| !t.is_empty()) {
        Some(t) => Ok(t.to_string()),
        None => Err(DriveError::new(DriveErrorCode::Unauthorized, "Not signed in to Google (empty token).", 0)),
    }
}

pub type Progress<'a> = &'a mut dyn FnMut(u64, u64);

#[derive(Clone, Debug, PartialEq)]
pub struct DriveFile {
    pub id: String,
    pub name: String,
    pub size: Option<String>,
}

fn file_of(v: &Value) -> DriveFile {
    DriveFile { id: v["id"].as_str().unwrap_or("").into(), name: v["name"].as_str().unwrap_or("").into(), size: v["size"].as_str().map(str::to_string) }
}

struct Answer {
    status: u16,
    headers: Vec<(String, String)>,
    body: ureq::Body,
}

impl Answer {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
    fn text(mut self) -> String {
        self.body.read_to_string().unwrap_or_default()
    }
    fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

pub struct DriveClient {
    base: String,
    token_file: PathBuf,
    chunk: usize,
    token: Mutex<Option<String>>,
    agent: ureq::Agent,
}

fn enc(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

impl DriveClient {
    /// `api_base` None = Google; `token_file` as written by the app (google_store).
    pub fn new(api_base: Option<&str>, token_file: &Path, chunk: Option<usize>) -> Self {
        let c = chunk.unwrap_or(DEFAULT_CHUNK);
        let agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_connect(Some(Duration::from_secs(30)))
            .timeout_recv_response(Some(Duration::from_secs(120)))
            .build()
            .into();
        Self {
            base: api_base.unwrap_or(DRIVE_API).trim_end_matches('/').to_string(),
            token_file: token_file.to_path_buf(),
            chunk: CHUNK_UNIT.max(c / CHUNK_UNIT * CHUNK_UNIT),
            token: Mutex::new(None),
            agent,
        }
    }

    /// A request with the token; after a 401 the token is read once more (the app may have renewed it).
    fn request(&self, method: &str, url: &str, headers: &[(&str, String)], body: Option<&[u8]>) -> DRes<Answer> {
        for attempt in 0..2 {
            let token = {
                let mut t = self.token.lk();
                match t.as_ref() {
                    Some(t) => t.clone(),
                    None => {
                        let fresh = token_from_file(&self.token_file)?;
                        *t = Some(fresh.clone());
                        fresh
                    }
                }
            };
            let full = if url.starts_with("http") { url.to_string() } else { format!("{}{url}", self.base) };
            let auth = format!("Bearer {token}");
            macro_rules! with_headers {
                ($b:expr) => {{
                    let mut b = $b.header("Authorization", &auth);
                    for (k, v) in headers {
                        b = b.header(*k, v);
                    }
                    b
                }};
            }
            let res = match (method, body) {
                ("GET", _) => with_headers!(self.agent.get(&full)).call(),
                ("POST", Some(b)) => with_headers!(self.agent.post(&full)).send(b),
                ("POST", None) => with_headers!(self.agent.post(&full)).send_empty(),
                ("PUT", Some(b)) => with_headers!(self.agent.put(&full)).send(b),
                _ => with_headers!(self.agent.put(&full)).send_empty(),
            }
            .map_err(|e| DriveError::new(DriveErrorCode::Network, format!("Could not reach Google Drive: {e}"), 0))?;
            let status = res.status().as_u16();
            if status == 401 && attempt == 0 {
                *self.token.lk() = None;
                continue;
            }
            let headers = res.headers().iter().map(|(k, v)| (k.as_str().to_string(), v.to_str().unwrap_or("").to_string())).collect();
            return Ok(Answer { status, headers, body: res.into_body() });
        }
        unreachable!()
    }

    fn fail(res: Answer, what: &str) -> DriveError {
        let status = res.status;
        let v: Value = serde_json::from_str(&res.text()).unwrap_or(Value::Null);
        let message = v["error"]["message"].as_str().unwrap_or("").to_string();
        let reason = v["error"]["errors"][0]["reason"].as_str().unwrap_or("");
        let code = match status {
            401 => DriveErrorCode::Unauthorized,
            404 => DriveErrorCode::NotFound,
            _ if reason.contains("storageQuotaExceeded") || reason.contains("quotaExceeded") => DriveErrorCode::Quota,
            403 => DriveErrorCode::Forbidden,
            s if s >= 500 => DriveErrorCode::Network,
            _ => DriveErrorCode::Other,
        };
        let m = if message.is_empty() { format!("HTTP {status}") } else { message };
        DriveError::new(code, format!("{what}: {m}"), status)
    }

    fn json(res: Answer, what: &str) -> DRes<Value> {
        if !res.ok() {
            return Err(Self::fail(res, what));
        }
        Ok(serde_json::from_str(&res.text()).unwrap_or(Value::Null))
    }

    fn json_headers() -> Vec<(&'static str, String)> {
        vec![("Content-Type", "application/json".into())]
    }

    // ----- Folders, quota, sharing -----

    pub fn create_folder(&self, name: &str, parent: Option<&str>) -> DRes<DriveFile> {
        let mut body = json!({ "name": name, "mimeType": FOLDER_MIME });
        if let Some(p) = parent {
            body["parents"] = json!([p]);
        }
        let res = self.request("POST", "/drive/v3/files?fields=id,name", &Self::json_headers(), Some(body.to_string().as_bytes()))?;
        Ok(file_of(&Self::json(res, "Could not create the Drive folder")?))
    }

    /// Reads the folder: it must exist for this Google account and not be in the trash.
    pub fn folder_ok(&self, folder_id: &str) -> DRes<()> {
        let url = format!("/drive/v3/files/{}?fields={}&supportsAllDrives=true", enc(folder_id), enc("id,name,trashed"));
        let v = Self::json(self.request("GET", &url, &[], None)?, "Could not read the Drive folder")?;
        if v["trashed"].as_bool() == Some(true) {
            return Err(DriveError::new(DriveErrorCode::NotFound, "The Drive folder is in the trash", 404));
        }
        Ok(())
    }

    /// Gives a team member access to the folder.
    pub fn share(&self, folder_id: &str, email: &str, role: &str) -> DRes<()> {
        let url = format!("/drive/v3/files/{}/permissions?sendNotificationEmail=false", enc(folder_id));
        let body = json!({ "type": "user", "role": role, "emailAddress": email });
        Self::json(self.request("POST", &url, &Self::json_headers(), Some(body.to_string().as_bytes()))?, "Could not share the Drive folder").map(|_| ())
    }

    /// The signed-in Google account: (email, name).
    pub fn me(&self) -> DRes<(String, String)> {
        let v = Self::json(self.request("GET", "/drive/v3/about?fields=user(emailAddress,displayName)", &[], None)?, "Could not read the Google account")?;
        Ok((v["user"]["emailAddress"].as_str().unwrap_or("").into(), v["user"]["displayName"].as_str().unwrap_or("").into()))
    }

    /// {limit?, usage} in bytes.
    pub fn quota(&self) -> DRes<Value> {
        let v = Self::json(self.request("GET", "/drive/v3/about?fields=storageQuota", &[], None)?, "Could not read the Drive quota")?;
        let q = &v["storageQuota"];
        let num = |x: &Value| x.as_str().and_then(|s| s.parse::<f64>().ok()).or_else(|| x.as_f64());
        let mut out = json!({});
        if let Some(l) = num(&q["limit"]).filter(|_| q["limit"].as_str().is_some_and(|s| !s.is_empty()) || q["limit"].is_number()) {
            out["limit"] = json!(l as u64);
        }
        out["usage"] = json!(num(&q["usage"]).unwrap_or(0.0) as u64);
        Ok(out)
    }

    // ----- Objects -----

    /// The Drive file that holds this LFS object, or None.
    pub fn find(&self, folder_id: &str, oid: &str) -> DRes<Option<DriveFile>> {
        if !oid_ok(oid) {
            return Err(DriveError::new(DriveErrorCode::Other, format!("Not an LFS object id: {oid}"), 0));
        }
        let folder = folder_id.replace(['\'', '\\'], "");
        let q = format!("'{folder}' in parents and name = '{oid}' and trashed = false");
        let url = format!(
            "/drive/v3/files?q={}&fields={}&pageSize=10&supportsAllDrives=true&includeItemsFromAllDrives=true&spaces=drive",
            enc(&q),
            enc("files(id,name,size)")
        );
        let v = Self::json(self.request("GET", &url, &[], None)?, "Could not search the Drive folder")?;
        Ok(v["files"].as_array().and_then(|a| a.first()).map(file_of))
    }

    /// Every object in the folder (name = oid).
    pub fn list_objects(&self, folder_id: &str) -> DRes<Vec<DriveFile>> {
        let mut out: Vec<DriveFile> = Vec::new();
        let folder = folder_id.replace(['\'', '\\'], "");
        let q = format!("'{folder}' in parents and trashed = false");
        let mut page = String::new();
        loop {
            let mut url = format!("/drive/v3/files?q={}&fields={}&pageSize=1000", enc(&q), enc("nextPageToken,files(id,name,size)"));
            if !page.is_empty() {
                url.push_str(&format!("&pageToken={}", enc(&page)));
            }
            let v = Self::json(self.request("GET", &url, &[], None)?, "Could not list the Drive folder")?;
            for f in v["files"].as_array().into_iter().flatten().map(file_of) {
                if oid_ok(&f.name) && !out.iter().any(|o| o.name == f.name) {
                    out.push(f);
                }
            }
            page = v["nextPageToken"].as_str().unwrap_or("").to_string();
            if page.is_empty() {
                return Ok(out);
            }
        }
    }

    /// Uploads a local file as object `oid` with a resumable upload, in chunks. Skipped (false)
    /// when the folder already has it.
    pub fn upload(&self, folder_id: &str, oid: &str, file: &Path, size: u64, progress: Progress) -> DRes<bool> {
        if self.find(folder_id, oid)?.is_some() {
            progress(size, size);
            return Ok(false);
        }
        let meta = json!({ "name": oid, "parents": [folder_id], "mimeType": "application/octet-stream", "appProperties": { "minivault": "lfs-object" } });
        let start = self.request(
            "POST",
            "/upload/drive/v3/files?uploadType=resumable&fields=id,name,size&supportsAllDrives=true",
            &[
                ("Content-Type", "application/json; charset=UTF-8".into()),
                ("X-Upload-Content-Type", "application/octet-stream".into()),
                ("X-Upload-Content-Length", size.to_string()),
            ],
            Some(meta.to_string().as_bytes()),
        )?;
        if !start.ok() {
            return Err(Self::fail(start, "Could not start the upload to Google Drive"));
        }
        let Some(session) = start.header("location").map(str::to_string) else {
            return Err(DriveError::new(DriveErrorCode::Other, "Google Drive did not return an upload address.", 0));
        };
        if size == 0 {
            let res = self.request("PUT", &session, &[("Content-Range", "bytes */0".into())], Some(&[]))?;
            Self::json(res, "Upload to Google Drive failed")?;
            return Ok(true);
        }
        let mut fh = std::fs::File::open(file).map_err(|e| DriveError::new(DriveErrorCode::Other, e.to_string(), 0))?;
        let mut offset = 0u64;
        let mut failures = 0;
        while offset < size {
            let len = (self.chunk as u64).min(size - offset);
            let mut buf = vec![0u8; len as usize];
            fh.seek(SeekFrom::Start(offset)).and_then(|_| fh.read_exact(&mut buf)).map_err(|e| DriveError::new(DriveErrorCode::Other, e.to_string(), 0))?;
            let range = format!("bytes {}-{}/{}", offset, offset + len - 1, size);
            let res = match self.request("PUT", &session, &[("Content-Range", range)], Some(&buf)) {
                Ok(r) => r,
                Err(e) if e.code == DriveErrorCode::Network && failures < 3 => {
                    failures += 1;
                    offset = self.resume_offset(&session, size)?; // ask Drive how much arrived
                    continue;
                }
                Err(e) => return Err(e),
            };
            if res.status == 308 {
                let next = range_end(res.header("range"));
                if next <= offset {
                    // Drive took nothing: try again a few times, then give up instead of looping.
                    failures += 1;
                    if failures >= 3 {
                        return Err(DriveError::new(DriveErrorCode::Network, "Google Drive did not accept the upload.".to_string(), 308));
                    }
                } else {
                    progress(next, next - offset);
                }
                offset = next;
                continue;
            }
            if res.status >= 500 && failures < 3 {
                failures += 1;
                offset = self.resume_offset(&session, size)?;
                continue;
            }
            Self::json(res, "Upload to Google Drive failed")?;
            progress(size, size - offset);
            return Ok(true);
        }
        Ok(true)
    }

    /// How many bytes of an interrupted upload Drive has.
    fn resume_offset(&self, session: &str, size: u64) -> DRes<u64> {
        let res = self.request("PUT", session, &[("Content-Range", format!("bytes */{size}"))], Some(&[]))?;
        match res.status {
            308 => Ok(range_end(res.header("range"))),
            s if (200..300).contains(&s) => Ok(size),
            s => Err(DriveError::new(if s == 404 { DriveErrorCode::NotFound } else { DriveErrorCode::Network }, format!("The upload to Google Drive was lost (HTTP {s})."), s)),
        }
    }

    /// Downloads object `oid` into `dest` and checks its SHA-256.
    pub fn download(&self, folder_id: &str, oid: &str, dest: &Path, progress: Progress) -> DRes<()> {
        let Some(f) = self.find(folder_id, oid)? else {
            return Err(DriveError::new(
                DriveErrorCode::NotFound,
                format!("MiniVault: object {oid} is not in the vault's Google Drive folder. The person who checked it in may not have finished uploading, or it was deleted from Drive."),
                404,
            ));
        };
        let res = self.request("GET", &format!("/drive/v3/files/{}?alt=media&supportsAllDrives=true", enc(&f.id)), &[], None)?;
        if !res.ok() {
            return Err(Self::fail(res, &format!("Could not download object {oid} from Google Drive")));
        }
        let io = |e: std::io::Error| DriveError::new(DriveErrorCode::Network, format!("Could not download object {oid} from Google Drive: {e}"), 0);
        if let Some(d) = dest.parent() {
            std::fs::create_dir_all(d).map_err(io)?;
        }
        let mut out = std::fs::File::create(dest).map_err(io)?;
        let mut hash = Sha256::new();
        let mut reader = res.body.into_reader();
        let mut buf = vec![0u8; 256 * 1024];
        let mut total = 0u64;
        loop {
            let n = reader.read(&mut buf).map_err(io)?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
            out.write_all(&buf[..n]).map_err(io)?;
            total += n as u64;
            progress(total, n as u64);
        }
        drop(out);
        let got: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
        if got != oid {
            let _ = std::fs::remove_file(dest);
            return Err(DriveError::new(DriveErrorCode::Corrupt, format!("MiniVault: object {oid} in Google Drive is damaged (its content does not match)."), 0));
        }
        Ok(())
    }
}

/// Web address of a Drive folder.
pub fn folder_url(folder_id: &str) -> String {
    format!("https://drive.google.com/drive/folders/{}", enc(folder_id))
}

/// "bytes=0-1234" -> 1235; no header -> 0.
fn range_end(range: Option<&str>) -> u64 {
    static R: OnceLock<Regex> = OnceLock::new();
    range.and_then(|r| R.get_or_init(|| Regex::new(r"-(\d+)$").unwrap()).captures(r)).and_then(|c| c[1].parse::<u64>().ok()).map_or(0, |n| n + 1)
}

// ----- Migration -----

/// Every LFS object stored in .git/lfs/objects: (oid, file, size).
pub fn local_objects(git_dir: &Path) -> Vec<(String, PathBuf, u64)> {
    fn walk(d: &Path, out: &mut Vec<(String, PathBuf, u64)>) {
        let Ok(rd) = std::fs::read_dir(d) else { return };
        for e in rd.flatten() {
            let p = e.path();
            match e.file_type() {
                Ok(t) if t.is_dir() => walk(&p, out),
                Ok(t) if t.is_file() => {
                    let name = e.file_name().to_string_lossy().into_owned();
                    if oid_ok(&name) {
                        let size = e.metadata().map(|m| m.len()).unwrap_or(0);
                        out.push((name, p, size));
                    }
                }
                _ => {}
            }
        }
    }
    let mut out = Vec::new();
    walk(&git_dir.join("lfs").join("objects"), &mut out);
    out
}

/// Copies LFS objects on this computer to the Drive folder (those already there are skipped).
pub fn copy_objects_to_drive(client: &DriveClient, folder_id: &str, objects: &[(String, PathBuf, u64)], on_progress: &mut dyn FnMut(usize, usize)) -> DRes<(usize, usize)> {
    let have: Vec<String> = client.list_objects(folder_id)?.into_iter().map(|f| f.name).collect();
    let (mut uploaded, mut skipped) = (0, 0);
    for (i, (oid, file, size)) in objects.iter().enumerate() {
        if have.contains(oid) || !client.upload(folder_id, oid, file, *size, &mut |_, _| {})? {
            skipped += 1;
        } else {
            uploaded += 1;
        }
        on_progress(i + 1, objects.len());
    }
    Ok((uploaded, skipped))
}

// ----- Running the agent -----

static AGENT_PROGRAM: OnceLock<PathBuf> = OnceLock::new();

/// Tests only: the program Git LFS starts as the agent (default: MiniVault itself).
pub fn set_agent_program(p: PathBuf) {
    let _ = AGENT_PROGRAM.set(p);
}

/// How Git LFS starts the transfer agent: (program, arguments before `--config`). MiniVault
/// itself, started with `--drive-agent`, or the program set for tests.
pub fn agent_command() -> (PathBuf, Vec<String>) {
    match AGENT_PROGRAM.get() {
        Some(p) => (p.clone(), vec![]),
        None => (std::env::current_exe().unwrap_or_else(|_| PathBuf::from("minivault")), vec!["--drive-agent".into()]),
    }
}
