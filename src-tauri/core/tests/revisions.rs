//! History, releasing revisions, the review requirement, exporting revisions and older versions
//! must answer as 1.x does. 1.x works in ts-bertil and anna's folder (test/serve-fakes.ts), v2 in
//! rs-bertil.
mod support;

use minivault_core::git::GitIdentity;
use minivault_core::vault::{version_label, Vault, VaultOptions};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use support::{FakeGitHub, TempDir};

const DRAWING: &str = "Drawings/rear bracket ÅÄÖ.slddrw";
const MOVED: &str = "Drawings/Old/rear bracket ÅÄÖ.slddrw";
const PART: &str = "Parts/rear bracket ÅÄÖ.sldprt";
const NOTES: &str = "Docs/notes.txt";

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

struct Pair {
    gh: FakeGitHub,
    _root: TempDir,
    root: PathBuf,
    rs: Vault,
    bare: String,
}

impl Pair {
    fn new() -> Pair {
        let mut gh = FakeGitHub::start();
        let root = TempDir::new("mv2-rev");
        let r = root.path().to_path_buf();
        let fx = gh.cmd(json!({ "cmd": "vault-fixture", "root": r }));
        let rs = Vault::clone_vault(fx["bare"].as_str().unwrap(), &r.join("rs"), opts(&gh, &r, "bertil"), None, false).unwrap();
        gh.cmd(json!({ "cmd": "vault-clone", "dir": r.join("ts"), "user": "bertil" }));
        Pair { gh, _root: root, root: r, rs, bare: fx["bare"].as_str().unwrap().to_string() }
    }

    /// A 1.x Vault method; a thrown VaultError comes back as `{error: key}`.
    fn call(&mut self, folder: &str, user: &str, method: &str, args: Value) -> Value {
        let dir = self.root.join(folder);
        let r = self.gh.cmd(json!({ "cmd": "vault-call", "dir": dir, "user": user, "method": method, "args": args }));
        match r.get("error") {
            Some(e) => json!({ "error": e }),
            None => r["value"].clone(),
        }
    }

    fn ts(&mut self, method: &str, args: Value) -> Value {
        self.call("ts", "bertil", method, args)
    }

    fn anna(&mut self, method: &str, args: Value) -> Value {
        self.call("anna", "anna", method, args)
    }

    fn same_status(&mut self, what: &str) {
        let rs = serde_json::to_value(self.rs.status(true, true).unwrap()).unwrap();
        let dir = self.root.join("ts");
        let ts = self.gh.cmd(json!({ "cmd": "vault-status", "dir": dir, "user": "bertil" }))["status"].clone();
        assert_eq!(rs["files"], ts["files"], "{what}: file list");
    }
}

fn err<T>(r: Result<T, minivault_core::error::Error>) -> Value {
    match r {
        Ok(_) => json!("ok"),
        Err(e) => json!({ "error": e.info()["key"] }),
    }
}

fn released(r: Vec<(String, String)>) -> Value {
    json!(r.into_iter().map(|(p, l)| json!({ "path": p, "revision": l })).collect::<Vec<_>>())
}

fn strs(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| s.to_string()).collect()
}

#[test]
fn history_with_labels_revisions_and_moves_is_the_same_as_in_1x() {
    let mut p = Pair::new();
    // anna moves the released drawing; v2 and 1.x get it.
    assert_eq!(p.anna("checkout", json!([[DRAWING], {}]))["locked"], json!([DRAWING]));
    assert_eq!(p.anna("moveFiles", json!([[DRAWING], "Drawings/Old"]))["status"], "done");
    p.rs.get_latest(&[]).unwrap();
    assert_eq!(p.ts("getLatest", json!([{}]))["ok"], true);

    for f in [PART, MOVED, NOTES, "Parts/none.sldprt"] {
        let rs = json!(p.rs.history(f).unwrap());
        assert_eq!(rs, p.ts("history", json!([f])), "history of {f}");
    }
    let h = p.rs.history(MOVED).unwrap();
    assert_eq!(h.iter().map(|e| (e.label.as_str(), e.moved)).collect::<Vec<_>>(), [("A", true), ("A", false)]);
    assert_eq!(h[1].path, DRAWING, "the older version is where the file was then");
    let h = p.rs.history(PART).unwrap();
    assert_eq!(h.iter().map(|e| e.label.as_str()).collect::<Vec<_>>(), ["A.1", "A"]);
    assert_eq!((version_label(None, Some(2)), version_label(Some("B"), Some(0)), version_label(None, None)), ("–.2".into(), "B".into(), "–".into()));
}

#[test]
fn releasing_refuses_as_1x_and_what_v2_releases_1x_sees() {
    let mut p = Pair::new();
    std::fs::write(p.root.join("rs/Docs/new.txt"), "n").unwrap();
    std::fs::write(p.root.join("ts/Docs/new.txt"), "n").unwrap();
    for (files, what) in [
        (vec!["Docs/new.txt"], "not checked in"),
        (vec![DRAWING], "already released"),
        (vec!["Parts/none.sldprt"], "not on the server"),
    ] {
        assert_eq!(err(p.rs.release(&strs(&files), "x")), p.ts("release", json!([files, "x"])), "{what}");
    }
    // Newer on the server, and changed here.
    p.gh.cmd(json!({ "cmd": "vault-edit", "file": NOTES, "size": 40, "seed": 1 }));
    assert_eq!(err(p.rs.release(&strs(&[NOTES]), "x")), json!({ "error": "err.newerOnServer" }));
    assert_eq!(p.ts("release", json!([[NOTES], "x"])), json!({ "error": "err.newerOnServer" }));
    p.rs.get_latest(&[]).unwrap();
    p.ts("getLatest", json!([{}]));
    for d in ["rs", "ts"] {
        std::fs::write(p.root.join(d).join(NOTES), "mine").unwrap();
    }
    assert_eq!(err(p.rs.release(&strs(&[NOTES]), "x")), p.ts("release", json!([[NOTES], "x"])));
    for d in ["rs", "ts"] {
        std::fs::write(p.root.join(d).join(NOTES), std::fs::read(p.root.join("anna").join(NOTES)).unwrap()).unwrap();
    }

    // v2 releases B of the changed part; 1.x sees the same revisions and history.
    let r = released(p.rs.release(&strs(&[PART]), "To the supplier").unwrap().0);
    assert_eq!(r, json!([{ "path": PART, "revision": "B" }]));
    assert_eq!(p.ts("release", json!([[PART], "again"])), json!({ "error": "err.alreadyReleased" }));
    p.same_status("after the release");
    assert_eq!(json!(p.rs.history(PART).unwrap()), p.ts("history", json!([PART])));
    // The tag is the one 1.x writes: annotated, with the title and the comment.
    let ex = p.ts("exportRevisions", json!([[PART], p.root.join("ts-export")]));
    assert_eq!(ex[0]["releasedBy"], "bertil");
    assert_eq!(ex[0]["comment"], "To the supplier");
}

#[test]
fn a_vault_that_requires_review_releases_only_approved_versions() {
    let mut p = Pair::new();
    p.anna("setBoardSettings", json!([{ "requireReview": true }]));
    assert_eq!(err(p.rs.release(&strs(&[NOTES]), "x")), json!({ "error": "err.notApproved" }));
    assert_eq!(p.ts("release", json!([[NOTES], "x"])), json!({ "error": "err.notApproved" }));
    let review = p.anna("requestReview", json!([NOTES, "Please check"]));
    p.ts("decideReview", json!([review["id"], false, "No"]));
    assert_eq!(err(p.rs.release(&strs(&[NOTES]), "x")), json!({ "error": "err.notApproved" }), "rejected");
    let review = p.anna("requestReview", json!([NOTES, "Fixed"]));
    p.ts("decideReview", json!([review["id"], true, "Good"]));
    assert_eq!(released(p.rs.release(&strs(&[NOTES]), "Approved").unwrap().0), json!([{ "path": NOTES, "revision": "A" }]));
    // A newer version needs a new approval.
    p.gh.cmd(json!({ "cmd": "vault-edit", "file": NOTES, "size": 60, "seed": 4 }));
    p.rs.get_latest(&[]).unwrap();
    assert_eq!(err(p.rs.release(&strs(&[NOTES]), "x")), json!({ "error": "err.notApproved" }));
}

#[test]
fn exported_revisions_and_saved_versions_are_the_same_files_as_from_1x() {
    let mut p = Pair::new();
    let (rs_dir, ts_dir) = (p.root.join("rs-export"), p.root.join("ts-export"));
    let files = [PART, DRAWING];
    let rows = json!(p.rs.export_revisions(&strs(&files), &rs_dir).unwrap());
    assert_eq!(rows, p.ts("exportRevisions", json!([files, ts_dir])));
    assert_eq!(rows[0]["revision"], "A");
    assert_eq!(rows[0]["releasedBy"], "anna");
    assert_eq!(rows[0]["comment"], "To manufacturing");
    for f in files {
        let a = std::fs::read(rs_dir.join(f)).unwrap();
        assert_eq!(a, std::fs::read(ts_dir.join(f)).unwrap(), "{f}");
        assert_eq!(a.len(), if f == DRAWING { 1500 } else { 3000 }, "real content, not the LFS pointer");
    }
    assert_eq!(err(p.rs.export_revisions(&strs(&[PART]), &rs_dir)), p.ts("exportRevisions", json!([[PART], ts_dir])), "folder not empty");
    let empty = p.root.join("e1");
    assert_eq!(err(p.rs.export_revisions(&strs(&[NOTES]), &empty)), json!({ "error": "err.notReleased" }));

    // The first version of the part, saved as a copy, then refused over an existing file.
    let first = p.rs.history(PART).unwrap().last().unwrap().commit.clone();
    let (a, b) = (p.root.join("copies/a.sldprt"), p.root.join("copies/b.sldprt"));
    p.rs.save_version(PART, &first, &a).unwrap();
    assert_eq!(p.ts("saveVersion", json!([PART, first, b])), json!(b));
    assert_eq!(std::fs::read(&a).unwrap(), std::fs::read(&b).unwrap());
    assert!(!std::fs::metadata(&a).unwrap().permissions().readonly());
    assert_eq!(err(p.rs.save_version(PART, &first, &a)), json!({ "error": "err.fileExists" }));

    // Restoring needs my check-out, and keeps a backup.
    assert_eq!(err(p.rs.restore_version(PART, &first)), json!({ "error": "err.checkOutFirst" }));
    p.rs.checkout(&strs(&[PART]), &[]).unwrap();
    let backup = p.rs.restore_version(PART, &first).unwrap();
    assert_eq!(std::fs::read(p.root.join("rs").join(PART)).unwrap(), std::fs::read(&a).unwrap());
    assert!(Path::new(&backup).join(PART).exists());
}

fn revision_of(v: &Vault, p: &str) -> Value {
    let st = serde_json::to_value(v.status(true, true).unwrap()).unwrap();
    st["files"].as_array().unwrap().iter().find(|f| f["path"] == p).map(|f| f["revision"].clone()).unwrap_or(Value::Null)
}

/// v2 only: the person who released a revision can take it back; other computers drop it at
/// their next Get latest, and the next release gets the same letter again.
#[test]
fn a_release_can_be_taken_back_by_whoever_released_it() {
    let p = Pair::new();
    let anna = Vault::clone_vault(&p.bare, &p.root.join("rs-anna"), opts(&p.gh, &p.root, "anna"), None, false).unwrap();
    // Nothing to take back from a file that was never released.
    assert_eq!(err(p.rs.undo_release(NOTES)), json!({ "error": "err.notReleased" }));

    let r = released(p.rs.release(&strs(&[PART]), "To the supplier").unwrap().0);
    assert_eq!(r, json!([{ "path": PART, "revision": "B" }]));
    anna.get_latest(&[]).unwrap();
    assert_eq!(revision_of(&anna, PART), "B");

    // Only bertil released it, so anna cannot take it back.
    assert_eq!(err(anna.undo_release(PART)), json!({ "error": "err.notYourRelease" }));

    assert_eq!(p.rs.undo_release(PART).unwrap(), "B");
    assert_eq!(revision_of(&p.rs, PART), "A");
    let on_server = std::process::Command::new("git").args(["ls-remote", "--tags", &p.bare]).output().unwrap();
    assert!(!String::from_utf8_lossy(&on_server.stdout).contains("/B"), "the tag is gone from the server");

    // anna still shows B until her next Get latest.
    assert_eq!(revision_of(&anna, PART), "B");
    anna.get_latest(&[]).unwrap();
    assert_eq!(revision_of(&anna, PART), "A");

    // Releasing again gives B again.
    let r = released(p.rs.release(&strs(&[PART]), "Again").unwrap().0);
    assert_eq!(r, json!([{ "path": PART, "revision": "B" }]));
}
