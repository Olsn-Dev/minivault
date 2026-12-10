// MiniVault v2 spike: the unchanged 1.x UI in Tauri 2, with a few API methods in Rust.
// See docs/v2-spike.md. Reads a userData folder (settings.json, session.json) in the 1.x formats
// and never writes it; never renews the sign-in token.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod git;
mod vault;

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

const BRIDGE: &str = include_str!("bridge.js");
const METHODS: &str = include_str!("api-methods.json");

/// The userData folder: MINIVAULT_USER_DATA (as in main.ts), otherwise a folder of the spike's
/// own. The spike never uses the installed app's folder ("MiniVault") and its sign-in by itself;
/// v2 proper will use that folder, in the same formats.
pub fn user_data_dir() -> PathBuf {
    if let Ok(d) = std::env::var("MINIVAULT_USER_DATA") {
        return PathBuf::from(d);
    }
    if cfg!(windows) {
        PathBuf::from(std::env::var("APPDATA").unwrap_or_default()).join("MiniVault Spike")
    } else {
        PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Library/Application Support/MiniVault Spike")
    }
}

pub fn http() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(20))).build().into())
}

fn read_json(name: &str) -> Value {
    std::fs::read_to_string(user_data_dir().join(name)).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(json!({}))
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Result<T> as the UI expects it.
fn ok(v: Value) -> Value {
    json!({ "ok": true, "value": v })
}
fn err(details: impl Into<String>) -> Value {
    json!({ "ok": false, "error": { "key": "err.unexpected", "params": { "details": details.into() } } })
}

#[derive(Default)]
struct State {
    vault: Option<Value>,
    token: Option<String>,
    login: Option<String>,
    names: std::collections::HashMap<String, String>,
}

/// The access token from session.json, if it is still valid. The spike never renews it (a
/// refresh token works only once; renewing here would sign the installed 1.x app out).
fn stored_token() -> Option<String> {
    let s = read_json("session.json");
    if s["kind"] != "github-app" {
        return None;
    }
    let exp = s["expiresAt"].as_u64().unwrap_or(u64::MAX);
    if exp <= now_ms() + 60_000 {
        return None;
    }
    s["token"].as_str().map(String::from)
}

fn github_get(token: &str, path: &str) -> Result<Value, String> {
    http()
        .get(&format!("https://api.github.com{path}"))
        .header("Authorization", &format!("Bearer {token}"))
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "MiniVault")
        .call()
        .map_err(|e| e.to_string())?
        .body_mut()
        .read_json()
        .map_err(|e| e.to_string())
}

fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        o => o,
    }
}

fn known_vaults() -> Vec<Value> {
    read_json("settings.json")["vaults"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|v| v["dir"].as_str().is_some_and(|d| Path::new(d).join(".git").exists()))
        .collect()
}

fn call(app: &tauri::AppHandle, method: &str, args: &[Value]) -> Value {
    let state = app.state::<Mutex<State>>();
    match method {
        "appInfo" => {
            let s = read_json("settings.json");
            json!({
                "platform": platform(), "version": app.package_info().version.to_string(),
                "language": s["language"].as_str().unwrap_or("en"), "theme": s["theme"].as_str().unwrap_or("system"),
                "tutorialSeen": s["tutorialSeen"] == true, "solidWorks": false, "writeProperties": s["writeProperties"] == true,
                "notifications": s.get("notifications"), "presence": s.get("presence"),
            })
        }
        "currentUser" => {
            let Some(token) = stored_token() else { return ok(json!({ "user": null, "configured": true })) };
            match github_get(&token, "/user") {
                Ok(u) => {
                    let mut st = state.lock().unwrap();
                    st.token = Some(token);
                    st.login = u["login"].as_str().map(String::from);
                    ok(json!({ "user": { "id": u["id"], "login": u["login"], "name": u["name"], "avatarUrl": u["avatar_url"] }, "configured": true }))
                }
                Err(e) => err(e),
            }
        }
        "knownVaults" => json!(known_vaults()),
        "openVault" => {
            let dir = args.first().and_then(Value::as_str).unwrap_or("");
            match known_vaults().into_iter().find(|v| v["dir"] == dir) {
                Some(v) => {
                    state.lock().unwrap().vault = Some(v.clone());
                    ok(v)
                }
                None => json!({ "ok": false, "error": { "key": "err.notAVault", "params": { "dir": dir } } }),
            }
        }
        "closeVault" => {
            state.lock().unwrap().vault = None;
            Value::Null
        }
        "status" => {
            let fetch = args.first().and_then(Value::as_bool).unwrap_or(false);
            let (dir, token, me) = {
                let st = state.lock().unwrap();
                let Some(v) = st.vault.as_ref() else { return err("no vault open") };
                (v["dir"].as_str().unwrap_or("").to_string(), st.token.clone(), st.login.clone())
            };
            let v = vault::Vault { dir: Path::new(&dir), token: token.as_deref(), me: me.as_deref() };
            // Without a valid token only the local part can be shown (no locks).
            match v.status(token.is_some(), fetch) {
                Ok((mut s, owners)) => {
                    let mut names = serde_json::Map::new();
                    for o in owners {
                        let cached = state.lock().unwrap().names.get(&o).cloned();
                        let name = cached.unwrap_or_else(|| {
                            let n = token
                                .as_deref()
                                .and_then(|t| github_get(t, &format!("/users/{o}")).ok())
                                .and_then(|u| u["name"].as_str().map(String::from))
                                .unwrap_or_else(|| o.clone());
                            state.lock().unwrap().names.insert(o.clone(), n.clone());
                            n
                        });
                        names.insert(o, json!(name));
                    }
                    s["names"] = Value::Object(names);
                    s["checkedAt"] = json!(iso_now());
                    ok(s)
                }
                Err(e) => err(e),
            }
        }
        _ => err(format!("{method} is not in the Tauri spike")),
    }
}

fn iso_now() -> String {
    // Enough for the UI's "checked at" (it parses with new Date()).
    let s = now_ms() / 1000;
    let (days, secs) = (s / 86_400, s % 86_400);
    let (y, m, d) = civil_from_days(days as i64);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", secs / 3600, secs % 3600 / 60, secs % 60)
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// The one IPC entry point: the bridge sends every ported API method here. Runs off the main thread.
#[tauri::command(async)]
fn mv(app: tauri::AppHandle, method: String, args: Vec<Value>) -> Value {
    let t = std::time::Instant::now();
    let r = call(&app, &method, &args);
    println!("SPIKE-CALL {method} {} ms", t.elapsed().as_millis());
    r
}

#[tauri::command]
fn spike_mark(name: String, at: u64, extra: u64) {
    println!("SPIKE-MARK {name} {at} {extra}");
}

#[tauri::command]
fn spike_log(line: String) {
    println!("SPIKE-LOG {line}");
}

fn main() {
    let start = now_ms();
    println!("SPIKE-MARK start {start} 0");
    tauri::Builder::default()
        .manage(Mutex::new(State::default()))
        .invoke_handler(tauri::generate_handler![mv, spike_mark, spike_log])
        .setup(|app| {
            // Same size as the Electron window (main.ts).
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("MiniVault")
                .inner_size(1180.0, 760.0)
                .min_inner_size(820.0, 520.0)
                .initialization_script(&format!("const METHODS = {METHODS};\n{BRIDGE}"))
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the MiniVault spike");
}
