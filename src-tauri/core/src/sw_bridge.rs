//! Talks to SolidWorks on Windows through its own programming interface (COM), run from a small
//! PowerShell script. Ported from src/main/solidworks-bridge.ts; the script is the same, word for
//! word (sw_bridge.ps1, checked by a test). Used for what MiniVault cannot safely do to the files
//! itself: writing custom properties (version and revision), saving drawings as PDF and models
//! as STEP, and making files open read-only in SolidWorks writable after a check-out.
//!
//! Safety: a file that is open in SolidWorks with unsaved changes is never saved by MiniVault
//! (that would check in changes the user has not saved). It is reported instead.

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// The PowerShell script. Reads a job file, writes a result file (both JSON, UTF-8).
pub const BRIDGE_SCRIPT: &str = include_str!("sw_bridge.ps1");

#[derive(Clone, Debug, PartialEq)]
pub struct BridgeResult {
    pub file: PathBuf,
    pub error: Option<String>,
    /// 'writable': the file was open read-only in SolidWorks and is writable there now.
    pub changed: bool,
}

impl BridgeResult {
    fn failed(file: &Path, error: &str) -> Self {
        Self { file: file.to_path_buf(), error: Some(error.to_string()), changed: false }
    }
}

/// True when SolidWorks is installed on this (Windows) computer.
pub fn available() -> bool {
    static AVAILABLE: OnceLock<bool> = OnceLock::new();
    *AVAILABLE.get_or_init(|| {
        if !cfg!(windows) {
            return false;
        }
        let mut c = std::process::Command::new("reg");
        c.args(["query", r"HKCR\SldWorks.Application\CLSID"]).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        hide_window(&mut c);
        c.status().is_ok_and(|s| s.success())
    })
}

#[cfg(windows)]
fn hide_window(c: &mut std::process::Command) {
    use std::os::windows::process::CommandExt;
    c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
}
#[cfg(not(windows))]
fn hide_window(_: &mut std::process::Command) {}

/// Same file, whatever the case or the separators (path.resolve(...).toLowerCase() in 1.x).
fn file_key(p: &Path) -> String {
    let abs = if p.is_absolute() { p.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(p) };
    abs.to_string_lossy().replace('\\', "/").to_lowercase()
}

/// Runs one job through the script. Every file gets a result, also when the script fails as a whole.
fn run_job(kind: &str, items: Vec<Value>, files: &[PathBuf]) -> Vec<BridgeResult> {
    if items.is_empty() {
        return vec![];
    }
    if !available() {
        return files.iter().map(|f| BridgeResult::failed(f, "SolidWorks is not installed on this computer.")).collect();
    }
    let dir = std::env::temp_dir().join(format!("minivault-sw-{}-{}", std::process::id(), crate::now_ms()));
    let r = run_in(&dir, kind, items, files);
    let _ = std::fs::remove_dir_all(&dir);
    r.unwrap_or_else(|e| files.iter().map(|f| BridgeResult::failed(f, &e)).collect())
}

fn run_in(dir: &Path, kind: &str, items: Vec<Value>, files: &[PathBuf]) -> Result<Vec<BridgeResult>, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let (script, job, out) = (dir.join("bridge.ps1"), dir.join("job.json"), dir.join("result.json"));
    // A byte order mark makes Windows PowerShell read the script as UTF-8.
    std::fs::write(&script, format!("\u{feff}{BRIDGE_SCRIPT}")).map_err(|e| e.to_string())?;
    std::fs::write(&job, json!({ "kind": kind, "items": items }).to_string()).map_err(|e| e.to_string())?;
    let mut c = std::process::Command::new("powershell.exe");
    c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(&script)
        .arg("-Job")
        .arg(&job)
        .arg("-Out")
        .arg(&out)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    hide_window(&mut c);
    let mut child = c.spawn().map_err(|e| e.to_string())?;
    // Opening big assemblies can take a while; give up after 20 minutes.
    let stderr = {
        let mut pipe = child.stderr.take();
        let reader = std::thread::spawn(move || {
            let mut s = String::new();
            if let Some(p) = pipe.as_mut() {
                let _ = std::io::Read::read_to_string(p, &mut s);
            }
            s
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20 * 60);
        loop {
            if child.try_wait().map_err(|e| e.to_string())?.is_some() {
                break;
            }
            if std::time::Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        reader.join().unwrap_or_default()
    };
    Ok(parse_results(std::fs::read_to_string(&out).ok().as_deref(), &stderr, files))
}

/// The script's result file (one object or a list), matched to the files asked about.
pub fn parse_results(raw: Option<&str>, stderr: &str, files: &[PathBuf]) -> Vec<BridgeResult> {
    let parsed = raw.and_then(|r| serde_json::from_str::<Value>(r.trim_start_matches('\u{feff}')).ok());
    let Some(v) = parsed else {
        let lines: Vec<&str> = stderr.trim().split('\n').collect();
        let tail = lines[lines.len().saturating_sub(3)..].join(" ");
        let why = if tail.trim().is_empty() { "SolidWorks did not answer.".to_string() } else { tail.trim().to_string() };
        return files.iter().map(|f| BridgeResult::failed(f, &why)).collect();
    };
    let list = match v {
        Value::Array(a) => a,
        other => vec![other],
    };
    let by_file: HashMap<String, &Value> = list.iter().filter_map(|r| r["file"].as_str().map(|f| (file_key(Path::new(f)), r))).collect();
    files
        .iter()
        .map(|f| match by_file.get(&file_key(f)) {
            None => BridgeResult::failed(f, "SolidWorks did not answer."),
            Some(r) => BridgeResult {
                file: f.clone(),
                error: r["error"].as_str().filter(|e| !e.is_empty()).map(str::to_string),
                changed: r["changed"] == json!(true),
            },
        })
        .collect()
}

/// Writes custom properties into SolidWorks files and saves them in place.
pub fn write_properties(files: &[(PathBuf, Map<String, Value>)]) -> Vec<BridgeResult> {
    let items = files.iter().map(|(f, p)| json!({ "file": f, "properties": p })).collect();
    run_job("properties", items, &files.iter().map(|(f, _)| f.clone()).collect::<Vec<_>>())
}

/// After a check-out: files that are open read-only in a running SolidWorks become writable there.
/// Does nothing (and starts nothing) when SolidWorks is not running.
pub fn make_writable(files: &[PathBuf]) -> Vec<BridgeResult> {
    run_job("writable", files.iter().map(|f| json!({ "file": f })).collect(), files)
}

/// Saves copies in another format: drawings as PDF, parts and assemblies as STEP.
pub fn export_files(files: &[(PathBuf, PathBuf)]) -> Vec<BridgeResult> {
    let items = files.iter().map(|(f, t)| json!({ "file": f, "target": t })).collect();
    run_job("export", items, &files.iter().map(|(f, _)| f.clone()).collect::<Vec<_>>())
}

/// The copy to make of a SolidWorks file when exporting, or None for other files.
pub fn export_target(file: &Path) -> Option<PathBuf> {
    let ext = file.extension()?.to_string_lossy().to_lowercase();
    let to = match ext.as_str() {
        "slddrw" => "pdf",
        "sldprt" | "sldasm" => "step",
        _ => return None,
    };
    Some(file.with_extension(to))
}
