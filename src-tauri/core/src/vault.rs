//! MiniVault core: check-out, check-in, locks, history and revisions on top of Git + Git LFS.
//! Ported from src/core/vault.ts, one part at a time (docs/v2-plan.md, phase 2). So far:
//! creating, cloning and opening a vault, and its status (the file list).
//!
//! Safety rules this code follows (as 1.x):
//!  * Local changes are never overwritten unless the caller explicitly allows it
//!    (and then a backup copy is always made first).
//!  * A lock is released only after the upload (git push incl. LFS) has succeeded.
//!
//! Errors are [`Error::App`] with a message key (see src/i18n) so that the UI can show them in
//! the user's language.

mod board;
mod storage;
mod sw;
pub use storage::{drive_error, DriveCheck, MissingObject, StorageFor};

/// Writes custom properties into SolidWorks files (the SolidWorks bridge on Windows, a fake in
/// tests). Gets absolute files and their properties; answers per file.
/// The property names MiniVault writes vault fields into (Settings → SolidWorks, wish 13).
#[derive(Clone, Debug, PartialEq)]
pub struct PropertyNames {
    pub version: String,
    pub revision: String,
    /// Who checked the file in (their GitHub login); None: not written.
    pub checked_in_by: Option<String>,
}

impl Default for PropertyNames {
    fn default() -> Self {
        Self { version: PROP_VERSION.into(), revision: PROP_REVISION.into(), checked_in_by: None }
    }
}

impl PropertyNames {
    /// From the settings' `propertyNames` object (see settings::clean_property_names).
    pub fn from_json(m: &Map<String, Value>) -> Self {
        let get = |k: &str| m.get(k).and_then(Value::as_str).map(str::to_string);
        Self {
            version: get("version").unwrap_or_else(|| PROP_VERSION.into()),
            revision: get("revision").unwrap_or_else(|| PROP_REVISION.into()),
            checked_in_by: get("checkedInBy"),
        }
    }
}

pub type PropertyWriter = Arc<dyn Fn(&[(PathBuf, Map<String, Value>)]) -> Vec<crate::sw_bridge::BridgeResult> + Send + Sync>;

/// The SolidWorks custom properties MiniVault writes (labels.ts).
pub const PROP_REVISION: &str = "Revision";
pub const PROP_VERSION: &str = "Version";
pub use board::BoardData;
pub use crate::structure::kind_of;

use crate::Lk;
use crate::error::Error;
use crate::git::{git, retry_ref_race, GitAuth, GitContext, GitError, GitIdentity, RunOptions, RunResult};
use base64::Engine;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

pub const LOCKABLE_EXTENSIONS: [&str; 6] = ["sldprt", "sldasm", "slddrw", "step", "stp", "pdf"];
pub const REMOTE: &str = "origin";
/// New folders up to this size are downloaded on their own when only some folders are (wish 9).
pub const NEW_FOLDER_LIMIT: u64 = 500 * 1024 * 1024;
pub const BRANCH: &str = "main";
const UPSTREAM: &str = "origin/main";

type Res<T> = Result<T, Error>;

pub(crate) fn app_err(key: &str, params: Value) -> Error {
    Error::App { key: key.into(), params: params.as_object().cloned().unwrap_or_default() }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockInfo {
    pub id: String,
    pub path: String,
    pub owner: String,
    pub locked_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    pub lockable: bool,
    /// false = new file that has not been checked in yet.
    pub tracked: bool,
    /// false = the file is in a folder that has not been downloaded (selective download).
    pub in_workspace: bool,
    /// "available", "locked-by-me" or "locked-by-other".
    pub lock_state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lock: Option<LockInfo>,
    /// Changed locally compared with the last downloaded version (or a new file).
    pub modified: bool,
    /// There is a newer version on the server.
    pub newer_on_server: bool,
    /// Checked in locally but not uploaded yet.
    pub pending_upload: bool,
    /// Latest released revision, e.g. "B".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    /// The file has been changed since its latest revision was released.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changed_since_revision: Option<bool>,
    /// Size in bytes of the file on this computer (files in the workspace only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    /// Check-ins since the latest released revision (or since the file was added).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<u64>,
    /// Content id (Git blob) of the version on the server.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blob: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    pub files: Vec<FileEntry>,
    pub ahead: u64,
    pub behind: u64,
    /// The journal of an unfinished check-in (pending.json), as written.
    pub pending: Option<Value>,
    pub folders: Option<Vec<String>>,
    /// This computer only views the vault and downloads no files.
    pub view_only: bool,
    /// Combining own check-ins with the server version was interrupted (see repair).
    pub interrupted: bool,
}

pub fn is_lockable(p: &str) -> bool {
    let ext = Path::new(p).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    LOCKABLE_EXTENSIONS.contains(&ext.as_str())
}

/// Case-insensitive glob, e.g. *.[sS][lL][dD][pP][rR][tT].
fn ci_glob(ext: &str) -> String {
    let mut s = String::from("*.");
    for c in ext.chars() {
        s.push_str(&format!("[{}{}]", c.to_lowercase(), c.to_uppercase()));
    }
    s
}

pub fn gitattributes_content() -> String {
    let lines: Vec<String> = LOCKABLE_EXTENSIONS.iter().map(|e| format!("{} filter=lfs diff=lfs merge=lfs -text lockable", ci_glob(e))).collect();
    format!("# Created by MiniVault. Lockable CAD files are stored in Git LFS.\n{}\n", lines.join("\n"))
}

pub const GITIGNORE_CONTENT: &str = "# Created by MiniVault\n~$*\n*.tmp\n.DS_Store\nThumbs.db\ndesktop.ini\n";

// ---------- Revision tags ----------

/// Revision letters following common drawing practice: I, O, Q, S, X and Z are skipped.
const REV_LETTERS: &str = "ABCDEFGHJKLMNPRTUVWY";

fn rev_index(r: &str) -> usize {
    r.chars().fold(0, |acc, c| acc * REV_LETTERS.len() + REV_LETTERS.find(c).map_or(0, |i| i + 1))
}

pub fn next_revision(existing: &[&str]) -> String {
    let Some(max) = existing.iter().map(|r| rev_index(r)).max() else { return "A".into() };
    let letters: Vec<char> = REV_LETTERS.chars().collect();
    let mut n = max + 1;
    let mut out = String::new();
    while n > 0 {
        n -= 1;
        out.insert(0, letters[n % letters.len()]);
        n /= letters.len();
    }
    out
}

fn latest_letter<'a>(letters: impl Iterator<Item = &'a str>) -> String {
    letters.fold(String::new(), |best, l| if best.is_empty() || rev_index(l) > rev_index(&best) { l.to_string() } else { best })
}

fn encode_path_for_ref(p: &str) -> String {
    p.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b == b'_' || b == b'-' { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

pub fn revision_tag(p: &str, letter: &str) -> String {
    format!("rev/{}/{letter}", encode_path_for_ref(p))
}

fn parse_revision_tag(r: &str) -> Option<(String, String)> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let m = RE.get_or_init(|| Regex::new(r"^(?:refs/tags/)?rev/([^/]+)/([A-Z]+)$").unwrap()).captures(r)?;
    Some((percent_decode(&m[1])?, m[2].to_string()))
}

/// `decodeURIComponent`; None where 1.x would throw (malformed escapes or UTF-8).
fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

// ---------- Helpers ----------

/// Hidden file that keeps an empty folder in Git.
pub const KEEP_FILE: &str = ".keep";

/// Cleans a folder path typed by the user: forward slashes, no empty, "." or ".." parts and no
/// characters Windows does not allow. "" = the top folder; None = not a valid name.
pub fn clean_folder(input: &str) -> Option<String> {
    let replaced = input.replace('\\', "/");
    let parts: Vec<&str> = replaced.split('/').map(str::trim).filter(|x| !x.is_empty()).collect();
    for p in &parts {
        let bad_char = p.chars().any(|c| ":*?\"<>|".contains(c) || (c as u32) < 0x20);
        if *p == "." || *p == ".." || p.starts_with(".git") || bad_char || p.ends_with('.') || p.ends_with(' ') {
            return None;
        }
    }
    Some(parts.join("/"))
}

pub fn split_z(s: &str) -> Vec<String> {
    s.split('\0').filter(|x| !x.is_empty()).map(str::to_string).collect()
}

/// Patterns that keep only these two files in the working folder of a view-only vault.
const VIEW_ONLY_PATTERNS: [&str; 2] = ["/.gitattributes", "/.gitignore"];

// ---------- Vault ----------

#[derive(Clone)]
pub struct VaultOptions {
    /// GitHub login of the signed-in user (compared with lock owners).
    pub me: String,
    /// The token Git, Git LFS and the locks API use. Shared with the app, so a renewed token is
    /// used at once.
    pub token: Arc<Mutex<String>>,
    /// URL prefix the token is sent to by Git and Git LFS.
    pub auth_prefix: String,
    pub identity: Option<GitIdentity>,
    /// The app's own global gitconfig.
    pub global_config_path: Option<PathBuf>,
    /// Explicit LFS URL (the fake servers; GitHub derives it).
    pub lfs_url: Option<String>,
    /// Tests only: wait before trying a lock again after a network hiccup (default 500 ms).
    pub retry_delay: Duration,
}

pub struct Vault {
    pub dir: PathBuf,
    pub opts: VaultOptions,
    /// One operation at a time, so e.g. a background refresh never collides with a check-in.
    queue: Mutex<()>,
    busy: AtomicBool,
    view_only: Mutex<Option<bool>>,
    version_cache: Mutex<Option<(String, HashMap<String, u64>)>>,
    storage_cache: Mutex<Option<(String, Value)>>,
    /// Board writes one at a time (the queue in notes.ts).
    board_queue: Mutex<()>,
    /// SolidWorks files read (solidworks.json), loaded on first use.
    sw_cache: Mutex<Option<serde_json::Map<String, Value>>>,
    /// File summaries seen on the board, and when the board was last downloaded for them.
    summary_cache: Mutex<HashMap<String, Value>>,
    summary_fetched_at: Mutex<i64>,
    /// Google Drive storage on this computer (the agent's settings), None = GitHub LFS.
    drive: Mutex<Option<Value>>,
    storage_for: Mutex<Option<StorageFor>>,
    property_writer: Mutex<Option<PropertyWriter>>,
    property_names: Mutex<PropertyNames>,
    http: ureq::Agent,
}

impl Vault {
    fn new(dir: &Path, opts: VaultOptions) -> Self {
        let http = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(20)))
            .http_status_as_error(false)
            .build()
            .into();
        Self {
            dir: dir.to_path_buf(),
            opts,
            queue: Mutex::new(()),
            busy: AtomicBool::new(false),
            view_only: Mutex::new(None),
            version_cache: Mutex::new(None),
            storage_cache: Mutex::new(None),
            board_queue: Mutex::new(()),
            sw_cache: Mutex::new(None),
            summary_cache: Mutex::new(HashMap::new()),
            summary_fetched_at: Mutex::new(0),
            drive: Mutex::new(None),
            storage_for: Mutex::new(None),
            property_writer: Mutex::new(None),
            property_names: Mutex::new(PropertyNames::default()),
            http,
        }
    }

    // ----- Create / clone -----

    /// Clones an existing vault. If the remote is empty it is initialized with .gitattributes
    /// and .gitignore. `folders` = download only these folders.
    pub fn clone_vault(remote_url: &str, dir: &Path, opts: VaultOptions, folders: Option<&[String]>, view_only: bool) -> Res<Vault> {
        Self::clone_with_storage(remote_url, dir, opts, folders, view_only, None)
    }

    /// As clone_vault, following the vault's Google Drive storage before any file is downloaded.
    pub fn clone_with_storage(remote_url: &str, dir: &Path, opts: VaultOptions, folders: Option<&[String]>, view_only: bool, storage_for: Option<StorageFor>) -> Res<Vault> {
        if dir.exists() && std::fs::read_dir(dir).map(|mut d| d.next().is_some()).unwrap_or(false) {
            return Err(app_err("err.folderNotEmpty", json!({ "dir": dir.to_string_lossy() })));
        }
        std::fs::create_dir_all(dir)?;
        let v = Vault::new(dir, opts);
        let following = storage_for.is_some();
        v.set_storage_for(storage_for);
        git(&["clone", "--no-checkout", "--origin", REMOTE, remote_url, "."], dir, &v.ctx(), &RunOptions::default())?;
        v.configure()?;

        if !v.has_upstream() {
            v.initialize_empty()?;
            return Ok(v);
        }
        // A vault that keeps its files in Google Drive: set that up before any file is downloaded.
        if following {
            v.follow_storage(None)?;
        }
        if view_only {
            v.g(&["config", "--local", "minivault.viewOnly", "true"])?;
            let mut args = vec!["sparse-checkout", "set", "--no-cone", "--"];
            args.extend(VIEW_ONLY_PATTERNS);
            v.g(&args)?;
        } else if let Some(folders) = folders {
            // An empty list = only files in the root folder; more folders can be chosen later.
            let mut args = vec!["sparse-checkout", "set", "--cone", "--"];
            args.extend(folders.iter().map(String::as_str));
            v.g(&args)?;
        }
        let co = v.g_soft(&["checkout", "-B", BRANCH, "--track", UPSTREAM])?;
        if co.exit_code != 0 {
            if let Some(e) = drive_error(&co.stderr) {
                return Err(e);
            }
            return Err(GitError { args: vec!["checkout".into()], exit_code: co.exit_code, stdout: co.stdout, stderr: co.stderr }.into());
        }
        v.enforce_read_only(None)?;
        Ok(v)
    }

    /// Opens a vault that has already been cloned.
    pub fn open(dir: &Path, opts: VaultOptions) -> Res<Vault> {
        if !dir.join(".git").exists() {
            return Err(app_err("err.notAVault", json!({ "dir": dir.to_string_lossy() })));
        }
        let v = Vault::new(dir, opts);
        v.configure()?;
        Ok(v)
    }

    fn initialize_empty(&self) -> Res<()> {
        self.g_soft(&["checkout", "--orphan", BRANCH])?;
        std::fs::write(self.dir.join(".gitattributes"), gitattributes_content())?;
        std::fs::write(self.dir.join(".gitignore"), GITIGNORE_CONTENT)?;
        self.g(&["add", ".gitattributes", ".gitignore"])?;
        self.g(&["commit", "-m", "Initialize MiniVault vault"])?;
        self.g(&["push", "-u", REMOTE, &format!("HEAD:refs/heads/{BRANCH}")])?;
        self.g(&["branch", &format!("--set-upstream-to={UPSTREAM}")])?;
        Ok(())
    }

    /// Local settings that make the vault safe to use. Applied every time it is opened.
    pub fn configure(&self) -> Res<()> {
        self.g(&["lfs", "install", "--local", "--force"])?;
        let mut settings: Vec<(&str, String)> = vec![
            ("lfs.setlockablereadonly", "true".into()),
            ("lfs.locksverify", "true".into()),
            ("core.longpaths", "true".into()),
            ("core.autocrlf", "false".into()),
            ("push.default", "upstream".into()),
            ("rebase.autoStash", "true".into()),
            ("fetch.prune", "true".into()),
            // Fewer retries than the default (8) so that a network error is reported in reasonable time.
            ("lfs.transfer.maxretries", "3".into()),
        ];
        if let Some(u) = &self.opts.lfs_url {
            settings.push(("lfs.url", u.clone()));
        }
        for (k, v) in settings {
            self.g(&["config", "--local", k, &v])?;
        }
        self.configure_storage()
    }

    // ----- Queue: one operation at a time -----

    fn serial<T>(&self, f: impl FnOnce() -> Res<T>) -> Res<T> {
        let _turn = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        self.busy.store(true, Ordering::SeqCst);
        let r = f();
        self.busy.store(false, Ordering::SeqCst);
        r
    }

    pub fn is_busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    fn ctx(&self) -> GitContext {
        let token = self.opts.token.lk().clone();
        GitContext {
            auth: if token.is_empty() { None } else { Some(GitAuth { token, url_prefix: self.opts.auth_prefix.clone() }) },
            identity: self.opts.identity.clone(),
            global_config_path: self.opts.global_config_path.clone(),
        }
    }

    fn g(&self, args: &[&str]) -> Result<RunResult, GitError> {
        git(args, &self.dir, &self.ctx(), &RunOptions::default())
    }

    /// A Git call that may fail (`allowFail`); only a Git that cannot be started is an error.
    fn g_soft(&self, args: &[&str]) -> Result<RunResult, GitError> {
        git(args, &self.dir, &self.ctx(), &RunOptions { allow_fail: true, ..Default::default() })
    }

    // ----- Status -----

    pub fn fetch(&self) -> Res<()> {
        let args = ["fetch", REMOTE, "--tags", "--force"];
        let r = retry_ref_race(|| self.g_soft(&args))?;
        if r.exit_code != 0 {
            return Err(GitError { args: args.iter().map(|a| a.to_string()).collect(), exit_code: r.exit_code, stdout: r.stdout, stderr: r.stderr }.into());
        }
        Ok(())
    }

    /// The LFS server address, e.g. https://github.com/org/repo.git/info/lfs
    pub fn lfs_endpoint(&self) -> Res<String> {
        if let Some(u) = &self.opts.lfs_url {
            return Ok(u.trim_end_matches('/').to_string());
        }
        let url = self.g(&["remote", "get-url", REMOTE])?.stdout.trim().trim_end_matches('/').to_string();
        Ok(format!("{}/info/lfs", if url.ends_with(".git") { url } else { format!("{url}.git") }))
    }

    /// All locks on the server. Calls the LFS API directly instead of `git lfs locks`, because
    /// that command silently returns an empty list when the server does not respond (which would
    /// make every file wrongly look available).
    pub fn locks(&self) -> Res<Vec<LockInfo>> {
        let endpoint = self.lfs_endpoint()?;
        let token = self.opts.token.lk().clone();
        let basic = (!token.is_empty())
            .then(|| format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{token}"))));
        let mut out = Vec::new();
        let mut cursor = String::new();
        for _ in 0..100 {
            let url = if cursor.is_empty() {
                format!("{endpoint}/locks?limit=100")
            } else {
                format!("{endpoint}/locks?limit=100&cursor={}", crate::github::encode_uri_component(&cursor))
            };
            let mut req = self.http.get(&url).header("Accept", "application/vnd.git-lfs+json");
            if let Some(b) = &basic {
                req = req.header("Authorization", b);
            }
            let mut res = req.call().map_err(|e| app_err("err.serverUnreachable", json!({ "details": e.to_string() })))?;
            let status = res.status().as_u16();
            if !(200..300).contains(&status) {
                return Err(app_err("err.locksHttp", json!({ "status": status })));
            }
            let text = res.body_mut().read_to_string().map_err(|e| app_err("err.serverUnreachable", json!({ "details": e.to_string() })))?;
            let body: Value = serde_json::from_str(&text).map_err(|e| Error::Other(e.to_string()))?;
            for l in body.get("locks").and_then(Value::as_array).into_iter().flatten() {
                let s = |k: &str| l.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
                out.push(LockInfo {
                    id: s("id"),
                    path: s("path"),
                    owner: l.pointer("/owner/name").and_then(Value::as_str).unwrap_or("?").to_string(),
                    locked_at: s("locked_at"),
                });
            }
            match body.get("next_cursor").and_then(Value::as_str).filter(|c| !c.is_empty()) {
                Some(c) => cursor = c.to_string(),
                None => break,
            }
        }
        Ok(out)
    }

    fn has_upstream(&self) -> bool {
        self.g_soft(&["rev-parse", "--verify", "--quiet", UPSTREAM]).map_or(false, |r| r.exit_code == 0)
    }

    fn upstream_or_head(&self) -> &'static str {
        if self.has_upstream() {
            UPSTREAM
        } else {
            "HEAD"
        }
    }

    fn ahead_behind(&self) -> Res<(u64, u64)> {
        if !self.has_upstream() {
            return Ok((0, 0));
        }
        let r = self.g(&["rev-list", "--left-right", "--count", &format!("HEAD...{UPSTREAM}")])?;
        let n: Vec<u64> = r.stdout.split_whitespace().map(|x| x.parse().unwrap_or(0)).collect();
        Ok((n.first().copied().unwrap_or(0), n.get(1).copied().unwrap_or(0)))
    }

    fn changed_upstream(&self) -> Res<Vec<String>> {
        if !self.has_upstream() {
            return Ok(vec![]);
        }
        let changed = split_z(&self.g(&["diff", "--name-only", "-z", &format!("HEAD...{UPSTREAM}")])?.stdout);
        let fetched = self.fetched_ahead()?;
        Ok(changed.into_iter().filter(|p| !fetched.contains(p)).collect())
    }

    /// Files already brought up to the server version on their own (see `updateFiles`), while the
    /// rest of the vault stays at the older version. They are staged in the index with exactly
    /// the server's content and are unchanged on disk, so they count neither as changed nor newer.
    fn fetched_ahead(&self) -> Res<HashSet<String>> {
        if !self.has_upstream() {
            return Ok(HashSet::new());
        }
        let staged = split_z(&self.g(&["diff", "--cached", "--name-only", "-z", "HEAD"])?.stdout);
        if staged.is_empty() {
            return Ok(HashSet::new());
        }
        let with = |base: Vec<&str>| -> Res<HashSet<String>> {
            let mut args = base;
            args.push("--");
            args.extend(staged.iter().map(String::as_str));
            Ok(split_z(&self.g(&args)?.stdout).into_iter().collect())
        };
        let not_server = with(vec!["diff", "--cached", "--name-only", "-z", UPSTREAM])?;
        let on_disk = with(vec!["diff", "--name-only", "-z"])?;
        Ok(staged.into_iter().filter(|p| !not_server.contains(p) && !on_disk.contains(p)).collect())
    }

    fn changed_locally_committed(&self) -> Res<Vec<String>> {
        if !self.has_upstream() {
            return Ok(vec![]);
        }
        Ok(split_z(&self.g(&["diff", "--name-only", "-z", &format!("{UPSTREAM}...HEAD")])?.stdout))
    }

    /// Files changed in the working folder (including new, untracked files).
    fn dirty_files(&self) -> Res<(HashSet<String>, HashSet<String>)> {
        let r = self.g(&["status", "--porcelain=v1", "-z", "--untracked-files=all"])?;
        let mut modified = HashSet::new();
        let mut untracked = HashSet::new();
        let mut staged = false;
        let parts: Vec<&str> = r.stdout.split('\0').collect();
        let mut i = 0;
        while i < parts.len() {
            let entry = parts[i];
            if entry.len() >= 4 {
                let code = &entry.as_bytes()[..2];
                let p = entry[3..].to_string();
                if code == b"??" {
                    untracked.insert(p);
                } else {
                    modified.insert(p);
                }
                if code[0] != b' ' && code[0] != b'?' {
                    staged = true;
                }
                if code[0] == b'R' || code[0] == b'C' {
                    i += 1; // the next part is the original name
                }
            }
            i += 1;
        }
        if staged {
            for p in self.fetched_ahead()? {
                modified.remove(&p);
            }
        }
        Ok((modified, untracked))
    }

    /// path -> its released revisions (letter, commit).
    fn revisions(&self) -> Res<HashMap<String, Vec<(String, String)>>> {
        let r = self.g(&["for-each-ref", "--format=%(refname)%00%(*objectname)%00%(objectname)", "refs/tags/rev/"])?;
        let mut map: HashMap<String, Vec<(String, String)>> = HashMap::new();
        for line in r.stdout.split('\n').filter(|l| !l.is_empty()) {
            let f: Vec<&str> = line.split('\0').collect();
            let Some((p, letter)) = parse_revision_tag(f[0]) else { continue };
            let peeled = f.get(1).copied().unwrap_or("");
            let commit = if peeled.is_empty() { f.get(2).copied().unwrap_or("") } else { peeled };
            map.entry(p).or_default().push((letter, commit.to_string()));
        }
        Ok(map)
    }

    fn journal_path(&self) -> PathBuf {
        self.dir.join(".git").join("minivault").join("pending.json")
    }

    pub fn read_journal(&self) -> Option<Value> {
        serde_json::from_str(&std::fs::read_to_string(self.journal_path()).ok()?).ok()
    }

    pub fn sparse_folders(&self) -> Res<Option<Vec<String>>> {
        if self.is_view_only() {
            return Ok(Some(vec![]));
        }
        if self.g_soft(&["config", "--bool", "core.sparseCheckout"])?.stdout.trim() != "true" {
            return Ok(None);
        }
        Ok(Some(self.g(&["sparse-checkout", "list"])?.stdout.split('\n').filter(|l| !l.is_empty()).map(str::to_string).collect()))
    }

    /// Full status. `remote` = read locks from the server (otherwise local only).
    /// `fetch` = also download the latest commits (1.x's default: the same as `remote`).
    pub fn status(&self, remote: bool, fetch: bool) -> Res<VaultStatus> {
        self.serial(|| self.status_inner(remote, fetch))
    }

    fn status_inner(&self, remote: bool, fetch: bool) -> Res<VaultStatus> {
        let mut locks = Vec::new();
        if remote {
            if fetch {
                self.fetch()?;
            }
            // A view-only vault has no files to protect, so it simply follows the server.
            if self.is_view_only() && self.has_upstream() {
                self.g_soft(&["merge", "--ff-only", UPSTREAM])?;
            }
            locks = self.locks()?;
            // Keep read-only flags in step with the locks (e.g. after someone force-unlocked my file).
            self.enforce_read_only(Some(&locks))?;
        }
        let lock_by_path: HashMap<&str, &LockInfo> = locks.iter().map(|l| (l.path.as_str(), l)).collect();

        let tracked: Vec<(char, String)> = split_z(&self.g(&["ls-files", "-z", "-t"])?.stdout)
            .into_iter()
            .map(|e| (e.chars().next().unwrap_or(' '), e.get(2..).unwrap_or("").to_string()))
            .collect();
        let (modified, untracked) = self.dirty_files()?;
        let upstream: HashSet<String> = self.changed_upstream()?.into_iter().collect();
        let pending_set: HashSet<String> = self.changed_locally_committed()?.into_iter().collect();
        let revs = self.revisions()?;
        let (ahead, behind) = self.ahead_behind()?;

        // Files that only exist on the server (new since the last download) are listed too.
        let mut on_server_only = Vec::new();
        if self.has_upstream() {
            let r = self.g(&["diff", "--name-only", "--diff-filter=A", "-z", &format!("HEAD...{UPSTREAM}")])?;
            let fetched = self.fetched_ahead()?;
            on_server_only.extend(split_z(&r.stdout).into_iter().filter(|p| !fetched.contains(p)));
        }

        let mut files: Vec<FileEntry> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut add = |p: &str, is_tracked: bool, in_workspace: bool| {
            if seen.contains(p) || p == ".gitattributes" || p == ".gitignore" {
                return;
            }
            seen.insert(p.to_string());
            let lock = lock_by_path.get(p).map(|l| (*l).clone());
            let lock_state = match &lock {
                None => "available",
                Some(l) if l.owner == self.opts.me => "locked-by-me",
                Some(_) => "locked-by-other",
            };
            let rev_list = revs.get(p);
            files.push(FileEntry {
                path: p.to_string(),
                lockable: is_lockable(p),
                tracked: is_tracked,
                in_workspace,
                lock_state,
                lock,
                modified: modified.contains(p) || untracked.contains(p),
                newer_on_server: upstream.contains(p),
                pending_upload: pending_set.contains(p),
                revision: rev_list.filter(|l| !l.is_empty()).map(|l| latest_letter(l.iter().map(|(x, _)| x.as_str()))),
                changed_since_revision: None,
                size: None,
                version: None,
                blob: None,
            });
        };
        for (tag, p) in &tracked {
            add(p, true, *tag != 'S');
        }
        let mut untracked_sorted: Vec<&String> = untracked.iter().collect();
        untracked_sorted.sort();
        for u in untracked_sorted {
            add(u, false, true);
        }
        for s in &on_server_only {
            add(s, true, false);
        }
        // Locked files that don't exist locally at all (e.g. a new file someone else locked).
        for l in &locks {
            add(&l.path, true, false);
        }

        self.mark_changed_since_revision(&mut files, &revs)?;
        if files.iter().any(|f| f.tracked) {
            let r = self.upstream_or_head();
            let blobs = self.all_blobs(r)?;
            let versions = self.version_counts(r, &revs)?;
            for f in files.iter_mut().filter(|f| f.tracked) {
                f.blob = blobs.get(&f.path).cloned();
                if f.blob.is_some() {
                    f.version = Some(versions.get(&f.path).copied().unwrap_or(0));
                }
            }
        }
        for f in files.iter_mut().filter(|f| f.in_workspace) {
            f.size = std::fs::metadata(self.dir.join(&f.path)).ok().map(|m| m.len());
        }
        files.sort_by(|a, b| locale_compare(&a.path, &b.path));
        Ok(VaultStatus {
            files,
            ahead,
            behind,
            pending: self.read_journal(),
            folders: self.sparse_folders()?,
            view_only: self.is_view_only(),
            interrupted: self.rebase_left_over().is_some(),
        })
    }

    /// Content id (blob) of each path in `rev`, read in one call.
    fn blobs(&self, rev: &str, paths: &[String]) -> Res<HashMap<String, String>> {
        if paths.is_empty() {
            return Ok(HashMap::new());
        }
        let mut args = vec!["ls-tree", "-z", rev, "--"];
        args.extend(paths.iter().map(String::as_str));
        Ok(parse_ls_tree(&self.g_soft(&args)?.stdout))
    }

    /// Content id of every file in `rev`.
    fn all_blobs(&self, rev: &str) -> Res<HashMap<String, String>> {
        Ok(parse_ls_tree(&self.g_soft(&["ls-tree", "-r", "-z", rev])?.stdout))
    }

    /// For every file: the number of check-ins that changed it since its latest released revision
    /// (all of them if it was never released). Read from the whole history in one go, following
    /// moves; a move alone does not count as a new version.
    fn version_counts(&self, rev: &str, revs: &HashMap<String, Vec<(String, String)>>) -> Res<HashMap<String, u64>> {
        let head = self.g_soft(&["rev-parse", "--verify", "--quiet", rev])?.stdout.trim().to_string();
        let mut stop: Vec<(String, String)> = revs
            .iter()
            .map(|(p, list)| {
                let l = latest_letter(list.iter().map(|(x, _)| x.as_str()));
                let commit = list.iter().find(|(x, _)| *x == l).map(|(_, c)| c.clone()).unwrap_or_default();
                (p.clone(), commit)
            })
            .collect();
        stop.sort();
        let key = format!("{head}{stop:?}");
        if let Some((k, counts)) = self.version_cache.lk().as_ref() {
            if *k == key {
                return Ok(counts.clone());
            }
        }
        let stop: HashMap<String, String> = stop.into_iter().collect();
        let mut counts: HashMap<String, u64> = HashMap::new();
        if !head.is_empty() {
            let r = self.g_soft(&["-c", "core.quotepath=off", "log", rev, "--name-status", "-M", "--format=%x1e%H"])?;
            let mut alias: HashMap<String, String> = HashMap::new();
            let mut done: HashSet<String> = HashSet::new();
            for rec in r.stdout.split('\x1e') {
                let mut lines = rec.split('\n');
                let commit = lines.next().unwrap_or("").trim().to_string();
                if commit.is_empty() {
                    continue;
                }
                for line in lines {
                    let parts: Vec<&str> = line.split('\t').collect();
                    if parts.len() < 2 {
                        continue;
                    }
                    let code = parts[0];
                    if code.starts_with('D') {
                        continue;
                    }
                    let p = parts[parts.len() - 1];
                    let cur = alias.get(p).cloned().unwrap_or_else(|| p.to_string());
                    if code.starts_with('R') {
                        alias.insert(parts[1].to_string(), cur.clone());
                    }
                    if done.contains(&cur) {
                        continue;
                    }
                    if stop.get(&cur) == Some(&commit) {
                        done.insert(cur);
                        continue;
                    }
                    if code == "R100" {
                        continue;
                    }
                    *counts.entry(cur).or_insert(0) += 1;
                }
            }
        }
        *self.version_cache.lk() = Some((key, counts.clone()));
        Ok(counts)
    }

    /// Compares each released file with its latest revision, by content (so a move alone is no change).
    fn mark_changed_since_revision(&self, files: &mut [FileEntry], revs: &HashMap<String, Vec<(String, String)>>) -> Res<()> {
        let released: Vec<usize> = (0..files.len()).filter(|&i| files[i].revision.is_some() && files[i].tracked).collect();
        if released.is_empty() {
            return Ok(());
        }
        let now = self.blobs(self.upstream_or_head(), &released.iter().map(|&i| files[i].path.clone()).collect::<Vec<_>>())?;
        // In first-seen order, like a JS Map.
        let mut by_commit: Vec<(String, Vec<usize>)> = Vec::new();
        for &i in &released {
            let f = &files[i];
            let commit = revs[&f.path].iter().find(|(l, _)| Some(l) == f.revision.as_ref()).map(|(_, c)| c.clone()).unwrap_or_default();
            match by_commit.iter_mut().find(|(c, _)| *c == commit) {
                Some(e) => e.1.push(i),
                None => by_commit.push((commit, vec![i])),
            }
        }
        for (commit, list) in by_commit {
            let then = self.blobs(&commit, &list.iter().map(|&i| files[i].path.clone()).collect::<Vec<_>>())?;
            for i in list {
                let p = files[i].path.clone();
                // Not at this path in that version: the file was moved since; look it up where it was.
                let old = match then.get(&p) {
                    Some(b) => Some(b.clone()),
                    None => {
                        let was = self.path_at(&p, &commit)?;
                        self.blobs(&commit, &[was])?.into_values().next()
                    }
                };
                let cur = now.get(&p);
                files[i].changed_since_revision = Some((files[i].tracked && files[i].modified) || (cur.is_some() && cur != old.as_ref()));
            }
        }
        Ok(())
    }

    /// Every version of a file, newest first, following it through moves: (commit, author, date,
    /// message, path, moved).
    fn log(&self, p: &str) -> Res<Vec<LogEntry>> {
        let r = self.g(&[
            "-c",
            "core.quotepath=off",
            "log",
            self.upstream_or_head(),
            "--follow",
            "--name-status",
            "--format=%x1e%H%x1f%an%x1f%aI%x1f%B%x1d",
            "--",
            p,
        ])?;
        Ok(r.stdout
            .split('\x1e')
            .filter(|rec| rec.contains('\x1d'))
            .map(|rec| {
                let (head, names) = rec.split_once('\x1d').unwrap_or((rec, ""));
                let h: Vec<&str> = head.split('\x1f').collect();
                let line = names.trim().split('\n').last().unwrap_or("");
                let parts: Vec<&str> = line.split('\t').collect();
                let last = parts.last().copied().unwrap_or("");
                LogEntry {
                    commit: h.first().copied().unwrap_or("").to_string(),
                    author: h.get(1).copied().unwrap_or("").to_string(),
                    date: h.get(2).copied().unwrap_or("").to_string(),
                    message: h.get(3).copied().unwrap_or("").trim().to_string(),
                    path: if last.is_empty() { p.to_string() } else { last.to_string() },
                    moved: parts.first() == Some(&"R100"),
                }
            })
            .collect())
    }

    /// Where file `p` was in `commit` (it may have been moved since).
    fn path_at(&self, p: &str, commit: &str) -> Res<String> {
        if self.g_soft(&["cat-file", "-e", &format!("{commit}:{p}")])?.exit_code == 0 {
            return Ok(p.to_string());
        }
        Ok(self.log(p)?.into_iter().find(|e| e.commit == commit).map(|e| e.path).unwrap_or_else(|| p.to_string()))
    }

    // ----- Folders, moving and deleting -----

    /// Creates a folder on the server. A hidden .keep file makes Git keep it while it is empty.
    pub fn create_folder(&self, folder: &str) -> Res<CheckinResult> {
        self.serial(|| {
            self.assert_writable()?;
            let rel = clean_folder(folder).filter(|f| !f.is_empty()).ok_or_else(|| Error::app("err.badFolderName"))?;
            if self.read_journal().is_some() {
                return Err(Error::app("err.pendingUploadExists"));
            }
            if self.dir.join(&rel).exists() || self.all_folders()?.contains(&rel) {
                return Err(app_err("err.folderExists", json!({ "path": rel })));
            }
            self.include_in_sparse(&rel)?;
            let keep = format!("{rel}/{KEEP_FILE}");
            std::fs::create_dir_all(self.dir.join(&rel))?;
            std::fs::write(self.dir.join(&keep), "")?;
            self.g(&["add", "--", &keep])?;
            self.g(&["commit", "-m", &format!("Create folder {rel}"), "--", &keep])?;
            self.push_and_unlock()
        })
    }

    /// Moves files to another folder. Files that are checked in must be checked out by me
    /// (lockable types) and have no changes that are not checked in. The move is uploaded at once
    /// and the check-outs are released, like a check-in. Released revisions follow the file.
    pub fn move_files(&self, paths: &[String], dest_folder: &str) -> Res<CheckinResult> {
        self.serial(|| {
            self.assert_writable()?;
            let dest = clean_folder(dest_folder).ok_or_else(|| Error::app("err.badFolderName"))?;
            if self.read_journal().is_some() {
                return Err(Error::app("err.pendingUploadExists"));
            }
            let (modified, untracked) = self.dirty_files()?;
            let tracked: HashSet<String> = split_z(&self.g(&["ls-files", "-z"])?.stdout).into_iter().collect();
            let base = |p: &str| p.rsplit('/').next().unwrap_or(p).to_string();
            let moves: Vec<(String, String)> = paths
                .iter()
                .map(|from| (from.clone(), if dest.is_empty() { base(from) } else { format!("{dest}/{}", base(from)) }))
                .filter(|(f, t)| f != t)
                .collect();
            let committed: Vec<&(String, String)> = moves.iter().filter(|(f, _)| !untracked.contains(f)).collect();
            let locks = if committed.iter().any(|(f, _)| is_lockable(f)) || moves.iter().any(|(_, t)| is_lockable(t)) { self.locks()? } else { vec![] };
            let lock_by_path: HashMap<&str, &LockInfo> = locks.iter().map(|l| (l.path.as_str(), l)).collect();

            for (from, to) in &moves {
                if tracked.contains(to) || self.dir.join(to).exists() {
                    return Err(app_err("err.fileExists", json!({ "path": to })));
                }
                if let Some(l) = lock_by_path.get(to.as_str()) {
                    if l.owner != self.opts.me {
                        return Err(app_err("err.lockedByOther", json!({ "path": to, "owner": l.owner })));
                    }
                }
                if untracked.contains(from) {
                    continue;
                }
                if !self.dir.join(from).exists() {
                    return Err(app_err("err.notDownloaded", json!({ "path": from })));
                }
                if modified.contains(from) {
                    return Err(app_err("err.uncommittedChanges", json!({ "path": from })));
                }
                self.require_my_lock(from, &lock_by_path)?;
            }
            let in_use = self.files_in_use(&moves.iter().map(|(f, _)| f.clone()).collect::<Vec<_>>());
            if !in_use.is_empty() {
                return Err(app_err("err.filesInUse", json!({ "paths": in_use.join(", ") })));
            }

            if !dest.is_empty() {
                self.include_in_sparse(&dest)?;
                std::fs::create_dir_all(self.dir.join(&dest))?;
            }
            for (from, to) in moves.iter().filter(|(f, _)| untracked.contains(f)) {
                std::fs::rename(self.dir.join(from), self.dir.join(to))?;
            }
            if committed.is_empty() {
                return Ok(CheckinResult::Done { commit: None, property_problems: vec![], changed_again: vec![] });
            }

            let unlock: Vec<String> = committed.iter().filter(|(f, _)| lock_by_path.get(f.as_str()).is_some_and(|l| l.owner == self.opts.me)).map(|(f, _)| f.clone()).collect();
            let revs = self.revisions()?;
            let mut tags: Vec<String> = Vec::new();
            self.write_journal(&unlock, &[])?;
            let run = |tags: &mut Vec<String>| -> Res<()> {
                for (from, to) in &committed {
                    self.g(&["mv", "--", from, to])?;
                }
                let what = if committed.len() == 1 { base(&committed[0].0) } else { format!("{} files", committed.len()) };
                let msg = format!("Move {what} to {}", if dest.is_empty() { "the top folder" } else { dest.as_str() });
                let mut args = vec!["commit", "-m", msg.as_str(), "--"];
                for (from, to) in &committed {
                    args.push(from);
                    args.push(to);
                }
                self.g(&args)?;
                // Released revisions follow the file: the same letters, on the same versions, under the new path.
                for (from, to) in &committed {
                    for (letter, commit) in revs.get(from).cloned().unwrap_or_default() {
                        let tag = revision_tag(to, &letter);
                        if self.g_soft(&["rev-parse", "--verify", "--quiet", &format!("refs/tags/{tag}")])?.exit_code == 0 {
                            continue;
                        }
                        let (_, _, comment) = self.revision_info(&revision_tag(from, &letter))?;
                        let body = format!("Revision {letter}: {to}\n\n{comment}\n\n(Moved from {from}.)");
                        self.g(&["tag", "-a", &tag, "-m", body.trim(), &commit])?;
                        tags.push(tag);
                    }
                }
                if !tags.is_empty() {
                    self.write_journal(&unlock, tags)?;
                }
                Ok(())
            };
            if let Err(e) = run(&mut tags) {
                for t in &tags {
                    let _ = self.g_soft(&["tag", "-d", t]);
                }
                self.write_journal(&[], &[])?;
                return Err(e);
            }
            Ok(match self.push_and_unlock()? {
                CheckinResult::Done { changed_again, .. } => CheckinResult::Done { commit: Some(self.g(&["rev-parse", "HEAD"])?.stdout.trim().to_string()), property_problems: vec![], changed_again },
                pending => pending,
            })
        })
    }

    /// Deletes files from the vault (they stay in the history). Checked-in files of lockable
    /// types must be checked out by me. A backup copy of every deleted file is kept.
    pub fn delete_files(&self, paths: &[String], message: &str) -> Res<(CheckinResult, Option<String>)> {
        self.serial(|| {
            self.assert_writable()?;
            if message.trim().is_empty() {
                return Err(Error::app("err.commentRequired"));
            }
            if self.read_journal().is_some() {
                return Err(Error::app("err.pendingUploadExists"));
            }
            let (_, untracked) = self.dirty_files()?;
            let committed: Vec<String> = paths.iter().filter(|p| !untracked.contains(*p)).cloned().collect();
            let locks = if committed.iter().any(|p| is_lockable(p)) { self.locks()? } else { vec![] };
            let lock_by_path: HashMap<&str, &LockInfo> = locks.iter().map(|l| (l.path.as_str(), l)).collect();
            for p in paths {
                if !self.dir.join(p).exists() {
                    return Err(app_err("err.notDownloaded", json!({ "path": p })));
                }
                if !untracked.contains(p) {
                    self.require_my_lock(p, &lock_by_path)?;
                }
            }
            let in_use = self.files_in_use(paths);
            if !in_use.is_empty() {
                return Err(app_err("err.filesInUse", json!({ "paths": in_use.join(", ") })));
            }

            let backup_dir = if paths.iter().any(|p| p.rsplit('/').next() != Some(KEEP_FILE)) { Some(self.backup(paths)?) } else { None };
            for p in paths.iter().filter(|p| untracked.contains(*p)) {
                let abs = self.dir.join(p);
                let _ = if abs.is_dir() { std::fs::remove_dir_all(&abs) } else { std::fs::remove_file(&abs) };
            }
            if committed.is_empty() {
                return Ok((CheckinResult::Done { commit: None, property_problems: vec![], changed_again: vec![] }, backup_dir));
            }

            let unlock: Vec<String> = committed.iter().filter(|p| lock_by_path.get(p.as_str()).is_some_and(|l| l.owner == self.opts.me)).cloned().collect();
            self.write_journal(&unlock, &[])?;
            let run = || -> Res<()> {
                for p in &committed {
                    let abs = self.dir.join(p);
                    if let Ok(m) = std::fs::metadata(&abs) {
                        let _ = set_writable(&abs, m.permissions(), true);
                    }
                }
                let mut rm = vec!["rm", "-q", "--"];
                rm.extend(committed.iter().map(String::as_str));
                self.g(&rm)?;
                let mut ci = vec!["commit", "-m", message.trim(), "--"];
                ci.extend(committed.iter().map(String::as_str));
                self.g(&ci)?;
                Ok(())
            };
            if let Err(e) = run() {
                self.write_journal(&[], &[])?;
                return Err(e);
            }
            Ok((self.push_and_unlock()?, backup_dir))
        })
    }

    fn require_my_lock(&self, p: &str, lock_by_path: &HashMap<&str, &LockInfo>) -> Res<()> {
        if !is_lockable(p) {
            return Ok(());
        }
        match lock_by_path.get(p) {
            None => Err(app_err("err.notCheckedOutByYou", json!({ "path": p }))),
            Some(l) if l.owner != self.opts.me => Err(app_err("err.lockedByOther", json!({ "path": p, "owner": l.owner }))),
            Some(_) => Ok(()),
        }
    }

    /// With selective download on, a new or target folder must be part of it or Git hides it.
    fn include_in_sparse(&self, folder: &str) -> Res<()> {
        let top = folder.split('/').next().unwrap_or(folder);
        if let Some(current) = self.sparse_folders()? {
            if !current.iter().any(|f| f == top || f == folder || folder.starts_with(&format!("{f}/"))) {
                self.g(&["sparse-checkout", "add", "--", folder])?;
            }
        }
        Ok(())
    }

    /// Chooses the folders to download (`None` or empty = everything). Refuses to remove folders
    /// that hold local changes.
    pub fn set_folders(&self, folders: Option<&[String]>) -> Res<()> {
        self.serial(|| {
            self.assert_writable()?;
            match folders {
                None | Some([]) => {
                    self.g(&["sparse-checkout", "disable"])?;
                }
                Some(list) => {
                    let (modified, untracked) = self.dirty_files()?;
                    let keep: Vec<String> = list.iter().map(|f| format!("{}/", f.trim_end_matches('/'))).collect();
                    let mut lost: Vec<String> = modified.into_iter().chain(untracked).filter(|p| p.contains('/') && !keep.iter().any(|k| p.starts_with(k))).collect();
                    if !lost.is_empty() {
                        lost.sort();
                        return Err(app_err("err.foldersHaveChanges", json!({ "paths": lost.join(", ") })));
                    }
                    let mut args = vec!["sparse-checkout", "set", "--cone", "--"];
                    args.extend(list.iter().map(String::as_str));
                    self.g(&args)?;
                    // The user has decided about every folder there is now.
                    if let Ok(tops) = self.top_folders() {
                        self.write_folders_seen(&tops, &BTreeSet::new())?;
                    }
                }
            }
            self.enforce_read_only(None)
        })
    }

    /// All folders in the vault (for choosing what to download).
    /// Top-level folders on the server (or here, without one).
    fn top_folders(&self) -> Res<BTreeSet<String>> {
        Ok(self.all_folders()?.into_iter().map(|f| f.split('/').next().unwrap_or(&f).to_string()).collect())
    }

    fn folders_seen_path(&self) -> PathBuf {
        self.dir.join(".git").join("minivault").join("folders.json")
    }

    /// The top-level folders this computer has already decided about (downloaded or left out),
    /// and the new ones that were too big to download on their own.
    fn folders_seen(&self) -> Option<(BTreeSet<String>, BTreeSet<String>)> {
        let v: Value = serde_json::from_str(&std::fs::read_to_string(self.folders_seen_path()).ok()?).ok()?;
        let set = |k: &str| v[k].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
        Some((set("known"), set("tooBig")))
    }

    fn write_folders_seen(&self, known: &BTreeSet<String>, too_big: &BTreeSet<String>) -> Res<()> {
        let p = self.folders_seen_path();
        std::fs::create_dir_all(p.parent().unwrap())?;
        std::fs::write(p, json!({ "known": known, "tooBig": too_big }).to_string())?;
        Ok(())
    }

    /// New top-level folders on the server, when only some folders are downloaded here (wish 9):
    /// one under `limit` bytes is downloaded from now on; a bigger one is left out and listed as
    /// too big (the Folders dialog marks it). Folders this computer has decided about before
    /// (downloaded or left out by the user) are never added again. Returns the folders added.
    pub fn include_new_folders(&self, limit: u64) -> Res<Vec<String>> {
        let Some(selected) = self.sparse_folders()? else { return Ok(vec![]) };
        if self.is_view_only() {
            return Ok(vec![]);
        }
        let tops = self.top_folders()?;
        let Some((mut known, mut too_big)) = self.folders_seen() else {
            // First time: everything there is now has been decided about.
            self.write_folders_seen(&tops, &BTreeSet::new())?;
            return Ok(vec![]);
        };
        let mut added = Vec::new();
        let fresh: Vec<String> = tops.iter().filter(|f| !known.contains(*f)).cloned().collect();
        for f in &fresh {
            let here = selected.iter().any(|s| s == f || s.starts_with(&format!("{f}/")));
            if !here {
                if self.folder_size(f)? <= limit {
                    self.include_in_sparse(f)?;
                    added.push(f.clone());
                } else {
                    too_big.insert(f.clone());
                }
            }
            known.insert(f.clone());
        }
        too_big.retain(|f| tops.contains(f) && !added.contains(f));
        self.write_folders_seen(&known, &too_big)?;
        Ok(added)
    }

    /// New folders that were too big to download on their own (wish 9).
    pub fn new_big_folders(&self) -> Vec<String> {
        self.folders_seen().map(|(_, b)| b.into_iter().collect()).unwrap_or_default()
    }

    /// The size on the server of everything in `folder`, Git LFS files by their real size.
    pub fn folder_size(&self, folder: &str) -> Res<u64> {
        let r = self.g(&["ls-tree", "-r", "-l", "-z", self.upstream_or_head(), "--", folder])?;
        let mut total = 0u64;
        let mut small: Vec<(String, u64)> = Vec::new();
        for line in r.stdout.split('\0').filter(|l| !l.is_empty()) {
            // "<mode> blob <hash> <size>\t<path>"
            let Some((meta, _)) = line.split_once('\t') else { continue };
            let parts: Vec<&str> = meta.split_whitespace().collect();
            let (Some(hash), Some(size)) = (parts.get(2), parts.get(3).and_then(|s| s.parse::<u64>().ok())) else { continue };
            if size < 1024 {
                small.push((hash.to_string(), size));
            } else {
                total += size;
            }
        }
        if !small.is_empty() {
            // Small blobs may be Git LFS pointers: count the size they point to.
            let input: String = small.iter().map(|(h, _)| format!("{h}\n")).collect();
            let texts = board::parse_batch(&self.run_input(&["cat-file", "--batch"], &input)?, small.len());
            for ((_, size), text) in small.iter().zip(texts) {
                let pointed = text
                    .filter(|t| t.starts_with("version https://git-lfs"))
                    .and_then(|t| t.lines().find_map(|l| l.strip_prefix("size ").and_then(|n| n.trim().parse::<u64>().ok())));
                total += pointed.unwrap_or(*size);
            }
        }
        Ok(total)
    }

    pub fn all_folders(&self) -> Res<Vec<String>> {
        Ok(split_z(&self.g(&["ls-tree", "-r", "-d", "--name-only", "-z", self.upstream_or_head()])?.stdout))
    }

    // ----- History and older versions -----

    /// Every version of a file, newest first, with its released revisions and label.
    pub fn history(&self, p: &str) -> Res<Vec<HistoryEntry>> {
        self.serial(|| {
            let revs = self.revisions()?.remove(p).unwrap_or_default();
            let mut entries: Vec<HistoryEntry> = self
                .log(p)?
                .into_iter()
                .map(|e| HistoryEntry {
                    revisions: revs.iter().filter(|(_, c)| *c == e.commit).map(|(l, _)| l.clone()).collect(),
                    commit: e.commit,
                    author: e.author,
                    date: e.date,
                    message: e.message,
                    path: e.path,
                    moved: e.moved,
                    label: String::new(),
                })
                .collect();
            // Labels from the oldest version up: a released version is its letter, later ones count from it.
            let mut letter: Option<String> = None;
            let mut n = 0;
            let mut last = String::new();
            for e in entries.iter_mut().rev() {
                if !e.revisions.is_empty() {
                    let l = latest_letter(e.revisions.iter().map(String::as_str));
                    n = 0;
                    last = l.clone();
                    letter = Some(l);
                } else if !e.moved || last.is_empty() {
                    n += 1;
                    last = version_label(letter.as_deref(), Some(n));
                }
                e.label = last.clone();
            }
            Ok(entries)
        })
    }

    /// Writes the real content (not the LFS pointer) of `p` in `commit` to `dest`.
    fn extract(&self, p: &str, commit: &str, dest: &Path, overwrite: bool) -> Res<()> {
        let from = self.path_at(p, commit)?;
        let tmp = std::env::temp_dir().join(format!("minivault-{}-{}", std::process::id(), crate::now_ms()));
        std::fs::create_dir_all(&tmp)?;
        let run = || -> Res<()> {
            // .gitattributes must exist in the temporary work tree first, otherwise the LFS filter
            // does not run and you only get the pointer file.
            let work = tmp.to_string_lossy().into_owned();
            let env = vec![("GIT_INDEX_FILE".to_string(), tmp.join(".index").to_string_lossy().into_owned())];
            let soft = RunOptions { allow_fail: true, env: env.clone(), ..Default::default() };
            git(&["--work-tree", &work, "checkout", commit, "--", ".gitattributes"], &self.dir, &self.ctx(), &soft)?;
            git(&["--work-tree", &work, "checkout", commit, "--", &from], &self.dir, &self.ctx(), &RunOptions { env, ..Default::default() })?;
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let src = tmp.join(&from);
            if overwrite {
                if let Ok(m) = std::fs::metadata(dest) {
                    set_writable(dest, m.permissions(), true)?;
                }
                std::fs::copy(&src, dest)?;
            } else {
                let mut out = std::fs::OpenOptions::new().write(true).create_new(true).open(dest)?;
                std::io::copy(&mut std::fs::File::open(&src)?, &mut out)?;
            }
            set_writable(dest, std::fs::metadata(dest)?.permissions(), true)?;
            Ok(())
        };
        let r = run();
        let _ = std::fs::remove_dir_all(&tmp);
        r
    }

    /// Saves an older version of the file as a copy (never overwrites).
    pub fn save_version(&self, p: &str, commit: &str, dest: &Path) -> Res<PathBuf> {
        self.serial(|| {
            self.assert_writable()?;
            if dest.exists() {
                return Err(app_err("err.fileExists", json!({ "path": dest.to_string_lossy() })));
            }
            self.extract(p, commit, dest, false)?;
            Ok(dest.to_path_buf())
        })
    }

    /// Replaces the working file with an older version. Requires that I have it checked out.
    pub fn restore_version(&self, p: &str, commit: &str) -> Res<String> {
        self.serial(|| {
            self.assert_writable()?;
            if !self.locks()?.iter().any(|l| l.path == p && l.owner == self.opts.me) {
                return Err(Error::app("err.checkOutFirst"));
            }
            let backup_dir = self.backup(&[p.to_string()])?;
            self.extract(p, commit, &self.dir.join(p), true)?;
            Ok(backup_dir)
        })
    }

    // ----- Revisions -----

    /// Releases the next revision of each file. The files must be checked in and uploaded and,
    /// when the vault requires it, approved by someone else in their current version.
    /// With a property writer, the letter is written into the SolidWorks files first.
    /// Answers the released (path, letter) and the SolidWorks files whose letter could not be
    /// written (path, error).
    pub fn release(&self, paths: &[String], message: &str) -> Res<(Vec<(String, String)>, Vec<(String, String)>)> {
        self.serial(|| {
            self.assert_writable()?;
            self.fetch()?;
            self.drop_withdrawn_revisions()?;
            let (board, _) = self.board()?;
            if board.settings["requireReview"] == json!(true) {
                for p in paths {
                    if !self.approved_on_server(&board, p)? {
                        return Err(app_err("err.notApproved", json!({ "path": p })));
                    }
                }
            }
            let (modified, untracked) = self.dirty_files()?;
            let pending: HashSet<String> = self.changed_locally_committed()?.into_iter().collect();
            let upstream: HashSet<String> = self.changed_upstream()?.into_iter().collect();
            let revs = self.revisions()?;
            let mut tags: Vec<(String, String, String, String)> = Vec::new(); // path, letter, tag, commit
            for p in paths {
                if untracked.contains(p) {
                    return Err(app_err("err.notCheckedIn", json!({ "path": p })));
                }
                if modified.contains(p) {
                    return Err(app_err("err.uncommittedChanges", json!({ "path": p })));
                }
                if pending.contains(p) {
                    return Err(app_err("err.waitingForUpload", json!({ "paths": p })));
                }
                if upstream.contains(p) {
                    return Err(app_err("err.newerOnServer", json!({ "path": p })));
                }
                let commit = self.g(&["log", "-1", "--format=%H", UPSTREAM, "--", p])?.stdout.trim().to_string();
                if commit.is_empty() {
                    return Err(app_err("err.notOnServer", json!({ "path": p })));
                }
                let existing = revs.get(p).cloned().unwrap_or_default();
                if let Some((l, _)) = existing.iter().find(|(_, c)| *c == commit) {
                    return Err(app_err("err.alreadyReleased", json!({ "path": p, "revision": l })));
                }
                // Same content as the latest revision (e.g. the file was only moved since): nothing new to release.
                if !existing.is_empty() {
                    let last = latest_letter(existing.iter().map(|(l, _)| l.as_str()));
                    let last_commit = &existing.iter().find(|(l, _)| *l == last).unwrap().1;
                    let now = self.g_soft(&["rev-parse", &format!("{UPSTREAM}:{p}")])?.stdout.trim().to_string();
                    let then = self.g_soft(&["rev-parse", &format!("{last_commit}:{}", self.path_at(p, last_commit)?)])?.stdout.trim().to_string();
                    if !now.is_empty() && now == then {
                        return Err(app_err("err.alreadyReleased", json!({ "path": p, "revision": last })));
                    }
                }
                let letters: Vec<&str> = existing.iter().map(|(l, _)| l.as_str()).collect();
                let letter = next_revision(&letters);
                tags.push((p.clone(), letter.clone(), revision_tag(p, &letter), commit));
            }
            let problems = self.write_revision_props(&mut tags, message)?;
            for (p, letter, tag, commit) in &tags {
                let body = format!("Revision {letter}: {p}\n\n{}", message.trim());
                self.g(&["tag", "-a", tag, "-m", &body, commit])?;
            }
            let refs: Vec<String> = tags.iter().map(|t| format!("refs/tags/{}", t.2)).collect();
            let mut args = vec!["push", "--atomic", REMOTE];
            args.extend(refs.iter().map(String::as_str));
            let r = self.g_soft(&args)?;
            if r.exit_code != 0 {
                for t in &tags {
                    self.g_soft(&["tag", "-d", &t.2])?;
                }
                return Err(app_err("err.releaseFailed", json!({ "details": r.stderr.trim() })));
            }
            Ok((tags.into_iter().map(|(p, l, _, _)| (p, l)).collect(), problems))
        })
    }

    /// Takes back the newest released revision of `p` (v2): its tag is removed on the server and
    /// here. Only the person who released it can, and GitHub refuses it when revisions are
    /// protected. Other computers drop it at their next Get latest ([`Self::drop_withdrawn_revisions`]).
    /// The file itself and its versions are not changed. Returns the letter taken back.
    pub fn undo_release(&self, p: &str) -> Res<String> {
        self.serial(|| {
            self.assert_writable()?;
            self.fetch()?;
            self.drop_withdrawn_revisions()?;
            let revs = self.revisions()?;
            let existing = revs.get(p).cloned().unwrap_or_default();
            if existing.is_empty() {
                return Err(app_err("err.notReleased", json!({ "path": p })));
            }
            let letter = latest_letter(existing.iter().map(|(l, _)| l.as_str())).to_string();
            let tag = revision_tag(p, &letter);
            let who = self.g(&["for-each-ref", "--format=%(taggeremail)", &format!("refs/tags/{tag}")])?.stdout.trim().trim_matches(|c| c == '<' || c == '>').to_lowercase();
            let me = self.opts.identity.as_ref().map(|i| i.email.to_lowercase()).unwrap_or_default();
            if me.is_empty() || who != me {
                let (_, name, _) = self.revision_info(&tag)?;
                return Err(app_err("err.notYourRelease", json!({ "path": p, "revision": letter, "name": name })));
            }
            let refspec = format!(":refs/tags/{tag}");
            let r = self.g_soft(&["push", REMOTE, &refspec])?;
            if r.exit_code != 0 {
                return Err(app_err("err.undoReleaseFailed", json!({ "details": r.stderr.trim() })));
            }
            self.g(&["tag", "-d", &tag])?;
            Ok(letter)
        })
    }

    /// Revisions taken back on another computer: a revision tag here that is no longer on the
    /// server is removed, unless it is one of this computer's own releases still waiting to be
    /// sent (the journal). Fetching alone never removes tags.
    fn drop_withdrawn_revisions(&self) -> Res<()> {
        let local = self.g(&["for-each-ref", "--format=%(refname)", "refs/tags/rev/"])?;
        let local: Vec<String> = local.stdout.lines().filter(|l| !l.is_empty()).map(str::to_string).collect();
        if local.is_empty() {
            return Ok(());
        }
        let r = self.g_soft(&["ls-remote", "--tags", REMOTE, "refs/tags/rev/*"])?;
        if r.exit_code != 0 {
            return Ok(()); // Offline or refused: keep everything, try again next time.
        }
        let remote: HashSet<&str> = r.stdout.lines().filter_map(|l| l.split('\t').nth(1)).map(|n| n.trim_end_matches("^{}")).collect();
        let waiting: HashSet<String> = self
            .read_journal()
            .and_then(|j| j["tags"].as_array().cloned())
            .unwrap_or_default()
            .iter()
            .filter_map(|t| t.as_str().map(|t| format!("refs/tags/{t}")))
            .collect();
        for name in local {
            if !remote.contains(name.as_str()) && !waiting.contains(&name) {
                self.g_soft(&["tag", "-d", name.trim_start_matches("refs/tags/")])?;
            }
        }
        Ok(())
    }

    /// Who released a revision, when, and with what comment (the tag message without its title).
    fn revision_info(&self, tag: &str) -> Res<(String, String, String)> {
        let r = self.g(&["for-each-ref", "--format=%(taggerdate:iso-strict)%00%(taggername)%00%(contents)", &format!("refs/tags/{tag}")])?;
        let out = r.stdout.strip_suffix('\n').unwrap_or(&r.stdout);
        let f: Vec<&str> = out.split('\0').collect();
        let contents = f.get(2).copied().unwrap_or("");
        let comment = contents.split("\n\n").skip(1).collect::<Vec<_>>().join("\n\n").trim().to_string();
        Ok((f.first().copied().unwrap_or("").to_string(), f.get(1).copied().unwrap_or("").to_string(), comment))
    }

    /// Saves the latest released revision of each file into `dest_dir`, in the same folders as in
    /// the vault (so references between SolidWorks files keep working). Every file must have a
    /// released revision.
    pub fn export_revisions(&self, paths: &[String], dest_dir: &Path) -> Res<Vec<ExportRow>> {
        self.serial(|| {
            if dest_dir.exists() && std::fs::read_dir(dest_dir)?.next().is_some() {
                return Err(app_err("err.folderNotEmpty", json!({ "dir": dest_dir.to_string_lossy() })));
            }
            let revs = self.revisions()?;
            let mut plan = Vec::new();
            for p in paths {
                let list = revs.get(p).filter(|l| !l.is_empty()).ok_or_else(|| app_err("err.notReleased", json!({ "path": p })))?;
                let letter = latest_letter(list.iter().map(|(l, _)| l.as_str()));
                let commit = list.iter().find(|(l, _)| *l == letter).unwrap().1.clone();
                plan.push((p, letter, commit));
            }
            let mut rows = Vec::new();
            for (p, letter, commit) in plan {
                let mut dest = dest_dir.to_path_buf();
                dest.extend(p.split('/'));
                self.extract(p, &commit, &dest, false)?;
                let (at, by, comment) = self.revision_info(&revision_tag(p, &letter))?;
                rows.push(ExportRow { path: p.clone(), revision: letter, released_at: at, released_by: by, comment, commit });
            }
            Ok(rows)
        })
    }

    // ----- Read-only -----

    /// Lockable files not checked out by me must be read-only; mine must be writable.
    pub fn enforce_read_only(&self, locks: Option<&[LockInfo]>) -> Res<()> {
        let fetched;
        let locks = match locks {
            Some(l) => l,
            None => {
                fetched = self.locks()?;
                &fetched
            }
        };
        let mine: HashSet<&str> = locks.iter().filter(|l| l.owner == self.opts.me).map(|l| l.path.as_str()).collect();
        for e in split_z(&self.g(&["ls-files", "-z", "-t"])?.stdout) {
            let p = e.get(2..).unwrap_or("");
            if e.starts_with('S') || !is_lockable(p) {
                continue;
            }
            let abs = self.dir.join(p);
            let Ok(meta) = std::fs::metadata(&abs) else { continue }; // the file does not exist locally
            let should_write = mine.contains(p);
            set_writable(&abs, meta.permissions(), should_write)?;
        }
        Ok(())
    }

    // ----- Combining own check-ins with the server version -----

    /// The folder of an unfinished rebase (left by an interrupted "get latest" or upload), if any.
    fn rebase_left_over(&self) -> Option<PathBuf> {
        ["rebase-merge", "rebase-apply"].iter().map(|n| self.dir.join(".git").join(n)).find(|d| d.exists())
    }

    // ----- Get latest -----

    /// Gets the latest version of everything. Stops and reports if local changes would be
    /// overwritten, unless those files are listed in `overwrite` (then a backup copy is made first).
    pub fn get_latest(&self, overwrite: &[String]) -> Res<GetLatestResult> {
        self.serial(|| self.get_latest_inner(overwrite))
    }

    fn get_latest_inner(&self, overwrite: &[String]) -> Res<GetLatestResult> {
        self.fetch()?;
        self.drop_withdrawn_revisions()?;
        if let Err(e) = self.include_new_folders(NEW_FOLDER_LIMIT) {
            eprintln!("downloading new folders failed: {e}");
        }
        let repaired = self.repair_inner()?;
        let (ahead, behind) = self.ahead_behind()?;
        if behind == 0 {
            self.enforce_read_only(None)?;
            return Ok(GetLatestResult::Done { updated: vec![], backup_dir: repaired.backup_dir });
        }
        let changed = self.changed_upstream()?;
        let (modified, untracked) = self.dirty_files()?;
        let conflicts: Vec<String> = changed.iter().filter(|p| modified.contains(*p) || untracked.contains(*p)).cloned().collect();
        let blocking: Vec<String> = conflicts.iter().filter(|p| !overwrite.contains(p)).cloned().collect();
        if !blocking.is_empty() {
            return Ok(GetLatestResult::LocalChanges { conflicts: blocking });
        }

        // Replaying own check-ins also sets aside and puts back every changed file (rebase.autoStash).
        let in_use = self.files_in_use(&if ahead > 0 { self.files_for_rebase()? } else { changed.clone() });
        if !in_use.is_empty() {
            return Ok(GetLatestResult::FilesInUse { in_use });
        }

        let mut backup_dir = repaired.backup_dir;
        if !conflicts.is_empty() {
            backup_dir = Some(self.backup(&conflicts)?);
            for p in &conflicts {
                if untracked.contains(p) {
                    let _ = std::fs::remove_file(self.dir.join(p));
                } else {
                    self.force_restore(p)?;
                }
            }
        }

        if ahead > 0 {
            // Own check-ins waiting for upload: replay them on top of the server version.
            match self.replay_on_server()? {
                Replay::Done => {}
                Replay::InUse(in_use) => return Ok(GetLatestResult::FilesInUse { in_use }),
                Replay::Failed(details) => return Err(app_err("err.cannotCombine", json!({ "details": details }))),
            }
        } else {
            let r = self.g_soft(&["merge", "--ff-only", UPSTREAM])?;
            if r.exit_code != 0 {
                // A download that fails half-way leaves the changed files removed from the working
                // folder while HEAD stays: put this computer's versions back before reporting it.
                if self.drive.lk().is_some() {
                    self.restore_from_head(&changed)?;
                }
                if let Some(e) = drive_error(&r.stderr) {
                    return Err(e);
                }
                return Err(GitError { args: vec!["merge".into(), "--ff-only".into(), UPSTREAM.into()], exit_code: r.exit_code, stdout: r.stdout, stderr: r.stderr }.into());
            }
        }
        self.enforce_read_only(None)?;
        Ok(GetLatestResult::Done { updated: changed, backup_dir })
    }

    /// Which of these files have a newer version on the server (downloads only the list of
    /// changes, not file content). Used before opening a file: the file and what it references.
    /// Files outside the folders synced to this computer are left out.
    pub fn newer_of(&self, paths: &[String]) -> Res<Vec<String>> {
        // Offline: answer from the last download.
        let _ = self.serial(|| self.fetch());
        self.serial(|| self.newer_in_scope(paths))
    }

    /// The files among `paths` that are newer on the server, still exist there, and belong on this computer.
    fn newer_in_scope(&self, paths: &[String]) -> Res<Vec<String>> {
        let upstream: HashSet<String> = self.changed_upstream()?.into_iter().collect();
        let mut want: Vec<String> = Vec::new();
        for p in paths {
            if upstream.contains(p) && !want.contains(p) {
                want.push(p.clone());
            }
        }
        if want.is_empty() {
            return Ok(vec![]);
        }
        let on_server = self.blobs(UPSTREAM, &want)?;
        let folders = self.sparse_folders()?;
        let mut args = vec!["ls-files", "-z", "-t", "--"];
        args.extend(want.iter().map(String::as_str));
        let tags: HashMap<String, char> = split_z(&self.g(&args)?.stdout)
            .into_iter()
            .map(|e| (e.get(2..).unwrap_or("").to_string(), e.chars().next().unwrap_or(' ')))
            .collect();
        let in_scope = |p: &str| match tags.get(p) {
            Some(tag) => *tag != 'S',
            None => folders.as_ref().map_or(true, |fs| fs.iter().any(|f| p.starts_with(&format!("{}/", f.trim_start_matches('/').trim_end_matches('/'))))),
        };
        Ok(want.into_iter().filter(|p| on_server.contains_key(p) && in_scope(p)).collect())
    }

    /// Downloads the server version of just these files and leaves the rest of the vault as it is,
    /// to save data. Files changed on this computer or open in another program are not touched.
    pub fn update_files(&self, paths: &[String]) -> Res<GetLatestResult> {
        self.serial(|| {
            self.assert_writable()?;
            let todo = self.newer_in_scope(paths)?;
            if todo.is_empty() {
                return Ok(GetLatestResult::Done { updated: vec![], backup_dir: None });
            }
            let (modified, untracked) = self.dirty_files()?;
            let conflicts: Vec<String> = todo.iter().filter(|p| modified.contains(*p) || untracked.contains(*p)).cloned().collect();
            if !conflicts.is_empty() {
                return Ok(GetLatestResult::LocalChanges { conflicts });
            }
            let in_use = self.files_in_use(&todo);
            if !in_use.is_empty() {
                return Ok(GetLatestResult::FilesInUse { in_use });
            }
            // The files are read-only (not checked out); make them writable so they can be replaced.
            for p in &todo {
                let abs = self.dir.join(p);
                if let Ok(m) = std::fs::metadata(&abs) {
                    set_writable(&abs, m.permissions(), true)?;
                }
            }
            let mut args = vec!["checkout", UPSTREAM, "--"];
            args.extend(todo.iter().map(String::as_str));
            self.g(&args)?;
            self.enforce_read_only(None)?;
            Ok(GetLatestResult::Done { updated: todo, backup_dir: None })
        })
    }

    /// Restores a file to HEAD even if it is read-only.
    fn force_restore(&self, p: &str) -> Res<()> {
        let abs = self.dir.join(p);
        if let Ok(m) = std::fs::metadata(&abs) {
            set_writable(&abs, m.permissions(), true)?;
        }
        self.g(&["checkout", "HEAD", "--", p])?;
        Ok(())
    }

    /// Files brought up to date on their own are put back to the vault's version before a rebase,
    /// which needs a clean index. Their content is in the local LFS store, so nothing is
    /// downloaded, and the rebase brings them to the server version again.
    fn drop_fetched_ahead(&self) -> Res<()> {
        let mut fetched: Vec<String> = self.fetched_ahead()?.into_iter().collect();
        if fetched.is_empty() {
            return Ok(());
        }
        fetched.sort();
        let in_head = self.blobs("HEAD", &fetched)?;
        let mut args = vec!["reset", "-q", "--"];
        args.extend(fetched.iter().map(String::as_str));
        self.g(&args)?;
        for p in &fetched {
            if in_head.contains_key(p) {
                self.force_restore(p)?;
            } else {
                let _ = std::fs::remove_file(self.dir.join(p));
            }
        }
        Ok(())
    }

    /// Copies files to .git/minivault/backup/<time>/ and returns that folder.
    pub fn backup(&self, paths: &[String]) -> Res<String> {
        let dir = self.new_backup_dir();
        for p in paths {
            let src = self.dir.join(p);
            if !src.exists() {
                continue;
            }
            let dst = dir.join(p);
            if let Some(parent) = dst.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::copy(&src, &dst)?;
        }
        Ok(dir.to_string_lossy().into_owned())
    }

    fn new_backup_dir(&self) -> PathBuf {
        let stamp = crate::iso_now().replace([':', '.'], "-");
        let base = self.dir.join(".git").join("minivault").join("backup");
        let mut dir = base.join(&stamp);
        let mut n = 1;
        while dir.exists() {
            dir = base.join(format!("{stamp}-{n}"));
            n += 1;
        }
        dir
    }

    // ----- Combining own check-ins with the server version -----

    /// The files a rebase onto the server version writes: those changed here (rebase.autoStash sets
    /// them aside and puts them back), those changed on the server, and those in own check-ins.
    fn files_for_rebase(&self) -> Res<Vec<String>> {
        let (modified, _) = self.dirty_files()?;
        let mut out: Vec<String> = Vec::new();
        let mut m: Vec<String> = modified.into_iter().collect();
        m.sort();
        for p in m.into_iter().chain(self.changed_upstream()?).chain(self.changed_locally_committed()?) {
            if !out.contains(&p) {
                out.push(p);
            }
        }
        Ok(out)
    }

    /// Replays own check-ins on top of the server version. Starts only when none of the files it
    /// writes is open in another program (Windows cannot replace those, and Git would stop half-way).
    /// A rebase that fails is undone; if even that fails, the vault needs repair().
    fn replay_on_server(&self) -> Res<Replay> {
        self.repair_inner()?;
        let in_use = self.files_in_use(&self.files_for_rebase()?);
        if !in_use.is_empty() {
            return Ok(Replay::InUse(in_use));
        }
        self.drop_fetched_ahead()?;
        let r = self.g_soft(&["rebase", UPSTREAM])?;
        if r.exit_code == 0 {
            return Ok(Replay::Done);
        }
        let abort = self.g_soft(&["rebase", "--abort"])?;
        if self.rebase_left_over().is_some() || !self.on_branch()? {
            let details = if abort.stderr.is_empty() { r.stderr.trim() } else { abort.stderr.trim() };
            return Err(app_err("err.repairNeeded", json!({ "details": details })));
        }
        Ok(Replay::Failed(r.stderr.trim().to_string()))
    }

    fn on_branch(&self) -> Res<bool> {
        Ok(self.g_soft(&["symbolic-ref", "-q", "HEAD"])?.exit_code == 0)
    }

    /// Puts the vault back in order after an interrupted "get latest" or upload: removes the
    /// unfinished rebase while keeping own check-ins and changes. Changes Git had set aside (its
    /// autostash) stay in Git's stash and are also saved as a backup copy.
    pub fn repair(&self) -> Res<Repaired> {
        self.serial(|| self.repair_inner())
    }

    fn repair_inner(&self) -> Res<Repaired> {
        let Some(left_over) = self.rebase_left_over() else { return Ok(Repaired { repaired: false, backup_dir: None }) };
        let on_branch = self.on_branch()?;
        // The files the repair may write: changed here, and (when HEAD is detached) those that
        // differ from the version the rebase started from.
        let mut touched: Vec<String> = self.dirty_files()?.0.into_iter().collect();
        touched.sort();
        let orig_head = std::fs::read_to_string(left_over.join("orig-head")).map(|x| x.trim().to_string()).unwrap_or_default();
        if !on_branch && !orig_head.is_empty() {
            for p in split_z(&self.g_soft(&["diff", "--name-only", "-z", "HEAD", &orig_head])?.stdout) {
                if !touched.contains(&p) {
                    touched.push(p);
                }
            }
        }
        let in_use = self.files_in_use(&touched);
        if !in_use.is_empty() {
            return Err(app_err("err.filesInUse", json!({ "paths": in_use.join(", ") })));
        }

        let stash_before = self.g_soft(&["rev-parse", "-q", "--verify", "refs/stash"])?.stdout.trim().to_string();
        // On the branch, the rebase never got going (or check-ins were made on top since): abort
        // would reset the branch to where the rebase started and drop those. Quit leaves it as it is.
        let r = self.g_soft(&["rebase", if on_branch { "--quit" } else { "--abort" }])?;
        if self.rebase_left_over().is_some() || !self.on_branch()? {
            let details = if r.stderr.is_empty() { r.stdout.trim() } else { r.stderr.trim() };
            return Err(app_err("err.repairFailed", json!({ "details": details })));
        }

        // Files Git could not put back (a conflict while applying its autostash): this vault's
        // version stays, the set-aside version is in the backup below.
        let unmerged = split_z(&self.g_soft(&["diff", "--name-only", "-z", "--diff-filter=U"])?.stdout);
        if !unmerged.is_empty() {
            let mut args = vec!["checkout", "HEAD", "--"];
            args.extend(unmerged.iter().map(String::as_str));
            self.g_soft(&args)?;
        }

        let mut backup_dir = None;
        let stash = self.g_soft(&["rev-parse", "-q", "--verify", "refs/stash"])?.stdout.trim().to_string();
        if !stash.is_empty() && stash != stash_before {
            let files = split_z(&self.g_soft(&["stash", "show", "--name-only", "-z", &stash])?.stdout);
            if !files.is_empty() {
                backup_dir = self.backup_from(&stash, &files)?;
            }
        }
        self.enforce_read_only(None)?;
        Ok(Repaired { repaired: true, backup_dir })
    }

    /// Copies these files as they are in `rev` (with their real content, not LFS pointers) into
    /// a new backup folder.
    fn backup_from(&self, rev: &str, paths: &[String]) -> Res<Option<String>> {
        let dir = self.new_backup_dir();
        std::fs::create_dir_all(&dir)?;
        // Checking out into another folder writes the files there through the LFS filter (run
        // from that folder, so the paths are relative to it). It also changes the index for these
        // paths, which the reset puts back.
        let git_dir = self.dir.join(".git").to_string_lossy().into_owned();
        let work = dir.to_string_lossy().into_owned();
        let mut args = vec!["--git-dir", git_dir.as_str(), "--work-tree", work.as_str(), "checkout", rev, "--"];
        args.extend(paths.iter().map(String::as_str));
        let r = git(&args, &dir, &self.ctx(), &RunOptions { allow_fail: true, ..Default::default() })?;
        let mut reset = vec!["reset", "-q", "--"];
        reset.extend(paths.iter().map(String::as_str));
        self.g_soft(&reset)?;
        Ok((r.exit_code == 0).then(|| work))
    }

    /// On Windows, files open in e.g. SolidWorks cannot be replaced. Detected by trying to rename
    /// the file back and forth.
    fn files_in_use(&self, paths: &[String]) -> Vec<String> {
        if !cfg!(windows) {
            return vec![];
        }
        let mut busy = Vec::new();
        for p in paths {
            let abs = self.dir.join(p);
            if !abs.exists() {
                continue;
            }
            let mut tmp = abs.clone().into_os_string();
            tmp.push(".mvtest");
            let tmp = PathBuf::from(tmp);
            let r = std::fs::rename(&abs, &tmp).and_then(|_| std::fs::rename(&tmp, &abs));
            if let Err(e) = r {
                if tmp.exists() && !abs.exists() {
                    let _ = std::fs::rename(&tmp, &abs);
                }
                // EBUSY and EPERM in Node: a sharing violation (32), a lock (33) or access denied (5).
                if matches!(e.raw_os_error(), Some(5 | 32 | 33)) || e.kind() == std::io::ErrorKind::PermissionDenied {
                    busy.push(p.clone());
                }
            }
        }
        busy
    }

    // ----- Check out -----

    /// Gets the latest version, then locks the files. Files that cannot be locked are listed
    /// with the reason; a stop for local changes or open files is in `blocked`.
    pub fn checkout(&self, paths: &[String], overwrite: &[String]) -> Res<CheckoutResult> {
        self.serial(|| {
            self.assert_writable()?;
            let mut res = CheckoutResult::default();
            for p in paths.iter().filter(|p| !is_lockable(p)) {
                res.failed.push(CheckoutFailure { path: p.clone(), owner: None, error: Error::app("err.fileTypeNotLockable") });
            }
            let todo: Vec<&String> = paths.iter().filter(|p| is_lockable(p)).collect();
            if todo.is_empty() {
                return Ok(res);
            }

            // 1. Make sure we have the latest version before locking.
            let latest = self.get_latest_inner(overwrite)?;
            if !matches!(latest, GetLatestResult::Done { .. }) {
                res.blocked = Some(latest);
                return Ok(res);
            }

            // 2. Lock. Only files that exist on the server or on this computer (a new file).
            for p in todo {
                let on_server = self.g_soft(&["cat-file", "-e", &format!("HEAD:{p}")])?.exit_code == 0;
                if !on_server && !self.dir.join(p).exists() {
                    res.failed.push(CheckoutFailure { path: p.clone(), owner: None, error: app_err("err.notOnServer", json!({ "path": p })) });
                    continue;
                }
                let r = self.lfs_lock(&["lfs", "lock", "--json", p])?;
                if r.exit_code == 0 {
                    res.locked.push(p.clone());
                    continue;
                }
                let owner = self.locks().ok().and_then(|ls| ls.into_iter().find(|l| &l.path == p)).map(|l| l.owner);
                if owner.as_deref() == Some(self.opts.me.as_str()) {
                    res.locked.push(p.clone()); // already checked out by me
                    continue;
                }
                let error = match &owner {
                    Some(o) => app_err("err.lockedBy", json!({ "owner": o })),
                    None if crate::git::is_transient_error(&r.stderr) => app_err("err.checkoutNetwork", json!({ "details": r.stderr.trim() })),
                    None => app_err("err.checkoutFailed", json!({ "details": r.stderr.trim() })),
                };
                res.failed.push(CheckoutFailure { path: p.clone(), owner, error });
            }

            // 3. If someone checked in a new version between fetching and locking: get latest again.
            if !res.locked.is_empty() {
                self.fetch()?;
                let changed: HashSet<String> = self.changed_upstream()?.into_iter().collect();
                if res.locked.iter().any(|p| changed.contains(p)) {
                    let again = self.get_latest_inner(&[])?;
                    if !matches!(again, GetLatestResult::Done { .. }) {
                        res.blocked = Some(again);
                    }
                }
            }
            self.enforce_read_only(None)?;
            Ok(res)
        })
    }

    /// `git lfs lock/unlock …`, tried again on a transient network error. Never fails on the
    /// exit code (callers look at it).
    fn lfs_lock(&self, args: &[&str]) -> Res<RunResult> {
        Ok(crate::git::retry_transient(|| self.g_soft(args), 3, self.opts.retry_delay)?)
    }

    // ----- Check in -----

    /// Checks in (commits) the files, uploads them and then releases their locks. An upload or
    /// unlock that fails is kept in a journal and finished by resume_pending().
    /// With a property writer, version and revision are written into the SolidWorks files first.
    pub fn checkin(&self, paths: &[String], message: &str) -> Res<CheckinResult> {
        self.serial(|| {
            self.assert_writable()?;
            if message.trim().is_empty() {
                return Err(Error::app("err.commentRequired"));
            }
            if self.read_journal().is_some() {
                return Err(Error::app("err.pendingUploadExists"));
            }
            self.repair_inner()?;
            let locks = self.locks()?;
            let lock_by_path: HashMap<&str, &LockInfo> = locks.iter().map(|l| (l.path.as_str(), l)).collect();
            let (modified, untracked) = self.dirty_files()?;
            let me = self.opts.me.as_str();
            let mut to_unlock: Vec<String> = Vec::new();
            let mut to_commit: Vec<String> = Vec::new();
            for p in paths {
                let is_new = untracked.contains(p);
                let lock = lock_by_path.get(p.as_str());
                if is_lockable(p) && !is_new {
                    match lock {
                        Some(l) if l.owner == me => to_unlock.push(p.clone()),
                        Some(l) => return Err(app_err("err.lockedByOther", json!({ "path": p, "owner": l.owner }))),
                        None => return Err(app_err("err.notCheckedOutByYou", json!({ "path": p }))),
                    }
                } else if let Some(l) = lock {
                    if is_new && l.owner != me {
                        return Err(app_err("err.lockedByOther", json!({ "path": p, "owner": l.owner })));
                    }
                    if l.owner == me {
                        to_unlock.push(p.clone());
                    }
                }
                if modified.contains(p) || is_new {
                    to_commit.push(p.clone());
                }
            }

            let abs: Vec<PathBuf> = to_commit.iter().map(|p| self.dir.join(p)).collect();
            check_sizes(&abs, &to_commit)?;
            // New files put straight into a folder outside the downloaded folders (selective
            // download): Git refuses to add them there, so that folder is downloaded too from now on (#10).
            let new_dirs: BTreeSet<&str> = to_commit.iter().filter(|p| untracked.contains(*p)).filter_map(|p| p.rsplit_once('/').map(|(d, _)| d)).collect();
            for d in new_dirs {
                self.include_in_sparse(d)?;
            }

            // Version and revision into the SolidWorks files, before they are added.
            let mut property_problems = vec![];
            let sw: Vec<&String> = to_commit.iter().filter(|p| kind_of(p).is_some()).collect();
            if self.property_writer.lk().is_some() && !sw.is_empty() {
                let revs = self.revisions()?;
                let counts = self.version_counts(self.upstream_or_head(), &revs)?;
                let names = self.property_names.lk().clone();
                let list = sw
                    .iter()
                    .map(|p| {
                        let letters = revs.get(*p).cloned().unwrap_or_default();
                        let letter = (!letters.is_empty()).then(|| latest_letter(letters.iter().map(|(l, _)| l.as_str())));
                        let mut props = Map::new();
                        props.insert(names.version.clone(), json!(version_label(letter.as_deref(), Some(counts.get(*p).copied().unwrap_or(0) + 1))));
                        props.insert(names.revision.clone(), json!(letter.unwrap_or_default()));
                        if let Some(by) = &names.checked_in_by {
                            props.insert(by.clone(), json!(self.opts.me));
                        }
                        ((*p).clone(), props)
                    })
                    .collect::<Vec<_>>();
                property_problems = self.write_props(&list);
            }

            // Journal first: if anything is interrupted we know what to unlock later.
            self.write_journal(&to_unlock, &[])?;

            let mut commit = None;
            if !to_commit.is_empty() {
                let run = || -> Res<String> {
                    let mut add = vec!["add", "--"];
                    add.extend(to_commit.iter().map(String::as_str));
                    self.g(&add)?;
                    let mut ci = vec!["commit", "-m", message.trim(), "--"];
                    ci.extend(to_commit.iter().map(String::as_str));
                    self.g(&ci)?;
                    Ok(self.g(&["rev-parse", "HEAD"])?.stdout.trim().to_string())
                };
                match run() {
                    Ok(c) => commit = Some(c),
                    Err(e) => {
                        self.write_journal(&[], &[])?;
                        return Err(e);
                    }
                }
            }
            Ok(match self.push_and_unlock()? {
                CheckinResult::Done { changed_again, .. } => CheckinResult::Done { commit, property_problems, changed_again },
                pending => pending,
            })
        })
    }

    pub fn set_property_writer(&self, w: Option<PropertyWriter>) {
        *self.property_writer.lk() = w;
    }

    pub fn set_property_names(&self, n: PropertyNames) {
        *self.property_names.lk() = n;
    }

    /// Writes custom properties into one SolidWorks file that is checked out by me (right-click →
    /// Properties, wish 13). An empty value removes nothing: SolidWorks keeps the property with an
    /// empty value. Returns the problems the writer reported (empty when all went well).
    pub fn write_file_properties(&self, path: &str, props: Map<String, Value>) -> Res<Vec<(String, String)>> {
        self.serial(|| {
            self.assert_writable()?;
            if self.property_writer.lk().is_none() {
                return Err(app_err("err.propertiesNeedWindows", json!({})));
            }
            if kind_of(path).is_none() {
                return Err(app_err("err.notSolidWorks", json!({ "path": path })));
            }
            let locks = self.locks()?;
            if !locks.iter().any(|l| l.path == path && l.owner == self.opts.me) {
                return Err(app_err("err.notCheckedOutByYou", json!({ "path": path })));
            }
            Ok(self.write_props(&[(path.to_string(), props)]))
        })
    }

    /// Runs the property writer; files it does not answer for are reported as problems.
    fn write_props(&self, list: &[(String, Map<String, Value>)]) -> Vec<(String, String)> {
        let Some(writer) = self.property_writer.lk().clone() else { return vec![] };
        if list.is_empty() {
            return vec![];
        }
        let files: Vec<(PathBuf, Map<String, Value>)> = list.iter().map(|(p, props)| (self.dir.join(p), props.clone())).collect();
        let answers = writer(&files);
        list.iter()
            .zip(&files)
            .filter_map(|((p, _), (abs, _))| match answers.iter().find(|r| r.file == *abs) {
                Some(r) => r.error.clone().map(|e| (p.clone(), e)),
                None => Some((p.clone(), "no answer".into())),
            })
            .collect()
    }

    /// Writes the new revision letters into the SolidWorks files being released and checks them
    /// in, so the release points at a version that carries its own letter. Updates `tags` to the
    /// new commit. Files checked out by someone else stop the release; files not downloaded are
    /// skipped.
    fn write_revision_props(&self, tags: &mut [(String, String, String, String)], message: &str) -> Res<Vec<(String, String)>> {
        if self.property_writer.lk().is_none() {
            return Ok(vec![]);
        }
        let sw: Vec<(String, String)> = tags.iter().filter(|t| kind_of(&t.0).is_some() && self.dir.join(&t.0).exists()).map(|t| (t.0.clone(), t.1.clone())).collect();
        if sw.is_empty() {
            return Ok(vec![]);
        }
        let locks = self.locks()?;
        let mut locked_now: Vec<String> = Vec::new();
        for (p, _) in &sw {
            match locks.iter().find(|l| l.path == *p) {
                Some(l) if l.owner != self.opts.me => return Err(app_err("err.lockedByOther", json!({ "path": p, "owner": l.owner }))),
                Some(_) => continue,
                None => {}
            }
            let r = self.lfs_lock(&["lfs", "lock", "--json", p])?;
            if r.exit_code != 0 {
                for q in &locked_now {
                    self.lfs_lock(&["lfs", "unlock", q])?;
                }
                return Err(app_err("err.checkoutFailed", json!({ "details": r.stderr.trim() })));
            }
            locked_now.push(p.clone());
        }
        self.enforce_read_only(None)?;
        let names = self.property_names.lk().clone();
        let list: Vec<(String, Map<String, Value>)> = sw
            .iter()
            .map(|(p, letter)| {
                let mut props = Map::new();
                props.insert(names.revision.clone(), json!(letter));
                props.insert(names.version.clone(), json!(letter));
                (p.clone(), props)
            })
            .collect();
        let problems = self.write_props(&list);
        let (modified, _) = self.dirty_files()?;
        let changed: Vec<String> = sw.iter().filter(|(p, _)| modified.contains(p)).map(|(p, _)| p.clone()).collect();
        if changed.is_empty() {
            for q in &locked_now {
                self.lfs_lock(&["lfs", "unlock", q])?;
            }
            self.enforce_read_only(None)?;
            return Ok(problems);
        }
        self.write_journal(&locked_now, &[])?;
        let run = || -> Res<()> {
            let mut add = vec!["add", "--"];
            add.extend(changed.iter().map(String::as_str));
            self.g(&add)?;
            let mut letters: Vec<&str> = Vec::new();
            for (p, l) in &sw {
                if changed.contains(p) && !letters.contains(&l.as_str()) {
                    letters.push(l);
                }
            }
            let msg = format!("Release {}: {}", letters.join(", "), message.trim());
            let mut ci = vec!["commit", "-m", &msg, "--"];
            ci.extend(changed.iter().map(String::as_str));
            self.g(&ci)?;
            Ok(())
        };
        if let Err(e) = run() {
            self.write_journal(&[], &[])?;
            return Err(e);
        }
        if let CheckinResult::Pending { error, .. } = self.push_and_unlock()? {
            return Err(error);
        }
        let head = self.g(&["rev-parse", "HEAD"])?.stdout.trim().to_string();
        for t in tags.iter_mut() {
            if changed.contains(&t.0) {
                t.3 = head.clone();
            }
        }
        Ok(problems)
    }

    /// Resumes an interrupted check-in (upload and unlock).
    pub fn resume_pending(&self) -> Res<CheckinResult> {
        self.serial(|| self.push_and_unlock())
    }

    fn write_journal(&self, unlock: &[String], tags: &[String]) -> Res<()> {
        let p = self.journal_path();
        if unlock.is_empty() && tags.is_empty() {
            let _ = std::fs::remove_file(&p);
            return Ok(());
        }
        let mut j = json!({ "unlock": unlock });
        if !tags.is_empty() {
            j["tags"] = json!(tags);
        }
        j["startedAt"] = json!(crate::iso_now());
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent)?;
        }
        crate::files::write_atomic(&p, &serde_json::to_string_pretty(&j).unwrap())?;
        Ok(())
    }

    fn push_and_unlock(&self) -> Res<CheckinResult> {
        let journal = self.read_journal();
        let list = |k: &str| -> Vec<String> {
            journal.as_ref().and_then(|j| j[k].as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default()
        };
        let pending = |uploaded: bool, error: Error| Ok(CheckinResult::Pending { uploaded, error: to_vault_error(error) });
        if let Err(e) = self.repair_inner() {
            return pending(false, e);
        }

        // 1. Upload (LFS files first through pre-push, then commits). Retry if the server moved ahead.
        let mut uploaded = false;
        let mut attempt = 0;
        while attempt < 4 && !uploaded {
            attempt += 1;
            let ahead = self.ahead_behind().map(|(a, _)| a).unwrap_or(1);
            if !(ahead > 0 || !self.has_upstream()) {
                uploaded = true;
                break;
            }
            let r = self.g_soft(&["push", REMOTE, &format!("HEAD:refs/heads/{BRANCH}")])?;
            if r.exit_code == 0 {
                self.g_soft(&["fetch", REMOTE])?;
                uploaded = true;
                break;
            }
            let err = r.stderr;
            static REJECTED: OnceLock<Regex> = OnceLock::new();
            static HOOK: OnceLock<Regex> = OnceLock::new();
            let rejected = REJECTED.get_or_init(|| Regex::new(r"(?i)non-fast-forward|fetch first|rejected").unwrap());
            let hook = HOOK.get_or_init(|| Regex::new(r"(?i)pre-push|lfs").unwrap());
            if rejected.is_match(&err) && !hook.is_match(&err) {
                // Someone else uploaded meanwhile. Fetch and replay our check-ins on top.
                if let Err(e) = self.fetch() {
                    return pending(false, e);
                }
                match self.replay_on_server() {
                    Err(e) => return pending(false, e),
                    Ok(Replay::InUse(in_use)) => return pending(false, app_err("err.filesInUse", json!({ "paths": in_use.join(", ") }))),
                    Ok(Replay::Failed(details)) => return pending(false, app_err("err.conflictWithServer", json!({ "details": details }))),
                    Ok(Replay::Done) => continue,
                }
            }
            return pending(false, drive_error(&err).unwrap_or_else(|| app_err("err.uploadFailed", json!({ "details": err.trim() }))));
        }
        if !uploaded {
            return pending(false, Error::app("err.uploadFailedRetries"));
        }

        // Revisions carried over from moved files. The locks are kept until they are uploaded too.
        let mut unlock = list("unlock");
        let tags = list("tags");
        if !tags.is_empty() {
            let refs: Vec<String> = tags.iter().map(|t| format!("refs/tags/{t}")).collect();
            let mut args = vec!["push", "--atomic", REMOTE];
            args.extend(refs.iter().map(String::as_str));
            let r = self.g_soft(&args)?;
            if r.exit_code != 0 && !r.stderr.to_lowercase().contains("already exists") {
                return pending(false, drive_error(&r.stderr).unwrap_or_else(|| app_err("err.uploadFailed", json!({ "details": r.stderr.trim() }))));
            }
            self.write_journal(&unlock, &[])?;
        }

        // 2. Only now: unlock.
        let mut changed_again = Vec::new();
        if journal.is_some() {
            static GONE: OnceLock<Regex> = OnceLock::new();
            let gone = GONE.get_or_init(|| Regex::new(r"(?i)no matching locks|lock .* not found|not locked").unwrap());
            let mut remaining = Vec::new();
            let mut last_err = String::new();
            let mut current: Option<Option<Vec<LockInfo>>> = None;
            static AGAIN: OnceLock<Regex> = OnceLock::new();
            let again = AGAIN.get_or_init(|| Regex::new(r"(?i)uncommitted changes").unwrap());
            // Checked here too: Git LFS misses changes to paths with spaces (it quotes them) and
            // would release the lock of a file that still holds newer changes.
            let modified = self.dirty_files().map(|(m, _)| m).unwrap_or_default();
            for p in unlock.drain(..) {
                if modified.contains(&p) {
                    changed_again.push(p);
                    continue;
                }
                let mut r = self.lfs_lock(&["lfs", "unlock", &p])?;
                if r.exit_code != 0 && !self.dir.join(&p).exists() {
                    // Moved or deleted: unlock by lock id, which does not need the file.
                    let cur = current.get_or_insert_with(|| self.locks().ok());
                    let lock = cur.as_ref().and_then(|ls| ls.iter().find(|l| l.path == p && l.owner == self.opts.me)).cloned();
                    if cur.is_some() && lock.is_none() {
                        continue;
                    }
                    if let Some(l) = lock {
                        r = self.lfs_lock(&["lfs", "unlock", "--id", &l.id])?;
                    }
                }
                if r.exit_code == 0 || gone.is_match(&r.stderr) {
                    continue;
                }
                // Git LFS keeps the lock of a file that differs from what was checked in: it was
                // changed again after the upload (for example saved by SolidWorks when it was
                // closed). Releasing it would strand those changes, so the file stays checked out
                // by me and is no longer part of this upload, which is done (#11).
                if again.is_match(&r.stderr) {
                    changed_again.push(p);
                    continue;
                }
                remaining.push(p);
                last_err = r.stderr.trim().to_string();
            }
            self.write_journal(&remaining, &[])?;
            if !remaining.is_empty() {
                return pending(true, app_err("err.uploadedButUnlockFailed", json!({ "details": last_err })));
            }
        }
        let _ = self.enforce_read_only(None);
        Ok(CheckinResult::Done { commit: None, property_problems: vec![], changed_again })
    }

    // ----- Undo check-out -----

    /// Releases the locks. If a file is modified, `discard_changes` is required (the changes are
    /// then saved as a backup copy before the file is restored).
    pub fn undo_checkout(&self, paths: &[String], discard_changes: bool) -> Res<Value> {
        self.serial(|| {
            let waiting: Vec<String> = self.read_journal().map(|j| {
                let unlock: Vec<&str> = j["unlock"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
                paths.iter().filter(|p| unlock.contains(&p.as_str())).cloned().collect()
            }).unwrap_or_default();
            if !waiting.is_empty() {
                return Err(app_err("err.waitingForUpload", json!({ "paths": waiting.join(", ") })));
            }
            let (modified, _) = self.dirty_files()?;
            let changed: Vec<String> = paths.iter().filter(|p| modified.contains(*p)).cloned().collect();
            if !changed.is_empty() && !discard_changes {
                return Ok(json!({ "ok": false, "modified": changed }));
            }
            let mut out = json!({ "ok": true });
            if !changed.is_empty() {
                out["backupDir"] = json!(self.backup(&changed)?);
                for p in &changed {
                    self.force_restore(p)?;
                }
            }
            static GONE: OnceLock<Regex> = OnceLock::new();
            let gone = GONE.get_or_init(|| Regex::new(r"(?i)no matching locks|not locked").unwrap());
            for p in paths {
                let r = self.lfs_lock(&["lfs", "unlock", p])?;
                if r.exit_code != 0 && !gone.is_match(&r.stderr) {
                    return Err(app_err("err.cannotUnlock", json!({ "path": p, "details": r.stderr.trim() })));
                }
            }
            self.enforce_read_only(None)?;
            Ok(out)
        })
    }

    // ----- Force unlock -----

    /// Releases someone else's lock (GitHub only allows it for admins).
    pub fn force_unlock(&self, p: &str) -> Res<LockInfo> {
        self.serial(|| {
            self.assert_writable()?;
            let lock = self.locks()?.into_iter().find(|l| l.path == p).ok_or_else(|| app_err("err.notCheckedOut", json!({ "path": p })))?;
            let args = ["lfs", "unlock", "--force", "--id", lock.id.as_str()];
            let r = self.lfs_lock(&args)?;
            if r.exit_code != 0 {
                return Err(GitError { args: args.iter().map(|a| a.to_string()).collect(), exit_code: r.exit_code, stdout: r.stdout, stderr: r.stderr }.into());
            }
            self.enforce_read_only(None)?;
            Ok(lock)
        })
    }

    // ----- Add files -----

    /// Copies files into the vault. They are checked in with checkin(). Never overwrites.
    pub fn add_files(&self, sources: &[PathBuf], dest_folder: &str) -> Res<Vec<String>> {
        self.serial(|| {
            self.assert_writable()?;
            let target = lexical_join(&self.dir, dest_folder);
            if !target.starts_with(&self.dir) {
                return Err(Error::app("err.targetOutsideVault"));
            }
            std::fs::create_dir_all(&target)?;
            let rel = |abs: &Path| abs.strip_prefix(&self.dir).unwrap_or(abs).to_string_lossy().replace('\\', "/");
            let kept: Vec<&PathBuf> = sources.iter().filter(|s| !file_name(s).starts_with("~$")).collect();
            for src in &kept {
                let dst = target.join(file_name(src));
                if dst.exists() {
                    return Err(app_err("err.fileExists", json!({ "path": rel(&dst) })));
                }
            }
            let names: Vec<String> = kept.iter().map(|s| file_name(s)).collect();
            check_sizes(&kept.iter().map(|s| s.to_path_buf()).collect::<Vec<_>>(), &names)?;
            let mut added = Vec::new();
            for src in kept {
                let dst = target.join(file_name(src));
                // Never overwrite (COPYFILE_EXCL in 1.x).
                let mut out = std::fs::OpenOptions::new().write(true).create_new(true).open(&dst)?;
                std::io::copy(&mut std::fs::File::open(src)?, &mut out)?;
                drop(out);
                set_writable(&dst, std::fs::metadata(&dst)?.permissions(), true)?;
                added.push(rel(&dst));
            }
            Ok(added)
        })
    }

    /// A PDF in the vault, for showing it (wish 4): the file on this computer, or else the version
    /// on the server. None when it is not a PDF or bigger than 60 MB.
    pub fn pdf_data(&self, p: &str) -> Res<Option<Vec<u8>>> {
        const MAX: u64 = 60 * 1024 * 1024;
        if !p.to_lowercase().ends_with(".pdf") || p.contains("..") {
            return Ok(None);
        }
        let f = self.dir.join(p);
        if let Ok(m) = std::fs::metadata(&f) {
            return Ok((m.len() <= MAX).then(|| std::fs::read(&f)).transpose()?);
        }
        // Not downloaded here: the server's version, through Git LFS, into a file of our own.
        let spec = format!("{}:{p}", self.upstream_or_head());
        let pointer = self.g_soft(&["cat-file", "-p", &spec])?;
        if pointer.exit_code != 0 {
            return Ok(None);
        }
        let size = pointer.stdout.lines().find_map(|l| l.strip_prefix("size ").and_then(|n| n.trim().parse::<u64>().ok()));
        if size.is_some_and(|n| n > MAX) {
            return Ok(None);
        }
        let tmp = self.dir.join(".git").join("minivault").join("pdf-preview.pdf");
        std::fs::create_dir_all(tmp.parent().unwrap())?;
        let _ = std::fs::remove_file(&tmp);
        let commit = self.g(&["rev-parse", self.upstream_or_head()])?.stdout.trim().to_string();
        self.extract(p, &commit, &tmp, true)?;
        let bytes = std::fs::read(&tmp)?;
        let _ = std::fs::remove_file(&tmp);
        Ok((bytes.len() as u64 <= MAX).then_some(bytes))
    }

    /// Parts and assemblies that SolidWorks files among `paths` use but that are not in the vault
    /// (wish 3): referenced from outside it, for example from another project folder. `here`:
    /// the file is on this computer where SolidWorks found it, so it can be brought in.
    pub fn outside_references(&self, paths: &[String]) -> Res<Vec<Value>> {
        let mut names: HashSet<String> = split_z(&self.g(&["ls-tree", "-r", "--name-only", "-z", self.upstream_or_head()])?.stdout)
            .into_iter()
            .chain(self.dirty_files()?.1)
            .map(|p| p.rsplit('/').next().unwrap_or(&p).to_lowercase())
            .collect();
        let mut out = Vec::new();
        for p in paths.iter().filter(|p| matches!(crate::structure::kind_of(p), Some("assembly" | "drawing"))) {
            let Ok(bytes) = std::fs::read(self.dir.join(p)) else { continue };
            let base = p.rsplit('/').next().unwrap_or(p);
            for r in crate::solidworks::read_solidworks(&bytes, base).references {
                if r.kind == "drawing" || !names.insert(r.name.to_lowercase()) {
                    continue;
                }
                let stored = PathBuf::from(&r.stored_path);
                let here = stored.is_absolute() && stored.is_file() && !stored.starts_with(&self.dir);
                out.push(json!({ "from": p, "name": r.name, "storedPath": r.stored_path, "kind": r.kind, "here": here }));
            }
        }
        Ok(out)
    }

    /// Copies files of the vault into a folder of it as new files, to be checked in (wish 8).
    /// Never overwrites: a name that is taken gets " (copy)", " (copy 2)" and so on. Returns the
    /// new files.
    pub fn copy_files(&self, paths: &[String], dest_folder: &str) -> Res<Vec<String>> {
        self.serial(|| {
            self.assert_writable()?;
            let dest = clean_folder(dest_folder).ok_or_else(|| Error::app("err.badFolderName"))?;
            let tracked: HashSet<String> = split_z(&self.g(&["ls-files", "-z"])?.stdout).into_iter().collect();
            for p in paths {
                if p.contains("..") || !self.dir.join(p).is_file() {
                    return Err(app_err("err.notDownloaded", json!({ "path": p })));
                }
            }
            check_sizes(&paths.iter().map(|p| self.dir.join(p)).collect::<Vec<_>>(), paths)?;
            if !dest.is_empty() {
                self.include_in_sparse(&dest)?;
                std::fs::create_dir_all(self.dir.join(&dest))?;
            }
            let mut taken: HashSet<String> = tracked;
            let mut added = Vec::new();
            for p in paths {
                let name = p.rsplit('/').next().unwrap_or(p);
                let (stem, ext) = match name.rfind('.') {
                    Some(i) if i > 0 => (&name[..i], &name[i..]),
                    _ => (name, ""),
                };
                let at = |n: &str| if dest.is_empty() { n.to_string() } else { format!("{dest}/{n}") };
                let mut to = at(name);
                let mut i = 1;
                while taken.contains(&to) || self.dir.join(&to).exists() {
                    to = at(&if i == 1 { format!("{stem} (copy){ext}") } else { format!("{stem} (copy {i}){ext}") });
                    i += 1;
                }
                let dst = self.dir.join(&to);
                let mut out = std::fs::OpenOptions::new().write(true).create_new(true).open(&dst)?;
                std::io::copy(&mut std::fs::File::open(self.dir.join(p))?, &mut out)?;
                drop(out);
                set_writable(&dst, std::fs::metadata(&dst)?.permissions(), true)?;
                taken.insert(to.clone());
                added.push(to);
            }
            Ok(added)
        })
    }

    fn assert_writable(&self) -> Res<()> {
        if self.is_view_only() {
            return Err(Error::app("err.viewOnly"));
        }
        Ok(())
    }

    // ----- View only -----

    /// A view-only vault downloads no files: it shows the list, structure and board, nothing else.
    // ----- Activity -----

    /// The latest check-ins and released revisions, newest first.
    pub fn activity(&self, limit: usize) -> Res<Vec<Value>> {
        self.serial(|| {
            let n = format!("-n{limit}");
            let r = self.g_soft(&["-c", "core.quotepath=off", "log", self.upstream_or_head(), &n, "--name-status", "-M", "--format=%x1e%H%x1f%an%x1f%aI%x1f%B%x1d"])?;
            let mut out: Vec<Value> = Vec::new();
            for rec in r.stdout.split('\x1e') {
                let Some((head, body)) = rec.split_once('\x1d') else { continue };
                let h: Vec<&str> = head.split('\x1f').collect();
                let mut files = Vec::new();
                for line in body.split('\n') {
                    let parts: Vec<&str> = line.split('\t').collect();
                    if parts.len() < 2 {
                        continue;
                    }
                    let p = parts[parts.len() - 1];
                    if p == ".gitattributes" || p == ".gitignore" {
                        continue;
                    }
                    files.push(match parts[0].chars().next() {
                        Some('R') => json!({ "path": p, "change": "moved", "from": parts[1] }),
                        Some('A') => json!({ "path": p, "change": "added" }),
                        Some('D') => json!({ "path": p, "change": "deleted" }),
                        _ => json!({ "path": p, "change": "changed" }),
                    });
                }
                if files.is_empty() {
                    continue;
                }
                let get = |i: usize| h.get(i).copied().unwrap_or("");
                out.push(json!({ "kind": "commit", "date": get(2), "author": get(1), "message": get(3).trim(), "files": files, "commit": get(0) }));
            }
            let count = format!("--count={limit}");
            let tags = self.g_soft(&["for-each-ref", "--sort=-taggerdate", &count, "--format=%(refname)%00%(taggerdate:iso-strict)%00%(taggername)%00%(*objectname)%00%(contents)%1e", "refs/tags/rev/"])?;
            static MOVED: OnceLock<Regex> = OnceLock::new();
            let moved = MOVED.get_or_init(|| Regex::new(r"\(Moved from .*\.\)\s*$").unwrap());
            for rec in tags.stdout.split('\x1e') {
                let rec = rec.strip_prefix('\n').unwrap_or(rec);
                let f: Vec<&str> = rec.split('\0').collect();
                let get = |i: usize| f.get(i).copied().unwrap_or("");
                let Some((path, letter)) = (!get(0).is_empty()).then(|| parse_revision_tag(get(0))).flatten() else { continue };
                if get(1).is_empty() {
                    continue;
                }
                // Revisions copied when a file was moved are not new releases.
                if moved.is_match(get(4)) {
                    continue;
                }
                let message = get(4).split("\n\n").skip(1).collect::<Vec<_>>().join("\n\n").trim().to_string();
                out.push(json!({ "kind": "release", "date": get(1), "author": get(2), "revision": letter, "commit": get(3), "message": message, "files": [{ "path": path, "change": "changed" }] }));
            }
            // Stable, as Array.prototype.sort in 1.x.
            out.sort_by_key(|e| std::cmp::Reverse(iso_ms(e["date"].as_str().unwrap_or(""))));
            out.truncate(limit);
            Ok(out)
        })
    }

    // ----- Sizes and storage -----

    /// Storage used in Git LFS, counted from the history (each version's pointer holds its size),
    /// and on this computer.
    pub fn storage(&self) -> Res<Value> {
        self.serial(|| {
            let refs = self.g_soft(&["for-each-ref", "--format=%(objectname)"])?.stdout;
            let head = self.g_soft(&["rev-parse", "--verify", "--quiet", "HEAD"])?.stdout;
            let key = format!("{refs}{head}");
            let cached = self.storage_cache.lk().as_ref().filter(|(k, _)| *k == key).map(|(_, v)| v.clone());
            let mut value = match cached {
                Some(v) => v,
                None => {
                    let v = if head.trim().is_empty() { json!({ "lfsBytes": 0, "versions": 0, "files": [] }) } else { self.count_lfs()? };
                    *self.storage_cache.lk() = Some((key, v.clone()));
                    v
                }
            };
            value["localBytes"] = json!(dir_size(&self.dir.join(".git/lfs/objects")));
            value["snapshotBytes"] = json!(dir_size(&self.snapshot_dir("")));
            Ok(value)
        })
    }

    fn count_lfs(&self) -> Res<Value> {
        let specs: Vec<String> = LOCKABLE_EXTENSIONS.iter().map(|e| format!(":(icase)*.{e}")).collect();
        let mut args = vec!["log", "--all", "--format=", "-p", "-U0", "--no-ext-diff", "--no-textconv", "--no-renames", "--diff-filter=AM", "--"];
        args.extend(specs.iter().map(String::as_str));
        let r = self.g(&args)?;
        let pointers = lfs_pointers(&r.stdout);
        let mut by_file: Vec<(String, u64, u64)> = Vec::new();
        let mut lfs_bytes = 0;
        for (_, size, p) in &pointers {
            lfs_bytes += size;
            match by_file.iter_mut().find(|e| &e.0 == p) {
                Some(e) => {
                    e.1 += size;
                    e.2 += 1;
                }
                None => by_file.push((p.clone(), *size, 1)),
            }
        }
        by_file.sort_by(|a, b| b.1.cmp(&a.1));
        by_file.truncate(12);
        let files: Vec<Value> = by_file.into_iter().map(|(p, b, v)| json!({ "path": p, "bytes": b, "versions": v })).collect();
        Ok(json!({ "lfsBytes": lfs_bytes, "versions": pointers.len(), "files": files }))
    }

    /// Deletes copies of older versions from this computer (Git LFS prune). Only versions that are
    /// on the server are deleted; the current versions stay. Returns the bytes freed.
    pub fn clean_local(&self) -> Res<u64> {
        self.serial(|| {
            let dir = self.dir.join(".git/lfs/objects");
            let before = dir_size(&dir);
            let r = self.g_soft(&["lfs", "prune", "--verify-remote"])?;
            if r.exit_code != 0 {
                // Nothing is deleted when a version is not on the server (e.g. a check-in waiting for upload).
                if format!("{}{}", r.stderr, r.stdout).to_lowercase().contains("missing on remote") {
                    return Err(Error::app("err.cleanNotOnServer"));
                }
                return Err(GitError { args: vec!["lfs".into(), "prune".into()], exit_code: r.exit_code, stdout: r.stdout, stderr: r.stderr }.into());
            }
            Ok(before.saturating_sub(dir_size(&dir)))
        })
    }

    // ----- Intermediate versions (this computer only) -----

    fn snapshot_dir(&self, id: &str) -> PathBuf {
        let d = self.dir.join(".git").join("minivault").join("snapshots");
        if id.is_empty() { d } else { d.join(id) }
    }

    /// Saves a copy of the files on this computer only. Nothing is uploaded.
    pub fn save_snapshot(&self, paths: &[String], note: &str) -> Res<Value> {
        self.serial(|| {
            self.assert_writable()?;
            let stamp = crate::iso_now().replace([':', '.'], "-");
            let mut id = stamp.clone();
            let mut n = 1;
            while self.snapshot_dir(&id).exists() {
                id = format!("{stamp}-{n}");
                n += 1;
            }
            let mut files = Vec::new();
            for p in paths {
                let src = self.dir.join(p);
                if !src.exists() {
                    continue;
                }
                let dst = self.snapshot_dir(&id).join("files").join(p);
                if let Some(parent) = dst.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::copy(&src, &dst)?;
                files.push(json!({ "path": p, "size": std::fs::metadata(&dst)?.len() }));
            }
            if files.is_empty() {
                return Err(Error::app("err.nothingToSnapshot"));
            }
            let snap = json!({ "id": id, "date": crate::iso_now(), "note": note.trim(), "files": files });
            std::fs::write(self.snapshot_dir(&id).join("snapshot.json"), serde_json::to_string_pretty(&snap).unwrap())?;
            Ok(snap)
        })
    }

    /// Intermediate versions, newest first.
    pub fn snapshots(&self) -> Vec<Value> {
        let mut out: Vec<Value> = std::fs::read_dir(self.snapshot_dir(""))
            .map(|d| {
                d.flatten()
                    .filter_map(|e| serde_json::from_str::<Value>(&std::fs::read_to_string(e.path().join("snapshot.json")).ok()?).ok())
                    .collect()
            })
            .unwrap_or_default();
        out.sort_by(|a, b| b["date"].as_str().cmp(&a["date"].as_str()));
        out
    }

    /// Puts a file back as it was in an intermediate version. The file must be checked out by
    /// me; the current file is backed up first.
    pub fn restore_snapshot(&self, id: &str, p: &str) -> Res<String> {
        self.serial(|| {
            self.assert_writable()?;
            let src = self.snapshot_dir(&base_name(id)).join("files").join(p);
            if id.is_empty() || !src.exists() {
                return Err(Error::app("err.snapshotMissing"));
            }
            if !self.locks()?.iter().any(|l| l.path == p && l.owner == self.opts.me) {
                return Err(app_err("err.notCheckedOutByYou", json!({ "path": p })));
            }
            let backup_dir = self.backup(&[p.to_string()])?;
            let dst = self.dir.join(p);
            if let Some(parent) = dst.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::copy(&src, &dst)?;
            Ok(backup_dir)
        })
    }

    /// Deletes intermediate versions (all of them when `ids` is None).
    pub fn delete_snapshots(&self, ids: Option<&[String]>) {
        let list: Vec<String> = match ids {
            Some(l) => l.to_vec(),
            None => std::fs::read_dir(self.snapshot_dir("")).map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect()).unwrap_or_default(),
        };
        for id in list {
            let name = base_name(&id);
            if !name.is_empty() {
                let _ = std::fs::remove_dir_all(self.snapshot_dir(&name));
            }
        }
    }

    // ----- View only switch -----

    /// Marks a vault the Beta build cloned (see crate::paths::is_beta_clone).
    pub fn mark_beta_clone(&self) -> Res<()> {
        self.g(&["config", "--local", "minivault.betaClone", "true"])?;
        Ok(())
    }

    /// Turns view-only on (removes the files from this computer; refused while there are local
    /// changes, uploads waiting or files checked out by me) or off (downloads everything again).
    pub fn set_view_only(&self, on: bool) -> Res<()> {
        self.serial(|| {
            if on == self.is_view_only() {
                return Ok(());
            }
            if on {
                let (modified, untracked) = self.dirty_files()?;
                let mine: Vec<String> = self.locks().unwrap_or_default().into_iter().filter(|l| l.owner == self.opts.me).map(|l| l.path).collect();
                let mut blocking: Vec<String> = modified.into_iter().chain(untracked).chain(self.changed_locally_committed()?).chain(mine).collect();
                blocking.sort();
                blocking.dedup();
                if !blocking.is_empty() {
                    let more = if blocking.len() > 10 { " …" } else { "" };
                    return Err(app_err("err.viewOnlyBlocked", json!({ "paths": format!("{}{more}", blocking[..blocking.len().min(10)].join(", ")) })));
                }
                self.g(&["config", "--local", "minivault.viewOnly", "true"])?;
                let mut args = vec!["sparse-checkout", "set", "--no-cone", "--"];
                args.extend(VIEW_ONLY_PATTERNS);
                self.g(&args)?;
            } else {
                self.g_soft(&["config", "--local", "--unset", "minivault.viewOnly"])?;
                self.g(&["sparse-checkout", "disable"])?;
                *self.view_only.lk() = Some(false);
                self.enforce_read_only(None)?;
            }
            *self.view_only.lk() = Some(on);
            Ok(())
        })
    }

    pub fn is_view_only(&self) -> bool {
        let mut flag = self.view_only.lk();
        if flag.is_none() {
            let r = self.g_soft(&["config", "--bool", "minivault.viewOnly"]);
            *flag = Some(r.map_or(false, |r| r.stdout.trim() == "true"));
        }
        flag.unwrap_or(false)
    }
}

/// What "get latest" (and updating single files) did. As GetLatestResult in 1.x.
#[derive(Clone, Debug, PartialEq)]
pub enum GetLatestResult {
    Done { updated: Vec<String>, backup_dir: Option<String> },
    /// Local changes would be overwritten.
    LocalChanges { conflicts: Vec<String> },
    /// Files are open in another program (Windows).
    FilesInUse { in_use: Vec<String> },
}

impl GetLatestResult {
    pub fn to_json(&self) -> Value {
        match self {
            Self::Done { updated, backup_dir } => {
                let mut v = json!({ "ok": true, "updated": updated });
                if let Some(d) = backup_dir {
                    v["backupDir"] = json!(d);
                }
                v
            }
            Self::LocalChanges { conflicts } => json!({ "ok": false, "reason": "local-changes", "conflicts": conflicts }),
            Self::FilesInUse { in_use } => json!({ "ok": false, "reason": "files-in-use", "inUse": in_use }),
        }
    }
}

/// What repair() did.
#[derive(Clone, Debug, PartialEq)]
pub struct Repaired {
    pub repaired: bool,
    pub backup_dir: Option<String>,
}

impl Repaired {
    pub fn to_json(&self) -> Value {
        let mut v = json!({ "repaired": self.repaired });
        if let Some(d) = &self.backup_dir {
            v["backupDir"] = json!(d);
        }
        v
    }
}

/// A file that could not be checked out.
#[derive(Clone, Debug)]
pub struct CheckoutFailure {
    pub path: String,
    pub owner: Option<String>,
    pub error: Error,
}

/// What checkout() did. As CheckoutResult in 1.x.
#[derive(Clone, Debug, Default)]
pub struct CheckoutResult {
    pub locked: Vec<String>,
    pub failed: Vec<CheckoutFailure>,
    /// Set if getting the latest version was stopped by local changes or open files.
    pub blocked: Option<GetLatestResult>,
}

impl CheckoutResult {
    /// The view the UI gets (1.x's api.checkout, before the SolidWorks part).
    pub fn to_json(&self) -> Value {
        let failed: Vec<Value> = self
            .failed
            .iter()
            .map(|f| {
                let mut v = json!({ "path": f.path });
                if let Some(o) = &f.owner {
                    v["owner"] = json!(o);
                }
                v["error"] = f.error.info();
                v
            })
            .collect();
        let mut v = json!({ "locked": self.locked, "failed": failed });
        if let Some(b) = &self.blocked {
            v["blocked"] = b.to_json();
        }
        v
    }
}

/// What checkin() and resume_pending() did.
#[derive(Clone, Debug)]
pub enum CheckinResult {
    /// `property_problems`: SolidWorks files whose version could not be written (path, error).
    /// `changed_again`: uploaded, but changed again here afterwards, so still checked out by me (#11).
    Done { commit: Option<String>, property_problems: Vec<(String, String)>, changed_again: Vec<String> },
    /// Checked in here but not finished: uploading (`uploaded` false) or unlocking failed.
    Pending { uploaded: bool, error: Error },
}

impl CheckinResult {
    /// The view the UI gets (checkinView in 1.x).
    pub fn to_json(&self) -> Value {
        match self {
            Self::Done { property_problems, changed_again, .. } => {
                let mut v = json!({ "status": "done" });
                if !property_problems.is_empty() {
                    v["propertyProblems"] = problems_json(property_problems);
                }
                if !changed_again.is_empty() {
                    v["changedAgain"] = json!(changed_again);
                }
                v
            }
            Self::Pending { uploaded, error } => json!({ "status": "pending", "uploaded": uploaded, "error": error.info() }),
        }
    }
}

pub fn problems_json(list: &[(String, String)]) -> Value {
    json!(list.iter().map(|(p, e)| json!({ "path": p, "error": e })).collect::<Vec<_>>())
}

/// An error kept for "pending": MiniVault's own errors stay, anything else is an upload error.
fn to_vault_error(e: Error) -> Error {
    match e {
        Error::App { .. } => e,
        other => app_err("err.uploadFailed", json!({ "details": other.to_string() })),
    }
}

/// path.basename for an id from the UI, so it cannot reach outside the snapshot folder.
fn base_name(s: &str) -> String {
    s.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("").to_string()
}

/// Sum of the file sizes in a folder and below (0 when it does not exist).
fn dir_size(dir: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    rd.flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => dir_size(&e.path()),
            Ok(t) if t.is_file() => e.metadata().map(|m| m.len()).unwrap_or(0),
            _ => 0,
        })
        .sum()
}

/// Milliseconds since 1970 of an ISO 8601 time with an offset ("2026-12-10T20:01:02+01:00" or
/// "...Z"), as Date.parse. Unreadable times sort last (0).
pub fn iso_ms(s: &str) -> i64 {
    let num = |a: usize, b: usize| s.get(a..b).and_then(|x| x.parse::<i64>().ok());
    let (Some(y), Some(mo), Some(d), Some(h), Some(mi), Some(sec)) = (num(0, 4), num(5, 7), num(8, 10), num(11, 13), num(14, 16), num(17, 19)) else { return 0 };
    let mut rest = &s[19..];
    let mut ms = 0;
    if let Some(frac) = rest.strip_prefix('.') {
        let digits: String = frac.chars().take_while(char::is_ascii_digit).collect();
        ms = format!("{digits:0<3}")[..3].parse().unwrap_or(0);
        rest = &frac[digits.len()..];
    }
    let offset_min = match rest.as_bytes().first() {
        Some(b'+') | Some(b'-') => {
            let sign = if rest.starts_with('-') { -1 } else { 1 };
            let oh: i64 = rest.get(1..3).and_then(|x| x.parse().ok()).unwrap_or(0);
            let om: i64 = rest.get(4..6).and_then(|x| x.parse().ok()).unwrap_or(0);
            sign * (oh * 60 + om)
        }
        _ => 0,
    };
    // Days from 1970-01-01 (Howard Hinnant's days_from_civil).
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * (if mo > 2 { mo - 3 } else { mo + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    ((days * 86400 + h * 3600 + mi * 60 + sec) - offset_min * 60) * 1000 + ms
}

fn file_name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// `base/rel` with `.` and `..` resolved without touching the disk (path.join in Node).
fn lexical_join(base: &Path, rel: &str) -> PathBuf {
    let mut out = base.to_path_buf();
    for c in Path::new(rel).components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::Normal(n) => out.push(n),
            std::path::Component::RootDir | std::path::Component::Prefix(_) => out = PathBuf::from(c.as_os_str()),
            std::path::Component::CurDir => {}
        }
    }
    out
}

/// GitHub's size limits (src/core/limits.ts).
const LFS_MAX_BYTES: u64 = 5 * 1024 * 1024 * 1024;
const GIT_MAX_BYTES: u64 = 100 * 1024 * 1024;

/// 1536 -> "1.50 KB" (1024-based), as formatBytes in 1.x.
pub fn format_bytes(n: u64) -> String {
    let units = ["B", "KB", "MB", "GB", "TB"];
    let mut v = n as f64;
    let mut i = 0;
    while v >= 1024.0 && i < units.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    let s = if i == 0 {
        n.to_string()
    } else if v >= 100.0 {
        format!("{v:.0}")
    } else if v >= 10.0 {
        format!("{v:.1}")
    } else {
        format!("{v:.2}")
    };
    format!("{s} {}", units[i])
}

/// Refuses files GitHub would not accept. `names` = how to name each file in the error.
fn check_sizes(files: &[PathBuf], names: &[String]) -> Res<()> {
    for (f, name) in files.iter().zip(names) {
        let size = std::fs::metadata(f).map(|m| m.len()).unwrap_or(0);
        let lfs = is_lockable(&f.to_string_lossy());
        if size > if lfs { LFS_MAX_BYTES } else { GIT_MAX_BYTES } {
            let key = if lfs { "err.fileTooLargeLfs" } else { "err.fileTooLargeGit" };
            return Err(app_err(key, json!({ "path": name, "size": format_bytes(size) })));
        }
    }
    Ok(())
}

enum Replay {
    Done,
    InUse(Vec<String>),
    Failed(String),
}

struct LogEntry {
    commit: String,
    author: String,
    date: String,
    message: String,
    path: String,
    moved: bool,
}

/// One version of a file in its history (HistoryEntry in 1.x, same JSON key order).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct HistoryEntry {
    pub commit: String,
    pub author: String,
    pub date: String,
    pub message: String,
    /// Where the file was in this version (differs from today's path if it was moved).
    pub path: String,
    /// Only moved in this version; the content did not change.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub moved: bool,
    pub revisions: Vec<String>,
    /// The version as shown, e.g. "B.2" (see version_label).
    pub label: String,
}

/// A released revision, saved for a supplier (ExportRow in 1.x).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRow {
    pub path: String,
    pub revision: String,
    pub released_at: String,
    pub released_by: String,
    pub comment: String,
    pub commit: String,
}

/// "B.2" for the second version after revision B; "B" for the release itself (labels.ts).
pub fn version_label(revision: Option<&str>, version: Option<u64>) -> String {
    match (revision, version) {
        (r, None) => r.unwrap_or("–").to_string(),
        (Some(r), Some(0)) => r.to_string(),
        (r, Some(v)) => format!("{}.{v}", r.unwrap_or("–")),
    }
}


/// `ls-tree -z` lines "<mode> blob <hash>\t<path>".
fn parse_ls_tree(out: &str) -> HashMap<String, String> {
    let mut m = HashMap::new();
    for e in split_z(out) {
        let Some((head, p)) = e.split_once('\t') else { continue };
        let f: Vec<&str> = head.split(' ').collect();
        if f.len() == 3 && f[1] == "blob" {
            m.insert(p.to_string(), f[2].to_string());
        }
    }
    m
}

/// Makes a file writable or read-only, as `fs.chmod(mode | 0o200)` or `fs.chmod(mode & ~0o222)`.
fn set_writable(abs: &Path, perms: std::fs::Permissions, writable: bool) -> Res<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = perms.mode();
        if ((mode & 0o200) != 0) != writable {
            let next = if writable { mode | 0o200 } else { mode & !0o222 };
            std::fs::set_permissions(abs, std::fs::Permissions::from_mode(next))?;
        }
    }
    #[cfg(not(unix))]
    {
        // Node's chmod on Windows sets or clears the read-only attribute from the 0o200 bit.
        if perms.readonly() == writable {
            let mut p = perms;
            p.set_readonly(!writable);
            std::fs::set_permissions(abs, p)?;
        }
    }
    Ok(())
}

/// Close to `a.localeCompare(b)` for paths: case is only a tie-breaker.
fn locale_compare(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| b.cmp(a))
}

/// The vault as the UI's StatusView needs it, with `names` and `checkedAt` added by the caller.
pub fn status_json(s: &VaultStatus) -> Map<String, Value> {
    match serde_json::to_value(s) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    }
}

/// Every LFS version that `git log -p` shows as added or changed: (oid, size, path), each oid once,
/// in the order they appear. Reads the pointer files' `+oid sha256:` and `+size` lines.
pub(crate) fn lfs_pointers(text: &str) -> Vec<(String, u64, String)> {
    let mut out: Vec<(String, u64, String)> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let (mut file, mut oid) = (String::new(), String::new());
    for line in text.split('\n') {
        if let Some(f) = line.strip_prefix("+++ ") {
            file = f.strip_prefix("b/").unwrap_or(f).trim_end_matches('\t').to_string();
            oid.clear();
        } else if let Some(o) = line.strip_prefix("+oid sha256:") {
            oid = o.trim().to_string();
        } else if let Some(size) = line.strip_prefix("+size ") {
            if !oid.is_empty() {
                if seen.insert(oid.clone()) {
                    out.push((oid.clone(), size.trim().parse().unwrap_or(0), file.clone()));
                }
                oid.clear();
            }
        }
    }
    out
}
