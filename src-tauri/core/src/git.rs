//! Thin wrapper around the bundled Git. Every Git call in the app goes through here.
//! Ported from src/core/git.ts, plus the environment dugite sets up (dugite's
//! git-environment.js), since v2 runs the same bundled Git without dugite.
//!
//! Credentials are passed as http.extraHeader via environment variables
//! (GIT_CONFIG_COUNT/KEY/VALUE), so the token never shows up in the process list and
//! no credential helpers or password prompts are started.

use base64::Engine;
use regex::Regex;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::Duration;

#[derive(Clone, Debug, PartialEq)]
pub struct GitAuth {
    /// GitHub token (or a test token).
    pub token: String,
    /// URL prefix the header applies to, e.g. "https://github.com/".
    pub url_prefix: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct GitIdentity {
    pub name: String,
    pub email: String,
}

#[derive(Clone, Debug, Default)]
pub struct GitContext {
    pub auth: Option<GitAuth>,
    pub identity: Option<GitIdentity>,
    /// The app's own global gitconfig, so that a user's ~/.gitconfig cannot interfere.
    pub global_config_path: Option<PathBuf>,
}

/// Two fetches at once (the vault's and the board's) may both update the same remote-tracking
/// ref; the second then fails to lock it. Harmless: running it again a moment later works.
pub fn ref_lock_race() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)cannot lock ref|unable to update local ref|but expected [0-9a-f]{7,}").unwrap())
}

#[derive(Clone, Debug, PartialEq)]
pub struct RunResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct GitError {
    pub args: Vec<String>,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl std::fmt::Display for GitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let first = self.args.first().map(String::as_str).unwrap_or("");
        let detail = if self.stderr.trim().is_empty() { self.stdout.trim() } else { self.stderr.trim() };
        write!(f, "git {first} failed (exit {}): {detail}", self.exit_code)
    }
}

impl std::error::Error for GitError {}

#[derive(Clone, Debug, Default)]
pub struct RunOptions {
    /// Do not fail on a non-zero exit code.
    pub allow_fail: bool,
    pub env: Vec<(String, String)>,
    /// Written to Git's standard input.
    pub input: Option<String>,
}

/// Runs a fetch again (up to 3 times) when it only lost a ref-lock race with another fetch.
pub fn retry_ref_race(mut run: impl FnMut() -> Result<RunResult, GitError>) -> Result<RunResult, GitError> {
    let mut i = 0u64;
    loop {
        let r = run()?;
        if r.exit_code == 0 || i >= 3 || !ref_lock_race().is_match(&r.stderr) {
            return Ok(r);
        }
        std::thread::sleep(Duration::from_millis(200 * (i + 1)));
        i += 1;
    }
}

/// The config entries and environment of buildEnv() in git.ts.
fn build_env(ctx: &GitContext, extra: &[(String, String)]) -> Vec<(String, String)> {
    let mut cfg: Vec<(String, String)> = [
        ("credential.helper", ""),
        ("core.longpaths", "true"),
        ("core.autocrlf", "false"),
        ("core.quotepath", "false"),
        ("advice.detachedHead", "false"),
        ("init.defaultBranch", "main"),
    ]
    .iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    if let Some(id) = &ctx.identity {
        cfg.push(("user.name".into(), id.name.clone()));
        cfg.push(("user.email".into(), id.email.clone()));
    }
    if let Some(auth) = &ctx.auth {
        let basic = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{}", auth.token));
        cfg.push((format!("http.{}.extraHeader", auth.url_prefix), format!("Authorization: Basic {basic}")));
    }
    let mut env: Vec<(String, String)> = [
        ("GIT_TERMINAL_PROMPT", "0"),
        ("GCM_INTERACTIVE", "never"),
        ("GIT_ASKPASS", ""),
        ("SSH_ASKPASS", ""),
        ("LANG", "C"),
        ("LC_ALL", "C"),
    ]
    .iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    env.push(("GIT_CONFIG_COUNT".into(), cfg.len().to_string()));
    for (i, (k, v)) in cfg.into_iter().enumerate() {
        env.push((format!("GIT_CONFIG_KEY_{i}"), k));
        env.push((format!("GIT_CONFIG_VALUE_{i}"), v));
    }
    if let Some(p) = &ctx.global_config_path {
        env.push(("GIT_CONFIG_GLOBAL".into(), p.to_string_lossy().into_owned()));
    }
    // 1.x also sets ELECTRON_RUN_AS_NODE here for the Drive transfer agent; v2's agent is its own
    // program (Fas 4), so there is nothing to set.
    env.extend(extra.iter().cloned());
    env
}

/// Folder of the bundled Git (dugite's `git` folder, or build/git after scripts/prune-git.mjs).
///
/// In this order: LOCAL_GIT_DIRECTORY (as dugite), MINIVAULT_GIT_DIR, next to the app
/// (Windows: `<exe dir>/git`; macOS: `Contents/Resources/git`), then the repository's own copies
/// for development and tests (build/git, node_modules/dugite/git).
pub fn git_dir() -> PathBuf {
    static DIR: OnceLock<PathBuf> = OnceLock::new();
    DIR.get_or_init(|| {
        // Only a folder that really has Git in it counts. 1.x sets LOCAL_GIT_DIRECTORY to its own
        // resources\git, and the installer it starts for the update to 2.0 passes that on to the
        // new MiniVault it opens, after removing that very folder.
        let mut candidates: Vec<PathBuf> = ["LOCAL_GIT_DIRECTORY", "MINIVAULT_GIT_DIR"]
            .iter()
            .filter_map(|var| std::env::var_os(var).filter(|d| !d.is_empty()).map(PathBuf::from))
            .collect();
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("git"));
                candidates.push(dir.join("../Resources/git"));
            }
        }
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        candidates.push(repo.join("build/git"));
        candidates.push(repo.join("node_modules/dugite/git"));
        candidates
            .into_iter()
            .find(|d| git_binary_in(d).exists())
            .unwrap_or_else(|| repo.join("build/git"))
    })
    .clone()
}

fn git_binary_in(dir: &Path) -> PathBuf {
    if cfg!(windows) {
        dir.join("cmd").join("git.exe")
    } else {
        dir.join("bin").join("git")
    }
}

/// dugite's getWin32GitSubfolder().
#[cfg(windows)]
fn win32_git_subfolder() -> &'static str {
    if cfg!(target_arch = "x86_64") {
        "ucrt64"
    } else if cfg!(target_arch = "aarch64") {
        "clangarm64"
    } else {
        "mingw32"
    }
}

/// dugite's setupEnvironment(): what the bundled Git needs to find its own parts.
fn dugite_env(cmd: &mut Command, dir: &Path, env: &[(String, String)]) {
    let get = |k: &str| -> Option<String> {
        env.iter().rev().find(|(n, _)| n.eq_ignore_ascii_case(k)).map(|(_, v)| v.clone()).or_else(|| std::env::var(k).ok())
    };
    #[cfg(windows)]
    {
        let sub = win32_git_subfolder();
        let d = dir.to_string_lossy();
        let path = get("PATH").unwrap_or_default();
        cmd.env("PATH", format!("{d}\\{sub}\\bin;{d}\\{sub}\\usr\\bin;{path}"));
        let exec = get("GIT_EXEC_PATH").filter(|p| !p.is_empty()).map(PathBuf::from).unwrap_or_else(|| dir.join(sub).join("libexec").join("git-core"));
        cmd.env("GIT_EXEC_PATH", exec);
    }
    #[cfg(not(windows))]
    {
        let exec = get("GIT_EXEC_PATH").filter(|p| !p.is_empty()).map(PathBuf::from).unwrap_or_else(|| dir.join("libexec").join("git-core"));
        cmd.env("GIT_EXEC_PATH", exec);
        if get("GIT_CONFIG_SYSTEM").map_or(true, |v| v.is_empty()) {
            cmd.env("GIT_CONFIG_SYSTEM", dir.join("etc").join("gitconfig"));
        }
        cmd.env("GIT_TEMPLATE_DIR", format!("{}/share/git-core/templates", dir.to_string_lossy()));
    }
    #[cfg(target_os = "linux")]
    {
        cmd.env("PREFIX", dir);
        if get("GIT_SSL_CAINFO").is_none() && get("LOCAL_GIT_DIRECTORY").is_none() {
            cmd.env("GIT_SSL_CAINFO", format!("{}/ssl/cacert.pem", dir.to_string_lossy()));
        }
    }
}

/// Git commands that change something on the server: pushes (commits, notes, LFS objects) and
/// LFS locks. Refused in the Beta build.
pub fn writes_to_server(args: &[&str]) -> bool {
    args.iter().any(|a| *a == "push") || (args.contains(&"lfs") && args.iter().any(|a| matches!(*a, "lock" | "unlock")))
}

/// `git(args, cwd, ctx, opts)` in git.ts: runs the bundled Git and fails with a [`GitError`] on a
/// non-zero exit code, unless `allow_fail`. A Git that cannot be started fails with exit code -1.
pub fn git(args: &[&str], cwd: &Path, ctx: &GitContext, opts: &RunOptions) -> Result<RunResult, GitError> {
    if crate::read_only() && writes_to_server(args) {
        return Err(GitError {
            args: args.iter().map(|a| a.to_string()).collect(),
            exit_code: -1,
            stdout: String::new(),
            stderr: "MiniVault Beta only views vaults: it never pushes, locks or unlocks.".into(),
        });
    }
    let dir = git_dir();
    let env = build_env(ctx, &opts.env);
    let mut cmd = Command::new(git_binary_in(&dir));
    cmd.args(args).current_dir(cwd);
    // dugite starts from the app's own environment, then adds MiniVault's.
    for (k, v) in &env {
        cmd.env(k, v);
    }
    dugite_env(&mut cmd, &dir, &env);
    cmd.stdin(if opts.input.is_some() { Stdio::piped() } else { Stdio::null() });
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        // A window-less app that starts git.exe would flash a console window without this.
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let fail = |code: i32, stdout: String, stderr: String| GitError {
        args: args.iter().map(|a| a.to_string()).collect(),
        exit_code: code,
        stdout,
        stderr,
    };
    let mut child = cmd.spawn().map_err(|e| fail(-1, String::new(), format!("could not start Git: {e}")))?;
    if let Some(input) = &opts.input {
        if let Some(mut stdin) = child.stdin.take() {
            let input = input.clone();
            // Written from another thread, so a large input cannot block against a full stdout pipe.
            std::thread::spawn(move || {
                let _ = stdin.write_all(input.as_bytes());
            });
        }
    }
    let out = child.wait_with_output().map_err(|e| fail(-1, String::new(), format!("Git did not finish: {e}")))?;
    let res = RunResult {
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        exit_code: out.status.code().unwrap_or(-1),
    };
    if res.exit_code != 0 && !opts.allow_fail {
        return Err(fail(res.exit_code, res.stdout, res.stderr));
    }
    Ok(res)
}

/// A short network hiccup that is worth trying again at once, e.g. GitHub's HTTP/2 server refusing
/// a request (REFUSED_STREAM, GOAWAY), a dropped connection or a busy server.
pub fn is_transient_error(text: &str) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r#"(?i)REFUSED_STREAM|GOAWAY|stream error|http2: |connection reset|broken pipe|unexpected EOF|": EOF\b|i/o timeout|TLS handshake timeout|\b(502|503|504|429)\b|bad gateway|service unavailable|too many requests"#).unwrap()
    })
    .is_match(text)
}

/// Runs a Git LFS lock or unlock again, up to `tries` times in all, while it fails with a
/// transient network error. A lock that did reach the server before the error is reported as
/// "already locked" on the next try; callers check the owner for that.
pub fn retry_transient(
    mut run: impl FnMut() -> Result<RunResult, GitError>,
    tries: u32,
    delay: Duration,
) -> Result<RunResult, GitError> {
    let mut r = run()?;
    let mut i = 1;
    while i < tries && r.exit_code != 0 && is_transient_error(&r.stderr) {
        std::thread::sleep(delay * i);
        r = run()?;
        i += 1;
    }
    Ok(r)
}

/// Error output that suggests a network problem rather than a logical error.
pub fn looks_like_network_error(text: &str) -> bool {
    if is_transient_error(text) {
        return true;
    }
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r"(?i)could not resolve host|failed to connect|connection (refused|reset|timed out)|timed out|network is unreachable|unable to access|EOF|bad gateway|service unavailable|50[0-4]|LFS: Client error|error: failed to push some refs.*\n.*pre-push|batch response|Fatal error: Server error").unwrap()
    })
    .is_match(text)
}
