//! Where v2 keeps its settings and sign-in while it is being built.
//!
//! 1.x keeps them in `<app data>/MiniVault` (Electron's userData). v2 will use that same folder
//! when it ships, so going back and forth works. Until then it must never touch it: the team's
//! real MiniVault and its sign-in live there. So the development builds use a folder of their
//! own, and refuse the real one even when it is asked for.

use std::path::{Path, PathBuf};

/// The folder name of development builds, next to 1.x's "MiniVault".
pub const DEV_DIR_NAME: &str = if crate::BETA { "MiniVault Beta" } else { "MiniVault v2 dev" };
/// 1.x's folder name, never used by a development build.
pub const REAL_DIR_NAME: &str = "MiniVault";

/// The userData folder: `override_dir` (MINIVAULT_USER_DATA, as in 1.x) or
/// `<app data>/MiniVault v2 dev`. Refuses 1.x's own folder.
pub fn user_data_dir(override_dir: Option<&str>, app_data: &Path) -> Result<PathBuf, String> {
    user_data_dir_for(override_dir, app_data, crate::REAL_ID)
}

/// `real`: the real MiniVault, which uses 1.x's folder (`<app data>/MiniVault`) like 1.x does.
pub fn user_data_dir_for(override_dir: Option<&str>, app_data: &Path, real: bool) -> Result<PathBuf, String> {
    if real {
        return Ok(match override_dir.filter(|d| !d.is_empty()) {
            Some(d) => PathBuf::from(d),
            None => app_data.join(REAL_DIR_NAME),
        });
    }
    let dir = match override_dir.filter(|d| !d.is_empty()) {
        Some(d) => PathBuf::from(d),
        None => app_data.join(DEV_DIR_NAME),
    };
    let real = app_data.join(REAL_DIR_NAME);
    // Compared after resolving links where the folders exist, and `.` and `..` in any case.
    let same = |a: &Path, b: &Path| match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        // macOS and Windows file systems ignore case.
        _ => normalize(a).to_string_lossy().to_lowercase() == normalize(b).to_string_lossy().to_lowercase(),
    };
    if same(&dir, &real) {
        return Err(format!("{} is the folder of the installed MiniVault; a v2 development build does not use it", real.display()));
    }
    Ok(dir)
}

/// Where the Beta build clones vaults: a folder of its own in the home folder, never the
/// folder 1.x works in.
/// MINIVAULT_BETA_VAULTS moves it (tests); a folder that is not a Beta clone is refused anyway.
pub fn beta_vaults_dir() -> PathBuf {
    match std::env::var_os("MINIVAULT_BETA_VAULTS").filter(|d| !d.is_empty()) {
        Some(d) => PathBuf::from(d),
        None => dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join("MiniVault Beta"),
    }
}

/// A vault folder the Beta build cloned itself: its Git settings carry `minivault.betaClone`.
/// Read from the file, so a folder that is not one is never touched (not even by `git config`).
pub fn is_beta_clone(dir: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(dir.join(".git").join("config")) else { return false };
    let mut in_section = false;
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') {
            in_section = line.eq_ignore_ascii_case("[minivault]");
        } else if in_section {
            let compact: String = line.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_lowercase();
            if compact == "betaclone=true" {
                return true;
            }
        }
    }
    false
}

/// Electron's appData: ~/Library/Application Support on macOS, %APPDATA% on Windows.
pub fn app_data_dir() -> PathBuf {
    dirs::config_dir().unwrap_or_else(|| PathBuf::from("."))
}

/// `a/x/../b` -> `a/b`, without touching the disk.
fn normalize(p: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}
