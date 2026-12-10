//! Google Drive storage in a vault: Git LFS hands every upload and download to MiniVault's own
//! transfer agent (a standalone agent, so GitHub's LFS batch API is never called). Locks still
//! go to GitHub. Ported from the storage parts of src/core/vault.ts.

use super::{app_err, split_z, Res, Vault, REMOTE};
use crate::drive::{self, DriveClient, AGENT_FULL, AGENT_NAME, AGENT_NOT_SIGNED_IN};
use crate::error::Error;
use crate::git::GitError;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::OnceLock;

/// The transfer agent's settings file in .git.
const DRIVE_CONFIG_FILE: &str = "minivault-drive.json";

/// How this computer reaches the Drive folder a vault's storage.json names (None = it cannot).
pub type StorageFor = Box<dyn Fn(&Value) -> Option<Value> + Send + Sync>;

/// A clear error when Git LFS failed because of Google Drive.
pub fn drive_error(stderr: &str) -> Option<Error> {
    static M: OnceLock<Regex> = OnceLock::new();
    if let Some(c) = M.get_or_init(|| Regex::new(r"MiniVault: object ([0-9a-f]{64}) is not in the vault's Google Drive folder").unwrap()).captures(stderr) {
        return Some(app_err("err.driveObjectMissing", json!({ "oid": &c[1][..12] })));
    }
    if stderr.contains(AGENT_NOT_SIGNED_IN) {
        return Some(Error::app("err.driveNotSignedIn"));
    }
    if stderr.contains(AGENT_FULL) {
        return Some(Error::app("err.driveFull"));
    }
    None
}

impl Vault {
    /// Writes or removes the agent settings, as this computer's storage says.
    pub(super) fn configure_storage(&self) -> Res<()> {
        let cfg_file = self.dir.join(".git").join(DRIVE_CONFIG_FILE);
        let key = format!("lfs.customtransfer.{AGENT_NAME}");
        let drive = self.drive.lock().unwrap().clone();
        let Some(drive) = drive else {
            if !cfg_file.exists() {
                return Ok(());
            }
            self.g_soft(&["config", "--local", "--unset", "lfs.standalonetransferagent"])?;
            self.g_soft(&["config", "--local", "--remove-section", &key])?;
            let _ = std::fs::remove_file(cfg_file);
            return Ok(());
        };
        crate::files::write_atomic(&cfg_file, &(serde_json::to_string_pretty(&drive).unwrap() + "\n"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&cfg_file, std::fs::Permissions::from_mode(0o600));
        }
        let (program, pre) = drive::agent_command();
        let q = |p: &std::path::Path| format!("\"{}\"", p.to_string_lossy().replace('\\', "/"));
        let mut args: Vec<String> = pre;
        args.push(format!("--config {}", q(&cfg_file)));
        let settings = [
            (format!("{key}.path"), program.to_string_lossy().into_owned()),
            (format!("{key}.args"), args.join(" ")),
            (format!("{key}.concurrent"), "true".into()),
            (format!("{key}.direction"), "both".into()),
            ("lfs.standalonetransferagent".into(), AGENT_NAME.into()),
        ];
        for (k, v) in settings {
            self.g(&["config", "--local", &k, &v])?;
        }
        Ok(())
    }

    /// Follows the storage the board names. `storage` = already read; otherwise the board is
    /// read (offline: the last download). True when this computer's setting changed.
    pub fn follow_storage(&self, storage: Option<&Value>) -> Res<bool> {
        let want = {
            let sf = self.storage_for.lock().unwrap();
            let Some(f) = sf.as_ref() else { return Ok(false) };
            let s = match storage {
                Some(s) => s.clone(),
                None => self.board()?.0.storage,
            };
            if s["kind"] == "google-drive" { f(&s) } else { None }
        };
        if want == *self.drive.lock().unwrap() {
            return Ok(false);
        }
        self.use_storage(want)?;
        Ok(true)
    }

    pub fn set_storage_for(&self, f: Option<StorageFor>) {
        *self.storage_for.lock().unwrap() = f;
    }

    /// "google-drive" or "github-lfs": where this computer stores file contents now.
    pub fn storage_kind(&self) -> &'static str {
        if self.drive.lock().unwrap().is_some() { "google-drive" } else { "github-lfs" }
    }

    /// Switches this computer to the vault's storage (None = GitHub LFS).
    pub fn use_storage(&self, drive: Option<Value>) -> Res<()> {
        *self.drive.lock().unwrap() = drive;
        self.serial(|| self.configure_storage())
    }

    /// After a download that failed half-way: puts this computer's versions back.
    pub(super) fn restore_from_head(&self, paths: &[String]) -> Res<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut args = vec!["ls-tree", "-r", "-z", "--name-only", "HEAD", "--"];
        args.extend(paths.iter().map(String::as_str));
        for p in split_z(&self.g_soft(&args)?.stdout) {
            if !self.dir.join(&p).exists() {
                self.g_soft(&["checkout", "HEAD", "--", &p])?;
            }
        }
        self.enforce_read_only(None)
    }

    /// The way back: copies every version of every file from the Drive folder to GitHub LFS.
    pub fn copy_to_github(&self) -> Res<usize> {
        self.serial(|| {
            if self.drive.lock().unwrap().is_none() {
                return Err(Error::app("err.driveNotUsed"));
            }
            let fetch = ["lfs", "fetch", "--all", REMOTE];
            let f = self.g_soft(&fetch)?;
            if f.exit_code != 0 {
                return Err(drive_error(&f.stderr).unwrap_or_else(|| GitError { args: fetch.iter().map(|s| s.to_string()).collect(), exit_code: f.exit_code, stdout: f.stdout, stderr: f.stderr }.into()));
            }
            let p = self.g_soft(&["-c", "lfs.standalonetransferagent=", "lfs", "push", "--all", REMOTE])?;
            if p.exit_code != 0 {
                return Err(app_err("err.uploadFailed", json!({ "details": p.stderr.trim() })));
            }
            Ok(drive::local_objects(&self.dir.join(".git")).len())
        })
    }

    /// Copies every version of every file from GitHub LFS to the Drive folder (run again after
    /// an interruption: objects already there are skipped).
    pub fn copy_to_drive(&self, client: &DriveClient, folder_id: &str, on_progress: &mut dyn FnMut(usize, usize)) -> Res<(usize, usize)> {
        self.serial(|| {
            let args = ["-c", "lfs.standalonetransferagent=", "lfs", "fetch", "--all", REMOTE];
            let r = self.g_soft(&args)?;
            if r.exit_code != 0 {
                return Err(GitError { args: args.iter().map(|s| s.to_string()).collect(), exit_code: r.exit_code, stdout: r.stdout, stderr: r.stderr }.into());
            }
            Ok(drive::copy_objects_to_drive(client, folder_id, &drive::local_objects(&self.dir.join(".git")), on_progress)?)
        })
    }
}
