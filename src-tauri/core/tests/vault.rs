//! The vault's status (the file list) from v2 must be what 1.x gives for the same folder.
//! 1.x's own Vault builds the scenario and reads its status (test/serve-fakes.ts); v2 clones,
//! opens and reads the same vault against the same fake Git LFS server.
mod support;

use minivault_core::git::GitIdentity;
use minivault_core::vault::{clean_folder, gitattributes_content, next_revision, revision_tag, Vault, VaultOptions};
use serde_json::{json, Value};
use std::path::Path;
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
        lfs_url: Some(format!("{}vault.git/info/lfs", gh.lfs)),
        retry_delay: Duration::from_millis(20),
    }
}

/// 1.x's status of `dir` as `user`.
fn ts_status(gh: &mut FakeGitHub, dir: &Path, user: &str) -> Value {
    gh.cmd(json!({ "cmd": "vault-status", "dir": dir, "user": user }))["status"].clone()
}

fn rs_status(v: &Vault) -> Value {
    serde_json::to_value(v.status(true, true).unwrap()).unwrap()
}

/// Compares two statuses field by field, with a readable message for the first difference.
fn assert_same(rs: &Value, ts: &Value, what: &str) {
    let paths = |s: &Value| s["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(paths(rs), paths(ts), "{what}: files or their order differ");
    for (a, b) in rs["files"].as_array().unwrap().iter().zip(ts["files"].as_array().unwrap()) {
        assert_eq!(a, b, "{what}: {} differs", b["path"]);
    }
    for k in ["ahead", "behind", "pending", "folders", "viewOnly", "interrupted"] {
        assert_eq!(rs[k], ts[k], "{what}: {k} differs");
    }
}

fn file<'a>(s: &'a Value, p: &str) -> &'a Value {
    s["files"].as_array().unwrap().iter().find(|f| f["path"] == p).unwrap_or_else(|| panic!("{p} missing"))
}

#[test]
fn status_is_the_same_as_in_1x_for_the_owner_a_full_clone_a_partial_and_a_view_only_one() {
    let mut gh = FakeGitHub::start();
    let root = TempDir::new("mv2-vault");
    let r = root.path();
    let fx = gh.cmd(json!({ "cmd": "vault-fixture", "root": r }));
    let bare = fx["bare"].as_str().unwrap().to_string();

    // anna's own folder: her lock, her changed file, a loose file, revisions and versions.
    let anna = Vault::open(&r.join("anna"), opts(&gh, r, "anna")).unwrap();
    let rs = rs_status(&anna);
    assert_same(&rs, &ts_status(&mut gh, &r.join("anna"), "anna"), "anna");
    let p = file(&rs, "Parts/rear bracket ÅÄÖ.sldprt");
    assert_eq!((p["revision"].clone(), p["changedSinceRevision"].clone(), p["version"].clone()), (json!("A"), json!(true), json!(1)));
    let q = file(&rs, "Parts/shaft.SLDPRT");
    assert_eq!((q["lockState"].clone(), q["modified"].clone()), (json!("locked-by-me"), json!(true)));
    assert_eq!(file(&rs, "loose file.txt")["tracked"], false);

    // bertil clones with v2 and with 1.x; then anna checks in more.
    let bertil = Vault::clone_vault(&bare, &r.join("rs-bertil"), opts(&gh, r, "bertil"), None, false).unwrap();
    gh.cmd(json!({ "cmd": "vault-clone", "dir": r.join("ts-bertil"), "user": "bertil" }));
    assert_eq!(std::fs::read(r.join("rs-bertil/Parts/shaft.SLDPRT")).unwrap(), std::fs::read(r.join("ts-bertil/Parts/shaft.SLDPRT")).unwrap(), "LFS content downloaded");
    gh.cmd(json!({ "cmd": "vault-more", "root": r }));
    // A local change and a new file in both copies.
    for d in ["rs-bertil", "ts-bertil"] {
        std::fs::write(r.join(d).join("Docs/notes.txt"), "changed here").unwrap();
        std::fs::write(r.join(d).join("Docs/new.txt"), "new here").unwrap();
    }
    let rs = rs_status(&bertil);
    assert_same(&rs, &ts_status(&mut gh, &r.join("ts-bertil"), "bertil"), "bertil");
    assert_eq!(file(&rs, "Parts/shaft.SLDPRT")["lockState"], "locked-by-other");
    assert_eq!(file(&rs, "Parts/cover.sldprt")["inWorkspace"], false, "new on the server only");
    assert_eq!(file(&rs, "Drawings/rear bracket ÅÄÖ.slddrw")["newerOnServer"], true);
    assert_eq!(rs["behind"], 1);
    // Not checked out: read-only, in both.
    for d in ["rs-bertil", "ts-bertil"] {
        assert!(std::fs::metadata(r.join(d).join("Parts/shaft.SLDPRT")).unwrap().permissions().readonly(), "{d}");
    }

    // Only the Drawings folder.
    let part = Vault::clone_vault(&bare, &r.join("rs-part"), opts(&gh, r, "bertil"), Some(&["Drawings".to_string()]), false).unwrap();
    gh.cmd(json!({ "cmd": "vault-clone", "dir": r.join("ts-part"), "user": "bertil", "folders": ["Drawings"] }));
    let rs = rs_status(&part);
    assert_same(&rs, &ts_status(&mut gh, &r.join("ts-part"), "bertil"), "partial");
    assert_eq!(rs["folders"], json!(["Drawings"]));

    // View only: no files downloaded.
    let view = Vault::clone_vault(&bare, &r.join("rs-view"), opts(&gh, r, "bertil"), None, true).unwrap();
    gh.cmd(json!({ "cmd": "vault-clone", "dir": r.join("ts-view"), "user": "bertil", "viewOnly": true }));
    let rs = rs_status(&view);
    assert_same(&rs, &ts_status(&mut gh, &r.join("ts-view"), "bertil"), "view only");
    assert_eq!(rs["viewOnly"], true);
    assert!(!r.join("rs-view/Parts").exists());
}

#[test]
fn an_empty_remote_is_initialized_and_a_folder_must_be_empty_or_a_vault() {
    let gh = FakeGitHub::start();
    let root = TempDir::new("mv2-vault");
    let r = root.path();
    std::fs::write(r.join("anna.gitconfig"), "").unwrap();
    let bare = r.join("empty.git");
    minivault_core::git::git(&["init", "--bare", "-b", "main", &bare.to_string_lossy()], r, &Default::default(), &Default::default()).unwrap();
    let v = Vault::clone_vault(&bare.to_string_lossy(), &r.join("first"), opts(&gh, r, "anna"), None, false).unwrap();
    assert_eq!(std::fs::read_to_string(r.join("first/.gitattributes")).unwrap(), gitattributes_content());
    let s = v.status(false, false).unwrap();
    assert!(s.files.is_empty());
    assert_eq!((s.ahead, s.behind), (0, 0));

    std::fs::create_dir_all(r.join("busy")).unwrap();
    std::fs::write(r.join("busy/x.txt"), "x").unwrap();
    let e = Vault::clone_vault(&bare.to_string_lossy(), &r.join("busy"), opts(&gh, r, "anna"), None, false).err().unwrap();
    assert_eq!(e.info()["key"], "err.folderNotEmpty");
    let e = Vault::open(&r.join("busy"), opts(&gh, r, "anna")).err().unwrap();
    assert_eq!(e.info()["key"], "err.notAVault");
}

#[test]
fn an_unreachable_lock_server_is_an_error_not_an_empty_list() {
    let gh = FakeGitHub::start();
    let root = TempDir::new("mv2-vault");
    let r = root.path();
    std::fs::write(r.join("anna.gitconfig"), "").unwrap();
    let bare = r.join("v.git");
    minivault_core::git::git(&["init", "--bare", "-b", "main", &bare.to_string_lossy()], r, &Default::default(), &Default::default()).unwrap();
    let mut o = opts(&gh, r, "anna");
    let v = Vault::clone_vault(&bare.to_string_lossy(), &r.join("a"), o.clone(), None, false).unwrap();
    drop(v);
    o.lfs_url = Some("http://127.0.0.1:9/vault.git/info/lfs".into());
    let v = Vault::open(&r.join("a"), o).unwrap();
    assert_eq!(v.status(true, false).err().unwrap().info()["key"], "err.serverUnreachable");
    assert!(v.status(false, false).is_ok(), "local status works offline");
}

#[test]
fn revision_letters_tags_and_folder_names_as_in_1x() {
    assert_eq!(next_revision(&[]), "A");
    assert_eq!(next_revision(&["A", "B", "H"]), "J");
    assert_eq!(next_revision(&["Y"]), "AA");
    assert_eq!(revision_tag("Parts/rear bracket ÅÄÖ.sldprt", "B"), "rev/Parts%2Frear%20bracket%20%C3%85%C3%84%C3%96%2Esldprt/B");
    assert_eq!(clean_folder(" Parts\\\\Sub/ "), Some("Parts/Sub".into()));
    assert_eq!(clean_folder(""), Some("".into()));
    for bad in ["..", "a/./b", ".git", "a:b", "x.", "a/b./c"] {
        assert_eq!(clean_folder(bad), None, "{bad}");
    }
}
