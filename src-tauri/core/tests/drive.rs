//! Google Drive storage: v2's transfer agent and 1.x's (node drive-agent.ts) must read and write
//! the same Drive folder, so a team can mix versions. Only the fake Drive in test/ is used.
mod support;

use minivault_core::drive::{self, DriveClient};
use minivault_core::drive_agent::run_agent;
use minivault_core::git::GitIdentity;
use minivault_core::vault::{drive_error, StorageFor, Vault, VaultOptions};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use support::{FakeGitHub, TempDir};

fn opts(gh: &FakeGitHub, root: &Path, user: &str) -> VaultOptions {
    VaultOptions {
        me: user.into(),
        token: Arc::new(Mutex::new(format!("tok-{user}"))),
        auth_prefix: gh.lfs.clone(),
        identity: Some(GitIdentity { name: user.into(), email: format!("{user}@example.com") }),
        global_config_path: Some(root.join(format!("{user}.gitconfig"))),
        lfs_url: Some(format!("{}drive.git/info/lfs", gh.lfs)),
        retry_delay: Duration::from_millis(20),
    }
}

fn storage_for(gh: &FakeGitHub, root: &Path, user: &str) -> StorageFor {
    let (api, token) = (gh.drive.clone(), root.join(format!("{user}-google.json")).to_string_lossy().into_owned());
    Box::new(move |s: &Value| {
        let f = s["folderId"].as_str()?;
        Some(json!({ "folderId": f, "tokenFile": token, "apiBase": api }))
    })
}

fn sha(b: &[u8]) -> String {
    Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect()
}

fn setup() {
    drive::set_agent_program(PathBuf::from(env!("CARGO_BIN_EXE_minivault-drive-agent")));
}

#[test]
fn v2_and_1x_share_a_vault_kept_in_google_drive() {
    setup();
    let mut gh = FakeGitHub::start();
    let dir = TempDir::new("mv2-drive");
    let d = dir.path().to_path_buf();
    let fx = gh.cmd(json!({ "cmd": "drive-vault", "root": d }));
    let objects = gh.cmd(json!({ "cmd": "drive-objects" }));
    assert_eq!(objects["objects"].as_array().unwrap().len(), 2, "{objects}");
    assert_eq!(objects["lfs"], 0, "1.x put nothing in GitHub LFS");

    // bertil (v2) clones: the vault's storage is followed before any file is downloaded.
    let bare = fx["bare"].as_str().unwrap();
    let bertil = Vault::clone_with_storage(bare, &d.join("bertil"), opts(&gh, &d, "bertil"), None, false, Some(storage_for(&gh, &d, "bertil"))).unwrap();
    assert_eq!(bertil.storage_kind(), "google-drive");
    for f in ["Parts/housing.sldprt", "Parts/lid.sldprt"] {
        assert_eq!(std::fs::read(d.join("bertil").join(f)).unwrap(), std::fs::read(d.join("anna-drive").join(f)).unwrap(), "{f} from Drive");
    }
    let cfg: Value = serde_json::from_str(&std::fs::read_to_string(d.join("bertil/.git/minivault-drive.json")).unwrap()).unwrap();
    assert_eq!(cfg["folderId"], fx["folderId"]);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(d.join("bertil/.git/minivault-drive.json")).unwrap().permissions().mode() & 0o777, 0o600, "the agent settings are private");
    }

    // bertil checks in a new version; it goes to Drive, not GitHub LFS.
    let part = "Parts/housing.sldprt".to_string();
    bertil.checkout(std::slice::from_ref(&part), &[]).unwrap();
    let new: Vec<u8> = (0..400_000u32).map(|i| (i * 7 % 253) as u8).collect();
    std::fs::write(d.join("bertil").join(&part), &new).unwrap();
    assert_eq!(bertil.checkin(std::slice::from_ref(&part), "From v2").unwrap().to_json(), json!({ "status": "done" }));
    let objects = gh.cmd(json!({ "cmd": "drive-objects" }));
    assert!(objects["objects"].as_array().unwrap().contains(&json!(sha(&new))), "{objects}");
    assert_eq!(objects["lfs"], 0, "v2 put nothing in GitHub LFS");

    // anna (1.x, node drive-agent.ts) downloads what v2 uploaded.
    let r = gh.cmd(json!({ "cmd": "vault-call", "drive": true, "dir": d.join("anna-drive"), "user": "anna", "method": "getLatest", "args": [{}] }));
    assert!(r.get("error").is_none(), "{r}");
    assert_eq!(std::fs::read(d.join("anna-drive").join(&part)).unwrap(), new, "1.x read v2's upload");

    // Back to GitHub LFS for this computer: every trace of the agent is removed.
    bertil.use_storage(None).unwrap();
    assert!(!d.join("bertil/.git/minivault-drive.json").exists());
    let cfg = std::process::Command::new("git").args(["config", "--local", "--get-regexp", "lfs"]).current_dir(d.join("bertil")).output().unwrap();
    assert!(!String::from_utf8_lossy(&cfg.stdout).contains("minivault-drive"), "{}", String::from_utf8_lossy(&cfg.stdout));
}

#[test]
fn the_agent_speaks_the_git_lfs_protocol_and_reports_drive_errors() {
    let mut gh = FakeGitHub::start();
    let dir = TempDir::new("mv2-drive-agent");
    let d = dir.path().to_path_buf();
    let fx = gh.cmd(json!({ "cmd": "drive-vault", "root": d }));
    let folder = fx["folderId"].as_str().unwrap();
    let objects = gh.cmd(json!({ "cmd": "drive-objects" }));
    let oid = objects["objects"][0].as_str().unwrap().to_string();
    std::fs::create_dir_all(d.join("git")).unwrap();
    let cfg = d.join("git/minivault-drive.json");
    let api = gh.drive.clone();
    let write_cfg = |token: &str| {
        std::fs::write(&cfg, json!({ "folderId": folder, "apiBase": api, "tokenFile": d.join(token), "chunkSize": 262144 }).to_string()).unwrap()
    };
    write_cfg("bertil-google.json");

    // Download, then an upload in several chunks (resumable upload), then terminate.
    let up: Vec<u8> = (0..700_000u32).map(|i| (i % 249) as u8).collect();
    std::fs::write(d.join("up.bin"), &up).unwrap();
    let up_oid = sha(&up);
    let input = [
        json!({ "event": "init", "operation": "download", "remote": "origin", "concurrent": true, "concurrenttransfers": 3 }),
        json!({ "event": "download", "oid": oid, "size": 0 }),
        json!({ "event": "upload", "oid": up_oid, "size": up.len(), "path": d.join("up.bin") }),
        json!({ "event": "download", "oid": "0".repeat(64), "size": 1 }),
        json!({ "event": "terminate" }),
    ]
    .iter()
    .map(|v| v.to_string() + "\n")
    .collect::<String>();
    let mut out = Vec::new();
    run_agent(&cfg, input.as_bytes(), &mut out).unwrap();
    let lines: Vec<Value> = String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(lines[0], json!({}), "init is answered with {{}}");
    let complete: Vec<&Value> = lines.iter().filter(|l| l["event"] == "complete").collect();
    assert_eq!(complete.len(), 3, "{lines:?}");
    let got = std::fs::read(complete[0]["path"].as_str().unwrap()).unwrap();
    assert_eq!(sha(&got), oid, "the download is the object");
    assert!(complete[0]["path"].as_str().unwrap().contains(&format!("drive-{oid}-")));
    assert!(complete[1].get("error").is_none(), "{:?}", complete[1]);
    let progress = lines.iter().filter(|l| l["event"] == "progress" && l["oid"] == up_oid.as_str()).count();
    assert!(progress >= 3, "progress per chunk: {progress}");
    assert!(gh.cmd(json!({ "cmd": "drive-objects" }))["objects"].as_array().unwrap().contains(&json!(up_oid)));
    let missing = complete[2]["error"]["message"].as_str().unwrap();
    assert_eq!(drive_error(missing).unwrap().info()["key"], "err.driveObjectMissing", "{missing}");
    assert_eq!(drive_error(missing).unwrap().info()["params"]["oid"], "000000000000");

    // A second upload of the same object is skipped (already in the folder).
    let client = DriveClient::new(Some(&gh.drive), &d.join("bertil-google.json"), None);
    assert!(!client.upload(folder, &up_oid, &d.join("up.bin"), up.len() as u64, &mut |_, _| {}).unwrap());

    // Not signed in: the message Git LFS passes on is recognised again.
    write_cfg("nobody-google.json");
    let input = [json!({ "event": "init" }), json!({ "event": "download", "oid": oid, "size": 1 })].iter().map(|v| v.to_string() + "\n").collect::<String>();
    let mut out = Vec::new();
    run_agent(&cfg, input.as_bytes(), &mut out).unwrap();
    let last: Value = serde_json::from_str(String::from_utf8(out).unwrap().lines().last().unwrap()).unwrap();
    let msg = last["error"]["message"].as_str().unwrap();
    assert_eq!(drive_error(msg).unwrap().info()["key"], "err.driveNotSignedIn", "{msg}");
    assert_eq!(drive_error("MiniVault: Google Drive is full (x)").unwrap().info()["key"], "err.driveFull");
}

#[test]
fn the_drive_check_finds_deleted_versions_and_sending_again_puts_them_back() {
    setup();
    let mut gh = FakeGitHub::start();
    let dir = TempDir::new("mv2-drive-check");
    let d = dir.path().to_path_buf();
    let fx = gh.cmd(json!({ "cmd": "drive-vault", "root": d }));
    let folder = fx["folderId"].as_str().unwrap().to_string();
    let bare = fx["bare"].as_str().unwrap();
    let bertil = Vault::clone_with_storage(bare, &d.join("bertil"), opts(&gh, &d, "bertil"), None, false, Some(storage_for(&gh, &d, "bertil"))).unwrap();
    let client = DriveClient::new(Some(gh.drive.as_str()), &d.join("bertil-google.json"), None);

    // Everything the history needs is in the folder.
    let all = bertil.check_drive(&client, &folder).unwrap();
    assert_eq!((all.total, all.found, all.missing.len()), (2, 2, 0), "{:?}", all.to_json());

    // Someone deletes one version in Drive: the check names it, and this computer still has it.
    let objects = gh.cmd(json!({ "cmd": "drive-objects" }));
    let oids: Vec<String> = objects["objects"].as_array().unwrap().iter().map(|o| o.as_str().unwrap().to_string()).collect();
    assert_eq!(gh.cmd(json!({ "cmd": "drive-forget", "oid": oids[0] }))["removed"], true);
    let one = bertil.check_drive(&client, &folder).unwrap();
    assert_eq!((one.found, one.missing.len()), (1, 1));
    assert_eq!(one.missing[0].oid, oids[0]);
    assert!(one.missing[0].on_this_computer);
    assert!(one.missing[0].path.ends_with(".sldprt"), "the report names the file: {}", one.missing[0].path);
    let j = one.to_json();
    assert_eq!((j["missingCount"].as_u64(), j["fixable"].as_u64()), (Some(1), Some(1)));
    assert_eq!(j["missing"][0]["oid"].as_str().unwrap().len(), 12, "only a short id goes to the screen");

    // Sending again from this computer fixes it.
    let (sent, still) = bertil.resend_to_drive(&client, &folder, &mut |_, _| {}).unwrap();
    assert_eq!((sent, still), (1, 0));
    assert!(gh.cmd(json!({ "cmd": "drive-objects" }))["objects"].as_array().unwrap().contains(&json!(oids[0])));
    assert_eq!(bertil.check_drive(&client, &folder).unwrap().missing.len(), 0);

    // Both deleted, and this computer has lost one of them: only the other can be sent.
    for o in &oids {
        gh.cmd(json!({ "cmd": "drive-forget", "oid": o }));
    }
    let local = drive::local_objects(&d.join("bertil/.git"));
    std::fs::remove_file(&local.iter().find(|(o, _, _)| *o == oids[1]).unwrap().1).unwrap();
    let two = bertil.check_drive(&client, &folder).unwrap();
    assert_eq!(two.missing.len(), 2);
    assert_eq!(two.to_json()["fixable"], 1);
    let (sent, still) = bertil.resend_to_drive(&client, &folder, &mut |_, _| {}).unwrap();
    assert_eq!((sent, still), (1, 1), "the version nobody here has stays missing, and is reported as such");

    // The folder itself: fine, and gone.
    assert!(client.folder_ok(&folder).is_ok());
    assert!(client.folder_ok("no-such-folder").is_err());
}
