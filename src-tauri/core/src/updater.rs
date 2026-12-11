//! Installing an update: where the app is, whether it can be replaced, and the download, unpack
//! and hand-over to the install script. Ported from src/main/updater.ts.
//!
//! Only the real MiniVault (feature real-id) installs updates: development builds count as
//! development builds (`update.blockedDev`) unless MINIVAULT_UPDATE_ALLOW_DEV=1 is set for a test.

use crate::update::{self, update_err, UpdateErrorCode, UpdatePlan};
use crate::error::Error;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// The real MiniVault (feature real-id): it may replace itself. Development builds never do.
pub const RELEASED: bool = crate::REAL_ID;

#[derive(Clone, Debug, PartialEq)]
pub enum Target {
    /// (app folder or .app bundle, kind: "win" | "winSetup" | "mac")
    Install(PathBuf, &'static str),
    Blocked(&'static str),
}

pub struct Updater {
    pub api: String,
    user_data: PathBuf,
    plan: Mutex<Option<UpdatePlan>>,
    /// (phase, received, total); phase: idle | downloading | installing | error
    progress: Mutex<(&'static str, u64, u64)>,
}

fn can_write(dir: &Path) -> bool {
    let ok = |d: &Path| std::fs::metadata(d).is_ok_and(|m| !m.permissions().readonly());
    ok(dir) && dir.parent().is_some_and(ok)
}

fn installed_with_setup(dir: &Path) -> bool {
    dir.join("unins000.exe").exists()
}

/// Where the app is installed, and whether it can be replaced.
pub fn install_target(exe: &Path, platform: &str, allow_dev: bool) -> Target {
    if !RELEASED && !allow_dev {
        return Target::Blocked("update.blockedDev");
    }
    match platform {
        "win32" => {
            let dir = exe.parent().unwrap_or(Path::new(".")).to_path_buf();
            if !can_write(&dir) {
                return Target::Blocked("update.blockedPermission");
            }
            let kind = if installed_with_setup(&dir) { "winSetup" } else { "win" };
            Target::Install(dir, kind)
        }
        "darwin" => {
            let bundle = exe.ancestors().nth(3).unwrap_or(Path::new("")).to_path_buf();
            if !bundle.to_string_lossy().ends_with(".app") {
                return Target::Blocked("update.blockedDev");
            }
            // Started straight from Downloads: macOS runs it from a read-only copy.
            if bundle.to_string_lossy().contains("/AppTranslocation/") {
                return Target::Blocked("update.blockedTranslocated");
            }
            if can_write(&bundle) { Target::Install(bundle, "mac") } else { Target::Blocked("update.blockedPermission") }
        }
        _ => Target::Blocked("update.blockedPlatform"),
    }
}

fn allow_dev() -> bool {
    std::env::var("MINIVAULT_UPDATE_ALLOW_DEV").is_ok_and(|v| v == "1")
}

fn exe() -> PathBuf {
    std::env::current_exe().unwrap_or_default()
}

impl Updater {
    pub fn new(api: Option<String>, user_data: PathBuf) -> Self {
        Self { api: api.unwrap_or_else(|| update::DEFAULT_UPDATE_API.into()), user_data, plan: Mutex::new(None), progress: Mutex::new(("idle", 0, 0)) }
    }

    fn view(&self, p: &UpdatePlan) -> Value {
        let (platform, _) = update::this_system();
        let mut blocked = match install_target(&exe(), platform, allow_dev()) {
            Target::Blocked(k) => Some(k),
            Target::Install(..) => None,
        };
        if blocked.is_none() && (p.asset.is_none() || p.checksums.is_none()) {
            blocked = Some("update.blockedNoAsset");
        }
        // Release notes are written in English only, like everything else on GitHub.
        let releases: Vec<Value> = p.newer.iter().map(|r| json!({ "version": r.version, "date": r.date, "notes": update::parse_notes(&r.notes) })).collect();
        let mut v = json!({
            "current": p.current,
            "version": p.latest.version,
            "pageUrl": p.latest.page_url,
            "size": p.asset.as_ref().map_or(0, |a| a.size),
            "releases": releases,
            "canInstall": blocked.is_none(),
            "back": p.back,
        });
        if let Some(b) = blocked {
            v["blocked"] = json!(b);
        }
        v
    }

    pub fn check(&self, current: &str, token: Option<&str>, beta: bool) -> Result<Value, Error> {
        let (platform, arch) = update::this_system();
        let installer = platform == "win32" && installed_with_setup(exe().parent().unwrap_or(Path::new(".")));
        let plan = update::check_for_update(&update::CheckOptions { api_base: &self.api, current, platform, arch, installer, beta, token })?;
        let v = plan.as_ref().map_or(Value::Null, |p| self.view(p));
        *self.plan.lock().unwrap() = plan;
        Ok(v)
    }

    pub fn progress(&self) -> Value {
        let (phase, received, total) = *self.progress.lock().unwrap();
        json!({ "phase": phase, "received": received, "total": total })
    }

    /// Downloads, verifies and unpacks the update and starts the install script. Answers true
    /// when the app should quit now so the script (or installer) can take over.
    pub fn install(&self) -> Result<bool, Error> {
        let plan = self.plan.lock().unwrap().clone();
        let Some((asset, checksums)) = plan.as_ref().and_then(|p| Some((p.asset.clone()?, p.checksums.clone()?))) else {
            return Err(update_err(UpdateErrorCode::NoAsset, "no update for this system").into());
        };
        if matches!(self.progress.lock().unwrap().0, "downloading" | "installing") {
            return Ok(false);
        }
        let (platform, _) = update::this_system();
        let (dir, kind) = match install_target(&exe(), platform, allow_dev()) {
            Target::Blocked(k) => return Err(update_err(UpdateErrorCode::NoAsset, k).into()),
            Target::Install(d, k) => (d, k),
        };
        let r = self.install_inner(&asset, &checksums, &dir, kind);
        if r.is_err() {
            *self.progress.lock().unwrap() = ("error", 0, 0);
        }
        r.map(|_| true)
    }

    fn install_inner(&self, asset: &update::ReleaseAsset, checksums: &update::ReleaseAsset, dir: &Path, kind: &str) -> Result<(), Error> {
        *self.progress.lock().unwrap() = ("downloading", 0, asset.size);
        let sums = update::parse_checksums(&update::fetch_text(&checksums.url)?);
        let Some((_, expected)) = sums.iter().find(|(n, _)| *n == asset.name) else {
            return Err(update_err(UpdateErrorCode::Checksum, format!("{} missing in SHA256SUMS", asset.name)).into());
        };
        let updates = self.user_data.join("updates");
        let zip = updates.join(&asset.name);
        update::download_verified(asset, expected, &zip, &mut |received, total| *self.progress.lock().unwrap() = ("downloading", received, total))?;
        self.progress.lock().unwrap().0 = "installing";
        let unpack = |e: String| -> Error { update_err(UpdateErrorCode::Unpack, e).into() };
        let pid = std::process::id().to_string();
        match kind {
            "winSetup" => return start_setup_update(&zip),
            "win" => {
                let staging = PathBuf::from(format!("{}.update", dir.to_string_lossy()));
                let _ = std::fs::remove_dir_all(&staging);
                std::fs::create_dir_all(&staging)?;
                // tar.exe ships with Windows 10 (1803) and later and can read zip files.
                let tar = PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into())).join("System32").join("tar.exe");
                let o = std::process::Command::new(tar).arg("-xf").arg(&zip).arg("-C").arg(&staging).output().map_err(|e| unpack(e.to_string()))?;
                if !o.status.success() {
                    return Err(unpack(String::from_utf8_lossy(&o.stderr).trim().to_string()));
                }
                let exe_name = exe().file_name().map(|n| n.to_owned()).unwrap_or_default();
                let new_dir = find_dir_with(&staging, Path::new(&exe_name)).ok_or_else(|| unpack(format!("{} not found in the update", exe_name.to_string_lossy())))?;
                let names = |d: &Path| std::fs::read_dir(d).map(|r| r.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect::<Vec<_>>()).unwrap_or_default();
                // v2's own git folder goes with the old app folder (going back to 1.x has none there).
                let extra: Vec<String> = update::foreign_entries(&names(dir), &names(&new_dir)).into_iter().filter(|n| !n.eq_ignore_ascii_case("git")).collect();
                if !extra.is_empty() {
                    let _ = std::fs::remove_dir_all(&staging);
                    return Err(update_err(UpdateErrorCode::Folder, extra.iter().take(5).cloned().collect::<Vec<_>>().join(", ")).into());
                }
                let script = updates.join("install-update.ps1");
                std::fs::write(&script, update::WINDOWS_INSTALL_SCRIPT)?;
                let mut c = std::process::Command::new("powershell.exe");
                c.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File"])
                    .arg(&script)
                    .args(["-AppPid", &pid, "-NewDir"])
                    .arg(&new_dir)
                    .arg("-AppDir")
                    .arg(dir)
                    .arg("-Exe")
                    .arg(&exe_name)
                    .arg("-Staging")
                    .arg(&staging);
                detach(&mut c).spawn()?;
            }
            _ => {
                let staging = dir.parent().unwrap_or(Path::new("/")).join(".MiniVault-update");
                let _ = std::fs::remove_dir_all(&staging);
                std::fs::create_dir_all(&staging)?;
                let o = std::process::Command::new("/usr/bin/ditto").args(["-x", "-k"]).arg(&zip).arg(&staging).output().map_err(|e| unpack(e.to_string()))?;
                if !o.status.success() {
                    return Err(unpack(String::from_utf8_lossy(&o.stderr).trim().to_string()));
                }
                let new_app = staging.join(dir.file_name().unwrap_or_default());
                if !new_app.join("Contents").join("MacOS").exists() {
                    return Err(unpack(format!("{} not found in the update", dir.file_name().unwrap_or_default().to_string_lossy())));
                }
                let script = updates.join("install-update.sh");
                std::fs::write(&script, update::MAC_INSTALL_SCRIPT)?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))?;
                }
                let mut c = std::process::Command::new("/bin/sh");
                c.arg(&script).arg(&pid).arg(&new_app).arg(dir);
                detach(&mut c).spawn()?;
            }
        }
        let _ = std::fs::remove_file(&zip);
        Ok(())
    }

    /// Removes installers and logs left in the updates folder by an earlier update.
    pub fn clean(&self) {
        if matches!(self.progress.lock().unwrap().0, "downloading" | "installing") {
            return;
        }
        let dir = self.user_data.join("updates");
        let Ok(rd) = std::fs::read_dir(&dir) else { return };
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if n.ends_with("-setup.exe") || n == "install.log" || n == "install-update.ps1" {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
}

fn detach(c: &mut std::process::Command) -> &mut std::process::Command {
    c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0000_0008 | 0x0800_0000); // DETACHED_PROCESS | CREATE_NO_WINDOW
    }
    c
}

fn find_dir_with(root: &Path, file: &Path) -> Option<PathBuf> {
    if root.join(file).exists() {
        return Some(root.to_path_buf());
    }
    std::fs::read_dir(root).ok()?.flatten().map(|e| e.path()).find(|d| d.is_dir() && d.join(file).exists())
}

/// Starts the new installer for an installed copy and returns once it is running (its log
/// appears), so the app can quit. Fails (and the app stays open) if it does not start.
fn start_setup_update(setup: &Path) -> Result<(), Error> {
    let log = setup.parent().unwrap_or(Path::new(".")).join("install.log");
    let _ = std::fs::remove_file(&log);
    let mut child = detach(std::process::Command::new(setup).args(update::windows_setup_args(std::process::id(), &log.to_string_lossy())))
        .spawn()
        .map_err(|e| update_err(UpdateErrorCode::Launch, e.to_string()))?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while std::time::Instant::now() < deadline {
        if let Ok(Some(code)) = child.try_wait() {
            return Err(update_err(UpdateErrorCode::Launch, format!("installer quit early (exit code {})", code.code().unwrap_or(-1))).into());
        }
        if log.exists() {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    Err(update_err(UpdateErrorCode::Launch, "the installer did not start within 30 seconds").into())
}
