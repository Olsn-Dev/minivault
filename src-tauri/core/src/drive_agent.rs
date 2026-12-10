//! Git LFS standalone custom transfer agent that stores objects in Google Drive. Ported from
//! src/core/drive-agent.ts. Git LFS starts it and talks with one JSON message per line:
//! in: init | upload | download | terminate; out: {} after init, then progress and complete
//! events per object. See git-lfs docs/custom-transfers.md.

use crate::drive::{DriveClient, DriveError, DriveErrorCode, AGENT_FULL, AGENT_NOT_SIGNED_IN};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

fn error_code(e: &DriveError) -> u16 {
    if e.status != 0 {
        e.status
    } else if e.code == DriveErrorCode::Unauthorized {
        401
    } else {
        500
    }
}

fn agent_message(e: &DriveError) -> String {
    match e.code {
        DriveErrorCode::Unauthorized => format!("{AGENT_NOT_SIGNED_IN} ({})", e.message),
        DriveErrorCode::Quota => format!("{AGENT_FULL} ({})", e.message),
        _ => e.message.clone(),
    }
}

fn random_hex() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
    format!("{:08x}", h.finish() as u32)
}

/// Runs the agent until `terminate` or the end of the input.
pub fn run_agent(config_path: &Path, input: impl BufRead, output: impl Write) -> std::io::Result<()> {
    let output = std::cell::RefCell::new(output);
    let send = |v: Value| -> std::io::Result<()> {
        let mut o = output.borrow_mut();
        writeln!(o, "{v}")?;
        o.flush()
    };
    let tmp_dir = config_path.parent().unwrap_or(Path::new(".")).join("lfs").join("tmp");
    let mut setup: Option<(DriveClient, String)> = None;
    for line in input.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(&line) else { continue };
        match req["event"].as_str() {
            Some("terminate") => break,
            Some("init") => {
                let r = std::fs::read_to_string(config_path).map_err(|e| e.to_string()).and_then(|t| serde_json::from_str::<Value>(&t).map_err(|e| e.to_string())).and_then(|c| {
                    let (Some(folder), Some(token)) = (c["folderId"].as_str().filter(|s| !s.is_empty()), c["tokenFile"].as_str().filter(|s| !s.is_empty())) else {
                        return Err("incomplete Drive configuration".to_string());
                    };
                    let chunk = c["chunkSize"].as_u64().map(|n| n as usize);
                    Ok((DriveClient::new(c["apiBase"].as_str(), &PathBuf::from(token), chunk), folder.to_string()))
                });
                match r {
                    Ok(s) => {
                        setup = Some(s);
                        send(json!({}))?;
                    }
                    Err(e) => send(json!({ "error": { "code": 32, "message": format!("MiniVault: Google Drive storage is not set up on this computer ({e}).") } }))?,
                }
            }
            Some(ev @ ("upload" | "download")) => {
                let oid = req["oid"].as_str().unwrap_or("").to_string();
                let Some((client, folder)) = &setup else {
                    send(json!({ "event": "complete", "oid": oid, "error": { "code": 32, "message": "MiniVault: the transfer agent was not initialized." } }))?;
                    continue;
                };
                let mut progress = |so_far: u64, since: u64| {
                    let _ = send(json!({ "event": "progress", "oid": oid, "bytesSoFar": so_far, "bytesSinceLast": since }));
                };
                let r = if ev == "upload" {
                    let p = PathBuf::from(req["path"].as_str().unwrap_or(""));
                    client.upload(folder, &oid, &p, req["size"].as_u64().unwrap_or(0), &mut progress).map(|_| None)
                } else {
                    let dest = tmp_dir.join(format!("drive-{oid}-{}", random_hex()));
                    std::fs::create_dir_all(&tmp_dir)?;
                    client.download(folder, &oid, &dest, &mut progress).map(|_| Some(dest))
                };
                match r {
                    Ok(None) => send(json!({ "event": "complete", "oid": oid }))?,
                    Ok(Some(dest)) => send(json!({ "event": "complete", "oid": oid, "path": dest.to_string_lossy() }))?,
                    Err(e) => send(json!({ "event": "complete", "oid": oid, "error": { "code": error_code(&e), "message": agent_message(&e) } }))?,
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// The agent as a program: `<program> [--drive-agent] --config <minivault-drive.json>`.
/// Returns the exit code.
pub fn main_with_args(args: &[String]) -> i32 {
    let Some(i) = args.iter().position(|a| a == "--config") else {
        eprintln!("usage: minivault --drive-agent --config <minivault-drive.json>");
        return 2;
    };
    let Some(config) = args.get(i + 1) else { return 2 };
    match run_agent(Path::new(config), std::io::stdin().lock(), std::io::stdout().lock()) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("MiniVault Drive agent failed: {e}");
            1
        }
    }
}
