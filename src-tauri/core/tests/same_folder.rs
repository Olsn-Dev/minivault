//! The update from 1.x to v2 (and the way back) keeps the vault folder: whatever one version left
//! in it, the other must see the same way and be able to finish. 1.x and v2 take turns in the
//! same folder (ts-bertil, test/serve-fakes.ts), both as bertil, each opening it anew as after a
//! restart; anna checks in from elsewhere.
mod support;

use minivault_core::git::GitIdentity;
use minivault_core::vault::{Vault, VaultOptions};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use support::{FakeGitHub, TempDir};

const DRAWING: &str = "Drawings/rear bracket ÅÄÖ.slddrw";
const PART: &str = "Parts/rear bracket ÅÄÖ.sldprt";
const NOTES: &str = "Docs/notes.txt";
const NEW: &str = "Docs/started in 1.x.txt";

fn opts(gh: &FakeGitHub, root: &Path) -> VaultOptions {
    VaultOptions {
        me: "bertil".into(),
        token: Arc::new(Mutex::new("tok-bertil".into())),
        auth_prefix: gh.lfs.clone(),
        identity: Some(GitIdentity { name: "bertil".into(), email: "bertil@example.com".into() }),
        global_config_path: Some(root.join("bertil.gitconfig")),
        lfs_url: Some(format!("{}vault.git/info/lfs", gh.lfs)),
        retry_delay: Duration::from_millis(20),
    }
}

struct Folder {
    gh: FakeGitHub,
    _root: TempDir,
    root: PathBuf,
}

impl Folder {
    fn new() -> Folder {
        let mut gh = FakeGitHub::start();
        let root = TempDir::new("mv2-same");
        let r = root.path().to_path_buf();
        gh.cmd(json!({ "cmd": "vault-fixture", "root": r }));
        gh.cmd(json!({ "cmd": "vault-clone", "dir": r.join("ts"), "user": "bertil" }));
        Folder { gh, _root: root, root: r }
    }
    fn dir(&self) -> PathBuf {
        self.root.join("ts")
    }
    /// v2 opens the folder, as after the update.
    fn v2(&self) -> Vault {
        Vault::open(&self.dir(), opts(&self.gh, &self.root)).expect("v2 opens 1.x's folder")
    }
    /// A 1.x Vault method on the folder; a thrown VaultError as `{error: key}`.
    fn x1(&mut self, method: &str, args: Value) -> Value {
        let dir = self.dir();
        let r = self.gh.cmd(json!({ "cmd": "vault-call", "dir": dir, "user": "bertil", "method": method, "args": args }));
        match r.get("error") {
            Some(e) => json!({ "error": e }),
            None => r["value"].clone(),
        }
    }
    /// Both versions see the folder the same way: files, check-outs, changes, what waits.
    fn same(&mut self, what: &str) -> Value {
        let rs = serde_json::to_value(self.v2().status(true, true).unwrap()).unwrap();
        let dir = self.dir();
        let ts = self.gh.cmd(json!({ "cmd": "vault-status", "dir": dir, "user": "bertil" }))["status"].clone();
        assert_eq!(rs["files"], ts["files"], "{what}: file list");
        for k in ["ahead", "behind", "pending", "interrupted"] {
            assert_eq!(rs[k], ts[k], "{what}: {k}");
        }
        rs
    }
}

fn file<'a>(s: &'a Value, p: &str) -> &'a Value {
    s["files"].as_array().unwrap().iter().find(|f| f["path"] == p).unwrap_or_else(|| panic!("{p} not in the list"))
}

fn write(dir: &Path, p: &str, text: &str) {
    let f = dir.join(p);
    if let Ok(m) = std::fs::metadata(&f) {
        let mut perm = m.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perm.set_readonly(false);
        std::fs::set_permissions(&f, perm).unwrap();
    }
    std::fs::write(f, text).unwrap();
}

fn strs(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| s.to_string()).collect()
}

#[test]
fn work_left_by_1x_is_seen_and_finished_by_v2_and_the_other_way_round() {
    let mut f = Folder::new();
    let dir = f.dir();

    // 1.x: a part checked out and changed, and a new file not checked in yet. Then the update.
    assert_eq!(f.x1("checkout", json!([[PART], {}]))["locked"], json!([PART]));
    write(&dir, PART, "changed in 1.x");
    std::fs::write(dir.join(NEW), "new").unwrap();
    let s = f.same("1.x's work in progress");
    assert_eq!(file(&s, PART)["lockState"], "locked-by-me");

    // v2 checks both in.
    let r = f.v2().checkin(&strs(&[PART, NEW]), "Finished in v2").unwrap().to_json();
    assert_eq!(r, json!({ "status": "done" }));
    let s = f.same("after v2 checked in 1.x's work");
    assert_eq!(file(&s, PART)["lockState"], "available");

    // 1.x's check-in stops halfway (the upload fails); v2 finishes it after the update.
    assert_eq!(f.x1("checkout", json!([[DRAWING], {}]))["locked"], json!([DRAWING]));
    write(&dir, DRAWING, "drawing from 1.x");
    f.gh.cmd(json!({ "cmd": "lfs-fail", "uploads": true }));
    assert_eq!(f.x1("checkin", json!([[DRAWING], "Upload fails"]))["status"], "pending");
    let s = f.same("1.x's check-in waiting for its upload");
    assert_eq!(s["pending"]["unlock"], json!([DRAWING]));
    f.gh.cmd(json!({ "cmd": "lfs-fail" }));
    assert_eq!(f.v2().resume_pending().unwrap().to_json(), json!({ "status": "done" }));
    let s = f.same("v2 finished 1.x's check-in");
    assert_eq!((s["pending"].clone(), s["ahead"].clone()), (json!(null), json!(0)));

    // The way back: v2 checks a file out and changes it, 1.x undoes it.
    f.v2().checkout(&strs(&[PART]), &[]).unwrap();
    write(&dir, PART, "changed in v2, then undone");
    f.same("v2's check-out");
    assert!(f.x1("undoCheckout", json!([[PART], { "discardChanges": true }])).get("error").is_none());
    let s = f.same("1.x undid v2's check-out");
    assert_eq!(std::fs::read_to_string(dir.join(PART)).unwrap(), "changed in 1.x");
    assert_eq!(file(&s, PART)["lockState"], "available");

    // Someone else checks in; whichever version gets it, the other agrees.
    f.gh.cmd(json!({ "cmd": "vault-edit", "file": NOTES, "size": 80, "seed": 3 }));
    assert_eq!(f.same("anna's check-in on the server")["behind"], 1);
    assert_eq!(f.v2().get_latest(&[]).unwrap().to_json()["ok"], true);
    assert_eq!(f.same("v2 got it")["behind"], 0);
    f.gh.cmd(json!({ "cmd": "vault-edit", "file": NOTES, "size": 90, "seed": 4 }));
    assert_eq!(f.x1("getLatest", json!([{}]))["ok"], true);
    assert_eq!(f.same("1.x got the next one")["behind"], 0);
}
