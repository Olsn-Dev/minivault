//! Google Drive storage in a vault: Git LFS hands every upload and download to MiniVault's own
//! transfer agent (a standalone agent, so GitHub's LFS batch API is never called). Locks still
//! go to GitHub. Ported from the storage parts of src/core/vault.ts.

use crate::Lk;
use super::{app_err, split_z, Res, Vault, REMOTE};
use crate::drive::{self, DriveClient, AGENT_FULL, AGENT_NAME, AGENT_NOT_SIGNED_IN};
use crate::error::Error;
use crate::git::GitError;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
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

/// A version the history needs that the Drive folder does not hold for this Google account.
#[derive(Clone, Debug)]
pub struct MissingObject {
    pub oid: String,
    pub path: String,
    pub size: u64,
    /// This computer still has the file, so it can be sent again.
    pub on_this_computer: bool,
}

/// What `check_drive` found: every LFS version in the history against the Drive folder.
#[derive(Clone, Debug, Default)]
pub struct DriveCheck {
    pub total: usize,
    pub found: usize,
    pub missing: Vec<MissingObject>,
}

impl DriveCheck {
    /// For the UI: the counts and the first twenty missing versions (never the file contents).
    pub fn to_json(&self) -> Value {
        let list: Vec<Value> = self.missing.iter().take(20)
            .map(|m| json!({ "oid": &m.oid[..12.min(m.oid.len())], "path": m.path, "size": m.size, "onThisComputer": m.on_this_computer }))
            .collect();
        json!({
            "total": self.total,
            "found": self.found,
            "missingCount": self.missing.len(),
            "fixable": self.missing.iter().filter(|m| m.on_this_computer).count(),
            "missing": list,
        })
    }
}

impl Vault {
    /// Every LFS version in the whole history (not only the usual CAD file types): (oid, size, path).
    fn all_lfs_pointers(&self) -> Res<Vec<(String, u64, String)>> {
        self.serial(|| {
            if self.g_soft(&["rev-parse", "--verify", "--quiet", "HEAD"])?.stdout.trim().is_empty() {
                return Ok(Vec::new());
            }
            let r = self.g(&["log", "--all", "--format=", "-p", "-U0", "--no-ext-diff", "--no-textconv", "--no-renames", "--diff-filter=AM", "-S", "oid sha256:"])?;
            Ok(super::lfs_pointers(&r.stdout))
        })
    }

    /// Reads, never writes: which versions of the history the Drive folder does not have (as far
    /// as this Google account can see: with the `drive.file` scope the app only sees files it
    /// made or was given).
    pub fn check_drive(&self, client: &DriveClient, folder_id: &str) -> Res<DriveCheck> {
        let pointers = self.all_lfs_pointers()?;
        let listed: HashMap<String, Option<u64>> = client.list_objects(folder_id)?.into_iter().map(|f| (f.name, f.size.and_then(|s| s.parse().ok()))).collect();
        let local: std::collections::HashSet<String> = drive::local_objects(&self.dir.join(".git")).into_iter().map(|(o, _, _)| o).collect();
        let mut check = DriveCheck { total: pointers.len(), ..Default::default() };
        for (oid, size, path) in pointers {
            match listed.get(&oid) {
                Some(have) if have.is_none_or(|n| n == size) => check.found += 1,
                _ => {
                    let on_this_computer = local.contains(&oid);
                    check.missing.push(MissingObject { oid, path, size, on_this_computer });
                }
            }
        }
        Ok(check)
    }

    /// Sends the missing versions this computer still has to the Drive folder. Returns how many
    /// were sent and how many are still missing afterwards.
    pub fn resend_to_drive(&self, client: &DriveClient, folder_id: &str, on_progress: &mut dyn FnMut(usize, usize)) -> Res<(usize, usize)> {
        let before = self.check_drive(client, folder_id)?;
        let missing: std::collections::HashSet<&str> = before.missing.iter().map(|m| m.oid.as_str()).collect();
        let objects: Vec<_> = drive::local_objects(&self.dir.join(".git")).into_iter().filter(|(o, _, _)| missing.contains(o.as_str())).collect();
        let (sent, _) = drive::copy_objects_to_drive(client, folder_id, &objects, on_progress)?;
        let after = self.check_drive(client, folder_id)?;
        Ok((sent, after.missing.len()))
    }

    /// Writes or removes the agent settings, as this computer's storage says.
    pub(super) fn configure_storage(&self) -> Res<()> {
        let cfg_file = self.dir.join(".git").join(DRIVE_CONFIG_FILE);
        let key = format!("lfs.customtransfer.{AGENT_NAME}");
        let drive = self.drive.lk().clone();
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
            let sf = self.storage_for.lk();
            let Some(f) = sf.as_ref() else { return Ok(false) };
            let s = match storage {
                Some(s) => s.clone(),
                None => self.board()?.0.storage,
            };
            if s["kind"] == "google-drive" { f(&s) } else { None }
        };
        if want == *self.drive.lk() {
            return Ok(false);
        }
        self.use_storage(want)?;
        Ok(true)
    }

    pub fn set_storage_for(&self, f: Option<StorageFor>) {
        *self.storage_for.lk() = f;
    }

    /// "google-drive" or "github-lfs": where this computer stores file contents now.
    pub fn storage_kind(&self) -> &'static str {
        if self.drive.lk().is_some() { "google-drive" } else { "github-lfs" }
    }

    /// Switches this computer to the vault's storage (None = GitHub LFS).
    pub fn use_storage(&self, drive: Option<Value>) -> Res<()> {
        *self.drive.lk() = drive;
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
            if self.drive.lk().is_none() {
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
