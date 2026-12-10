// The bundled Git, run the way src/core/git.ts runs it through dugite: same environment
// (dugite's GIT_EXEC_PATH etc. plus the GIT_CONFIG_* block), token passed as an extra header in
// the environment so it never shows in the process list, no credential helpers or prompts.

use base64::Engine;
use std::path::{Path, PathBuf};
use std::process::Command;

pub struct GitOut {
    pub stdout: String,
    pub stderr: String,
    pub code: i32,
}

/// Where the bundled Git lives: next to the app (Contents/Resources/git), or MINIVAULT_GIT_DIR,
/// or the repository's build/git during development.
pub fn git_dir() -> PathBuf {
    if let Ok(d) = std::env::var("MINIVAULT_GIT_DIR") {
        return PathBuf::from(d);
    }
    if let Ok(exe) = std::env::current_exe() {
        // Windows: <folder>\git next to the exe.
        // macOS: .../MiniVault Spike.app/Contents/MacOS/<exe> -> .../Contents/Resources/git
        let candidates = [
            exe.parent().map(|d| d.join("git")),
            exe.parent().and_then(|p| p.parent()).map(|c| c.join("Resources").join("git")),
        ];
        for g in candidates.into_iter().flatten() {
            if g.exists() {
                return g;
            }
        }
    }
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../build/git")
}

pub fn git(args: &[&str], cwd: &Path, token: Option<&str>) -> std::io::Result<GitOut> {
    let dir = git_dir();
    let mut cfg: Vec<(String, String)> = vec![
        ("credential.helper".into(), String::new()),
        ("core.longpaths".into(), "true".into()),
        ("core.autocrlf".into(), "false".into()),
        ("core.quotepath".into(), "false".into()),
        ("advice.detachedHead".into(), "false".into()),
        ("init.defaultBranch".into(), "main".into()),
    ];
    if let Some(t) = token {
        let basic = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{t}"));
        cfg.push(("http.https://github.com/.extraHeader".into(), format!("Authorization: Basic {basic}")));
    }
    // dugite's layout: Windows has cmd\git.exe and a MinGW folder per architecture.
    let mut cmd = Command::new(if cfg!(windows) { dir.join("cmd").join("git.exe") } else { dir.join("bin").join("git") });
    cmd.args(args).current_dir(cwd);
    if cfg!(windows) {
        let sub = dir.join(if cfg!(target_arch = "aarch64") { "clangarm64" } else { "ucrt64" });
        let path = std::env::var("PATH").unwrap_or_default();
        cmd.env("PATH", format!("{};{};{path}", sub.join("bin").display(), sub.join("usr").join("bin").display()));
        cmd.env("GIT_EXEC_PATH", sub.join("libexec").join("git-core"));
    } else {
        cmd.env("GIT_EXEC_PATH", dir.join("libexec").join("git-core"));
    }
    if !cfg!(windows) {
        cmd.env("GIT_CONFIG_SYSTEM", dir.join("etc").join("gitconfig"));
        cmd.env("GIT_TEMPLATE_DIR", dir.join("share").join("git-core").join("templates"));
    }
    // Reading status must not take index.lock (the spike only reads).
    cmd.env("GIT_OPTIONAL_LOCKS", "0");
    for (k, v) in [("GIT_TERMINAL_PROMPT", "0"), ("GCM_INTERACTIVE", "never"), ("GIT_ASKPASS", ""), ("SSH_ASKPASS", ""), ("LANG", "C"), ("LC_ALL", "C")] {
        cmd.env(k, v);
    }
    cmd.env("GIT_CONFIG_COUNT", cfg.len().to_string());
    for (i, (k, v)) in cfg.iter().enumerate() {
        cmd.env(format!("GIT_CONFIG_KEY_{i}"), k);
        cmd.env(format!("GIT_CONFIG_VALUE_{i}"), v);
    }
    // The app's own global gitconfig, so a user's ~/.gitconfig cannot interfere (as in main.ts).
    cmd.env("GIT_CONFIG_GLOBAL", crate::user_data_dir().join("gitconfig"));
    let out = cmd.output()?;
    Ok(GitOut {
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        code: out.status.code().unwrap_or(-1),
    })
}

/// Runs Git and fails on a non-zero exit, like git.ts without `allowFail`.
pub fn git_ok(args: &[&str], cwd: &Path, token: Option<&str>) -> Result<String, String> {
    let r = git(args, cwd, token).map_err(|e| format!("git {}: {e}", args[0]))?;
    if r.code != 0 {
        return Err(format!("git {} failed (exit {}): {}", args[0], r.code, r.stderr.trim()));
    }
    Ok(r.stdout)
}

pub fn split_z(s: &str) -> Vec<String> {
    s.split('\0').filter(|p| !p.is_empty()).map(String::from).collect()
}
