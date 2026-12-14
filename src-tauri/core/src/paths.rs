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

/// Where connecting to a vault puts it, from the folder the user chose (wish 1 in v2-plan.md).
#[derive(Clone, Debug, PartialEq)]
pub enum VaultTarget {
    /// Clone into `dir` (`<chosen>/<repo>`), or reopen it when it already is this vault.
    New(PathBuf),
    /// The chosen folder (or a folder above it) already is a copy of this vault: open it as it is.
    Reuse(PathBuf),
    /// Refused: `dir` would end up inside another vault (`outer`).
    InsideVault { dir: PathBuf, outer: PathBuf },
    /// Refused: `<chosen>/<repo>` is a copy of another repository.
    OtherRepo(PathBuf),
}

impl VaultTarget {
    /// The folder the vault opens in (shown before connecting).
    pub fn dir(&self) -> &Path {
        match self {
            Self::New(d) | Self::Reuse(d) | Self::OtherRepo(d) | Self::InsideVault { dir: d, .. } => d,
        }
    }
}

/// The `origin` address of the Git clone in `dir`, from `.git/config`.
pub fn clone_url(dir: &Path) -> Option<String> {
    let config = std::fs::read_to_string(dir.join(".git").join("config")).ok()?;
    let mut in_origin = false;
    for line in config.lines() {
        let l = line.trim();
        if l.starts_with('[') {
            in_origin = l.replace(' ', "") == "[remote\"origin\"]";
        } else if in_origin {
            if let Some(url) = l.strip_prefix("url").map(str::trim_start).and_then(|r| r.strip_prefix('=')) {
                return Some(url.trim().to_string());
            }
        }
    }
    None
}

/// An address without sign-in, a trailing slash or `.git`, in lower case, for comparing. Local
/// paths compare with `/` (Git on Windows writes `C:/…` into `.git/config` for `C:\…`).
fn plain_url(url: &str) -> String {
    let url = url.trim().replace('\\', "/");
    let url = url.trim_end_matches('/');
    let url = url.strip_suffix(".git").unwrap_or(url);
    let url = match url.split_once("://") {
        Some((scheme, rest)) => format!("{scheme}://{}", rest.rsplit_once('@').map_or(rest, |(_, r)| r)),
        None => url.to_string(),
    };
    url.to_lowercase()
}

/// Two local paths to the same folder, however they are written (on Windows `C:\…` and `C:/…`,
/// or a short 8.3 name such as `RUNNER~1` and the long one). Addresses with a scheme never match here.
fn same_local_path(a: &str, b: &str) -> bool {
    let local = |s: &str| !s.contains("://") && !s.trim().is_empty();
    if !local(a) || !local(b) {
        return false;
    }
    match (std::fs::canonicalize(a.trim()), std::fs::canonicalize(b.trim())) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

/// `owner/repo` of the Git clone in `dir` (from `origin` in `.git/config`), lower case.
pub fn clone_repo(dir: &Path) -> Option<String> {
    let url = clone_url(dir)?;
    let url = url.trim_end_matches('/');
    let url = url.strip_suffix(".git").unwrap_or(url);
    let parts: Vec<&str> = url.rsplit(['/', ':', '\\']).take(2).collect();
    (parts.len() == 2).then(|| format!("{}/{}", parts[1], parts[0]).to_lowercase())
}

/// A MiniVault vault (a Git clone that uses Git LFS, or one MiniVault knows), not just any Git
/// folder such as a home folder kept in Git.
fn is_vault(dir: &Path, known: &[PathBuf]) -> bool {
    dir.join(".git").exists()
        && (known.iter().any(|k| k == dir) || std::fs::read_to_string(dir.join(".gitattributes")).map_or(false, |a| a.contains("filter=lfs")))
}

/// Resolves the folder for connecting `owner/repo` with the chosen folder `chosen`:
/// 1. `chosen` or a folder above it is a copy of this vault → open that copy as it is;
/// 2. `chosen/<repo>` (today's behaviour) unless that would be inside another vault, or
///    `chosen/<repo>` already is a copy of another repository.
/// `remote`: the vault's address (compared first); `known`: the vault folders MiniVault remembers.
pub fn vault_target(chosen: &Path, owner: &str, repo: &str, remote: Option<&str>, known: &[PathBuf]) -> VaultTarget {
    let want = format!("{owner}/{repo}").to_lowercase();
    let is_this = |dir: &Path| {
        let url = clone_url(dir);
        match (remote, url) {
            (Some(r), Some(u)) if plain_url(r) == plain_url(&u) || same_local_path(r, &u) => true,
            _ => clone_repo(dir).as_deref() == Some(want.as_str()),
        }
    };
    for dir in chosen.ancestors() {
        if !dir.join(".git").exists() {
            continue;
        }
        if is_this(dir) {
            return VaultTarget::Reuse(dir.to_path_buf());
        }
        if is_vault(dir, known) {
            return VaultTarget::InsideVault { dir: chosen.join(repo), outer: dir.to_path_buf() };
        }
    }
    let dir = chosen.join(repo);
    if dir.join(".git").exists() && clone_url(&dir).is_some() && !is_this(&dir) {
        return VaultTarget::OtherRepo(dir);
    }
    VaultTarget::New(dir)
}
