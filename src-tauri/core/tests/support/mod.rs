//! Shared by the tests: temporary folders and the fake GitHub of test/fake-github.ts, started
//! with test/serve-fakes.ts. Nothing here talks to the real GitHub or uses a real userData folder.
#![allow(dead_code)]

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};

pub fn repo_root() -> PathBuf {
    plain(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
}

/// The full path without links, and on Windows without the `\\?\` prefix that Git and Node
/// do not all take.
pub fn plain(p: &Path) -> PathBuf {
    let full = p.canonicalize().unwrap();
    let s = full.to_string_lossy();
    match s.strip_prefix(r"\\?\") {
        Some(rest) => PathBuf::from(rest),
        None => full,
    }
}

/// A new empty folder in the system's temp folder, removed when dropped.
pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new(prefix: &str) -> Self {
        static N: AtomicU32 = AtomicU32::new(0);
        let name = format!("{prefix}-{}-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst), minivault_core::now_ms());
        let dir = std::env::temp_dir().join(name);
        std::fs::create_dir_all(&dir).unwrap();
        TempDir(plain(&dir))
    }
    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub struct FakeGitHub {
    pub url: String,
    /// The fake Git LFS server (locks, uploads), e.g. http://127.0.0.1:1234/
    pub lfs: String,
    pub dir: TempDir,
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl FakeGitHub {
    pub fn start() -> Self {
        let dir = TempDir::new("mv2-fake");
        let mut child = Command::new("node")
            .arg(repo_root().join("test/serve-fakes.ts"))
            .arg(dir.path())
            .current_dir(repo_root())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("node must be installed to run the fake GitHub");
        let stdin = child.stdin.take().unwrap();
        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        let v: Value = serde_json::from_str(&line).unwrap_or_else(|_| panic!("fake GitHub did not start: {line:?}"));
        let url = v["github"].as_str().unwrap().to_string();
        let lfs = v["lfs"].as_str().unwrap().to_string();
        // Never the real GitHub.
        assert!(url.starts_with("http://127.0.0.1:") && lfs.starts_with("http://127.0.0.1:"), "fake URLs {url} {lfs}");
        FakeGitHub { url, lfs, dir, child, stdin, stdout }
    }

    pub fn cmd(&mut self, c: Value) -> Value {
        writeln!(self.stdin, "{c}").unwrap();
        self.stdin.flush().unwrap();
        let mut line = String::new();
        self.stdout.read_line(&mut line).unwrap();
        let v: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(v["ok"], json!(true), "fake GitHub command {c} failed: {line}");
        v
    }

    pub fn approve(&mut self, user_code: &str, login: &str) {
        self.cmd(json!({ "cmd": "approve", "userCode": user_code, "login": login }));
    }

    /// The environment the app gets for this fake, as `npm run dev` sets it.
    pub fn env(&self, key: &str) -> Option<String> {
        match key {
            "MINIVAULT_CLIENT_ID" => Some("fake-client-id".into()),
            "MINIVAULT_GITHUB_WEB" | "MINIVAULT_GITHUB_API" => Some(self.url.clone()),
            "MINIVAULT_GIT_REMOTE" => Some(self.dir.path().join("repos/{owner}/{repo}.git").to_string_lossy().into_owned()),
            "MINIVAULT_LFS_URL" => Some(format!("{}{{owner}}/{{repo}}.git/info/lfs", self.lfs)),
            "MINIVAULT_AUTH_PREFIX" => Some(self.lfs.clone()),
            _ => None,
        }
    }
}

impl Drop for FakeGitHub {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
