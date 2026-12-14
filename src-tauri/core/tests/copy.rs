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

#[test]
fn parts_used_from_outside_the_vault_are_found() {
    // Wish 3: an assembly checked in from here uses a part kept in another project folder.
    let mut gh = FakeGitHub::start();
    let t = TempDir::new("mv2-outside");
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
    let elsewhere = r.join("Other project");
    std::fs::create_dir_all(&elsewhere).unwrap();
    let bolt = elsewhere.join("Bolt M8.SLDPRT");
    gh.cmd(json!({ "cmd": "sw-write", "file": bolt, "type": "PART" }));
    let gone = r.join("Gone/Washer.SLDPRT");
    let asm = v.dir.join("Asm/top.SLDASM");
    gh.cmd(json!({ "cmd": "sw-write", "file": asm, "type": "ASSEMBLY", "refs": [
        { "file": "C:\\Work\\shaft.SLDPRT", "type": "PART", "count": 2 },
        { "file": bolt, "type": "PART", "count": 4 },
        { "file": gone, "type": "PART", "count": 1 },
    ] }));

    let found = v.outside_references(&["Asm/top.SLDASM".into(), "Parts/shaft.SLDPRT".into()]).unwrap();
    let view: Vec<(String, bool)> = found.iter().map(|f| (f["name"].as_str().unwrap().to_string(), f["here"].as_bool().unwrap())).collect();
    assert_eq!(view, vec![("Bolt M8.SLDPRT".to_string(), true), ("Washer.SLDPRT".to_string(), false)], "shaft is in the vault: {found:?}");
    assert_eq!(found[0]["from"], "Asm/top.SLDASM");
    assert_eq!(found[0]["storedPath"], bolt.to_string_lossy().as_ref());

    // Brought in next to the assembly, it is no longer outside.
    v.add_files(&[bolt], "Asm").unwrap();
    let found = v.outside_references(&["Asm/top.SLDASM".into()]).unwrap();
    assert_eq!(found.len(), 1, "{found:?}");
}

#[test]
fn a_pdf_is_read_for_showing_also_when_not_downloaded() {
    // Wish 4.
    let mut gh = FakeGitHub::start();
    let t = TempDir::new("mv2-pdf");
    let r = t.path().to_path_buf();
    let fx = gh.cmd(json!({ "cmd": "vault-fixture", "root": r }));
    let opts = |me: &str| VaultOptions {
        me: me.into(),
        token: Arc::new(Mutex::new(format!("tok-{me}"))),
        auth_prefix: gh.lfs.clone(),
        identity: Some(GitIdentity { name: me.into(), email: format!("{me}@example.com") }),
        global_config_path: Some(r.join(format!("{me}.gitconfig"))),
        lfs_url: Some(format!("{}vault.git/info/lfs", gh.lfs)),
        retry_delay: Duration::from_millis(20),
    };
    let bare = fx["bare"].as_str().unwrap();
    let anna = Vault::clone_vault(bare, &r.join("anna-rs"), opts("anna"), None, false).unwrap();
    let pdf: Vec<u8> = b"%PDF-1.4\n".iter().copied().chain((0..30_000u32).map(|i| (i % 251) as u8)).collect();
    std::fs::create_dir_all(anna.dir.join("Manuals")).unwrap();
    std::fs::write(anna.dir.join("Manuals/manual.pdf"), &pdf).unwrap();
    assert_eq!(anna.checkin(&["Manuals/manual.pdf".into()], "Manual").unwrap().to_json(), json!({ "status": "done" }));
    assert_eq!(anna.pdf_data("Manuals/manual.pdf").unwrap().as_deref(), Some(pdf.as_slice()), "downloaded");

    let bertil = Vault::clone_vault(bare, &r.join("bertil-rs"), opts("bertil"), Some(&["Drawings".to_string()]), false).unwrap();
    assert!(!bertil.dir.join("Manuals/manual.pdf").exists());
    assert_eq!(bertil.pdf_data("Manuals/manual.pdf").unwrap().as_deref(), Some(pdf.as_slice()), "from the server");
    assert_eq!(bertil.pdf_data("Parts/shaft.SLDPRT").unwrap(), None, "not a PDF");
    assert_eq!(bertil.pdf_data("Manuals/none.pdf").unwrap(), None);
}
