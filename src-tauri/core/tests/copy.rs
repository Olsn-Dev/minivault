//! Wish 8: copying several files into a folder makes new files, never overwriting one.
mod support;

use minivault_core::git::GitIdentity;
use minivault_core::vault::{Vault, VaultOptions};
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use support::{FakeGitHub, TempDir};

#[test]
fn copies_are_new_files_and_never_overwrite() {
    let mut gh = FakeGitHub::start();
    let t = TempDir::new("mv2-copy");
    let r = t.path().to_path_buf();
    let fx = gh.cmd(json!({ "cmd": "vault-fixture", "root": r }));
    let opts = VaultOptions {
        me: "bertil".into(),
        token: Arc::new(Mutex::new("tok-bertil".into())),
        auth_prefix: gh.lfs.clone(),
        identity: Some(GitIdentity { name: "bertil".into(), email: "bertil@example.com".into() }),
        global_config_path: Some(r.join("bertil.gitconfig")),
        lfs_url: Some(format!("{}vault.git/info/lfs", gh.lfs)),
        retry_delay: Duration::from_millis(20),
    };
    let v = Vault::clone_vault(fx["bare"].as_str().unwrap(), &r.join("rs"), opts, None, false).unwrap();
    let files = vec!["Parts/shaft.SLDPRT".to_string(), "Docs/notes.txt".to_string()];
    let before: Vec<Vec<u8>> = files.iter().map(|f| std::fs::read(v.dir.join(f)).unwrap()).collect();

    // Into another (new) folder: same names.
    assert_eq!(v.copy_files(&files, "Copies/2026").unwrap(), vec!["Copies/2026/shaft.SLDPRT", "Copies/2026/notes.txt"]);
    // Into the same folders: "(copy)", then "(copy 2)".
    assert_eq!(v.copy_files(&files[..1], "Parts").unwrap(), vec!["Parts/shaft (copy).SLDPRT"]);
    assert_eq!(v.copy_files(&files[..1], "Parts").unwrap(), vec!["Parts/shaft (copy 2).SLDPRT"]);
    for (f, b) in files.iter().zip(&before) {
        assert_eq!(&std::fs::read(v.dir.join(f)).unwrap(), b, "the original is unchanged");
    }
    assert_eq!(std::fs::read(v.dir.join("Parts/shaft (copy).SLDPRT")).unwrap(), before[0]);
    // They are new files, checked in as usual.
    let s = serde_json::to_value(v.status(false, false).unwrap()).unwrap();
    let new: Vec<&str> = s["files"].as_array().unwrap().iter().filter(|f| f["tracked"] == false).map(|f| f["path"].as_str().unwrap()).collect();
    assert_eq!(new.len(), 4, "{new:?}");
    let all: Vec<String> = new.iter().map(|s| s.to_string()).collect();
    assert_eq!(v.checkin(&all, "Copies").unwrap().to_json(), json!({ "status": "done" }));
    // Refused: a file that is not here, and a folder outside the vault.
    assert!(v.copy_files(&["Parts/none.SLDPRT".into()], "").is_err());
    assert!(v.copy_files(&files[..1], "../out").is_err());
}
