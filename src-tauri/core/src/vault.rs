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

use crate::error::Error;
use crate::git::{git, retry_ref_race, GitAuth, GitContext, GitError, GitIdentity, RunOptions, RunResult};
use base64::Engine;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

pub const LOCKABLE_EXTENSIONS: [&str; 6] = ["sldprt", "sldasm", "slddrw", "step", "stp", "pdf"];
pub const REMOTE: &str = "origin";
pub const BRANCH: &str = "main";
const UPSTREAM: &str = "origin/main";

type Res<T> = Result<T, Error>;

fn app_err(key: &str, params: Value) -> Error {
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
            http,
        }
    }

    // ----- Create / clone -----

    /// Clones an existing vault. If the remote is empty it is initialized with .gitattributes
    /// and .gitignore. `folders` = download only these folders.
    pub fn clone_vault(remote_url: &str, dir: &Path, opts: VaultOptions, folders: Option<&[String]>, view_only: bool) -> Res<Vault> {
        if dir.exists() && std::fs::read_dir(dir).map(|mut d| d.next().is_some()).unwrap_or(false) {
            return Err(app_err("err.folderNotEmpty", json!({ "dir": dir.to_string_lossy() })));
        }
        std::fs::create_dir_all(dir)?;
        let v = Vault::new(dir, opts);
        git(&["clone", "--no-checkout", "--origin", REMOTE, remote_url, "."], dir, &v.ctx(), &RunOptions::default())?;
        v.configure()?;

        if !v.has_upstream() {
            v.initialize_empty()?;
            return Ok(v);
        }
        // Following a vault's Google Drive storage comes with phase 4.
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

    /// Without Google Drive storage (phase 4) every trace of it is removed, as in 1.x.
    fn configure_storage(&self) -> Res<()> {
        let cfg_file = self.dir.join(".git").join("minivault-drive.json");
        if !cfg_file.exists() {
            return Ok(());
        }
        self.g_soft(&["config", "--local", "--unset", "lfs.standalonetransferagent"])?;
        self.g_soft(&["config", "--local", "--remove-section", "lfs.customtransfer.minivault-drive"])?;
        let _ = std::fs::remove_file(cfg_file);
        Ok(())
    }

    /// Where this computer stores file contents now (Google Drive comes with phase 4).
    pub fn storage_kind(&self) -> &'static str {
        "github-lfs"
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
        let token = self.opts.token.lock().unwrap().clone();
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
        let token = self.opts.token.lock().unwrap().clone();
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
        if let Some((k, counts)) = self.version_cache.lock().unwrap().as_ref() {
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
        *self.version_cache.lock().unwrap() = Some((key, counts.clone()));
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
                // Putting back this computer's versions after a failed download from Google Drive
                // comes with phase 4.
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
        self.dir.join(".git").join("minivault").join("backup").join(stamp)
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

    fn assert_writable(&self) -> Res<()> {
        if self.is_view_only() {
            return Err(Error::app("err.viewOnly"));
        }
        Ok(())
    }

    // ----- View only -----

    /// A view-only vault downloads no files: it shows the list, structure and board, nothing else.
    pub fn is_view_only(&self) -> bool {
        let mut flag = self.view_only.lock().unwrap();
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

enum Replay {
    Done,
    InUse(Vec<String>),
    Failed(String),
}

struct LogEntry {
    commit: String,
    #[allow(dead_code)]
    author: String,
    #[allow(dead_code)]
    date: String,
    #[allow(dead_code)]
    message: String,
    path: String,
    #[allow(dead_code)]
    moved: bool,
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
