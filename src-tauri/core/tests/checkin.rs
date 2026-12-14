//! Check-out, check-in, undo and adding files must answer as 1.x does, and v2 and 1.x must be
//! able to work in the same vault: what one checks in, the other gets with the same file list.
//! 1.x works in ts-bertil (test/serve-fakes.ts), v2 in rs-bertil, both as bertil.
mod support;

use minivault_core::git::GitIdentity;
use minivault_core::vault::{format_bytes, Vault, VaultOptions};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use support::{FakeGitHub, TempDir};

const DRAWING: &str = "Drawings/rear bracket ÅÄÖ.slddrw";
const PART: &str = "Parts/rear bracket ÅÄÖ.sldprt";
const SHAFT: &str = "Parts/shaft.SLDPRT";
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
}

impl Pair {
    fn new() -> Pair {
        let mut gh = FakeGitHub::start();
        let root = TempDir::new("mv2-checkin");
        let r = root.path().to_path_buf();
        let fx = gh.cmd(json!({ "cmd": "vault-fixture", "root": r }));
        let rs = Vault::clone_vault(fx["bare"].as_str().unwrap(), &r.join("rs"), opts(&gh, &r, "bertil"), None, false).unwrap();
        gh.cmd(json!({ "cmd": "vault-clone", "dir": r.join("ts"), "user": "bertil" }));
        Pair { gh, _root: root, root: r, rs }
    }

    /// A 1.x Vault method in ts-bertil, with errors (thrown or in a result) as their message key only.
    fn ts(&mut self, method: &str, args: Value) -> Value {
        let dir = self.root.join("ts");
        let r = self.gh.cmd(json!({ "cmd": "vault-call", "dir": dir, "user": "bertil", "method": method, "args": args }));
        match r.get("error") {
            Some(e) => json!({ "error": e }),
            None => keys_only(r["value"].clone()),
        }
    }

    fn rs_dir(&self) -> PathBuf {
        self.root.join("rs")
    }

    fn status(&mut self, which: &str) -> Value {
        if which == "rs" {
            return serde_json::to_value(self.rs.status(true, true).unwrap()).unwrap();
        }
        let dir = self.root.join(which);
        self.gh.cmd(json!({ "cmd": "vault-status", "dir": dir, "user": "bertil" }))["status"].clone()
    }

    fn same_status(&mut self, what: &str) {
        let (rs, ts) = (self.status("rs"), self.status("ts"));
        assert_eq!(rs["files"], ts["files"], "{what}: file list");
        for k in ["ahead", "behind", "pending", "interrupted"] {
            assert_eq!(rs[k], ts[k], "{what}: {k}");
        }
    }
}

/// Error objects (`{key, params}` from v2, a VaultError from 1.x) as `{error: key}`; backup folders as a mark.
fn keys_only(v: Value) -> Value {
    match v {
        Value::Object(m) if m.contains_key("key") && m.contains_key("params") => json!({ "error": m["key"] }),
        Value::Object(m) => Value::Object(
            m.into_iter()
                .filter(|(k, _)| k != "commit")
                .map(|(k, v)| if k == "backupDir" { (k, json!("<backup>")) } else { (k, keys_only(v)) })
                .collect(),
        ),
        Value::Array(a) => Value::Array(a.into_iter().map(keys_only).collect()),
        x => x,
    }
}

fn rs<T>(r: Result<T, minivault_core::error::Error>, view: impl Fn(T) -> Value) -> Value {
    match r {
        Ok(x) => keys_only(view(x)),
        Err(e) => json!({ "error": e.info()["key"] }),
    }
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
fn check_out_and_the_refusals_answer_as_in_1x() {
    let mut p = Pair::new();
    let co = |p: &Pair, files: &[&str]| rs(p.rs.checkout(&strs(files), &[]), |r| r.to_json());

    // Not lockable, someone else's, not on the server, and a free one.
    let mine = co(&p, &[NOTES, SHAFT, "Parts/none.sldprt", PART]);
    assert_eq!(mine["locked"], json!([PART]));
    assert_eq!(mine, p.ts("checkout", json!([[NOTES, SHAFT, "Parts/none.sldprt", PART], {}])));
    let failed = p.rs.checkout(&strs(&[SHAFT]), &[]).unwrap().to_json()["failed"][0].clone();
    assert_eq!((failed["owner"].clone(), failed["error"]["key"].clone(), failed["error"]["params"].clone()), (json!("anna"), json!("err.lockedBy"), json!({ "owner": "anna" })));
    assert!(!std::fs::metadata(p.rs_dir().join(PART)).unwrap().permissions().readonly(), "checked out: writable");
    p.same_status("checked out");

    // Check-in refusals.
    for (files, msg) in [(vec![PART], "  "), (vec![SHAFT], "x"), (vec![DRAWING], "x")] {
        let r = rs(p.rs.checkin(&strs(&files), msg), |r| r.to_json());
        assert_eq!(r, p.ts("checkin", json!([files, msg])), "check-in of {files:?} with {msg:?}");
    }

    // Undo: a changed file needs permission and is then kept as a backup.
    for d in ["rs", "ts"] {
        write(&p.root.join(d), PART, "changed");
    }
    let r = rs(p.rs.undo_checkout(&strs(&[PART]), false), |v| v);
    assert_eq!(r, json!({ "ok": false, "modified": [PART] }));
    assert_eq!(r, p.ts("undoCheckout", json!([[PART], {}])));
    let r = rs(p.rs.undo_checkout(&strs(&[PART]), true), |v| v);
    assert_eq!(r, json!({ "ok": true, "backupDir": "<backup>" }));
    assert_eq!(r, p.ts("undoCheckout", json!([[PART], { "discardChanges": true }])), "the second unlock finds no lock and is fine");
    assert!(std::fs::metadata(p.rs_dir().join(PART)).unwrap().permissions().readonly());
    p.same_status("undone");
}

#[test]
fn what_v2_checks_in_1x_gets_and_the_other_way_round() {
    let mut p = Pair::new();
    // v2: a changed released part and a new file.
    p.rs.checkout(&strs(&[PART]), &[]).unwrap();
    write(&p.rs_dir(), PART, "v2's version");
    std::fs::write(p.rs_dir().join("Docs/from v2.txt"), "new").unwrap();
    let r = p.rs.checkin(&strs(&[PART, "Docs/from v2.txt"]), "From v2").unwrap().to_json();
    assert_eq!(r, json!({ "status": "done" }));
    assert!(p.rs.read_journal().is_none());
    let s = p.status("rs");
    assert_eq!((s["ahead"].clone(), s["pending"].clone()), (json!(0), json!(null)));

    // 1.x gets it: same file list, no lock left, the content is v2's.
    assert_eq!(p.ts("getLatest", json!([{}]))["ok"], true);
    p.same_status("after v2's check-in");
    assert_eq!(std::fs::read_to_string(p.root.join("ts").join(PART)).unwrap(), "v2's version");

    // 1.x checks in; v2 gets it.
    assert_eq!(p.ts("checkout", json!([[DRAWING], {}]))["locked"], json!([DRAWING]));
    write(&p.root.join("ts"), DRAWING, "1.x's drawing");
    assert_eq!(p.ts("checkin", json!([[DRAWING], "From 1.x"]))["status"], "done");
    assert_eq!(p.rs.get_latest(&[]).unwrap().to_json()["ok"], true);
    p.same_status("after 1.x's check-in");
    assert_eq!(std::fs::read_to_string(p.rs_dir().join(DRAWING)).unwrap(), "1.x's drawing");
    let s = p.status("rs");
    let f = s["files"].as_array().unwrap().iter().find(|f| f["path"] == DRAWING).unwrap();
    assert_eq!((f["version"].clone(), f["changedSinceRevision"].clone(), f["lockState"].clone()), (json!(1), json!(true), json!("available")), "version 1 after revision A");

    // When the server moved on meanwhile, v2 replays its check-in on top.
    p.gh.cmd(json!({ "cmd": "vault-edit", "file": NOTES, "size": 50, "seed": 2 }));
    std::fs::write(p.rs_dir().join("Docs/second.txt"), "2").unwrap();
    assert_eq!(p.rs.checkin(&strs(&["Docs/second.txt"]), "Second").unwrap().to_json(), json!({ "status": "done" }));
    assert_eq!(p.ts("getLatest", json!([{}]))["ok"], true);
    p.same_status("after the replay");
}

#[test]
fn an_upload_or_unlock_that_fails_is_kept_and_finished_later() {
    let mut p = Pair::new();
    p.rs.checkout(&strs(&[PART]), &[]).unwrap();
    write(&p.rs_dir(), PART, "first try");

    // The upload fails: checked in here, kept in the journal, lock kept.
    p.gh.cmd(json!({ "cmd": "lfs-fail", "uploads": true }));
    let r = p.rs.checkin(&strs(&[PART]), "Try").unwrap().to_json();
    assert_eq!((r["status"].clone(), r["uploaded"].clone(), r["error"]["key"].clone()), (json!("pending"), json!(false), json!("err.uploadFailed")));
    assert_eq!(p.rs.read_journal().unwrap()["unlock"], json!([PART]));
    assert_eq!(rs(p.rs.checkin(&strs(&[PART]), "Again"), |r| r.to_json()), json!({ "error": "err.pendingUploadExists" }));
    assert_eq!(rs(p.rs.undo_checkout(&strs(&[PART]), true), |v| v), json!({ "error": "err.waitingForUpload" }));
    let s = p.status("rs");
    assert_eq!((s["ahead"].clone(), s["pending"]["unlock"].clone()), (json!(1), json!([PART])));
    // 1.x reads v2's journal the same way (a folder may be opened by either after an upgrade).
    let rs_dir = p.rs_dir();
    let by_1x = p.gh.cmd(json!({ "cmd": "vault-status", "dir": rs_dir, "user": "bertil" }))["status"].clone();
    assert_eq!(by_1x["pending"], s["pending"]);

    // Uploaded, but the unlock fails.
    p.gh.cmd(json!({ "cmd": "lfs-fail", "unlock": true }));
    let r = p.rs.resume_pending().unwrap().to_json();
    assert_eq!((r["status"].clone(), r["uploaded"].clone(), r["error"]["key"].clone()), (json!("pending"), json!(true), json!("err.uploadedButUnlockFailed")));
    assert_eq!(p.status("rs")["ahead"], 0);

    // Then it works.
    p.gh.cmd(json!({ "cmd": "lfs-fail" }));
    assert_eq!(p.rs.resume_pending().unwrap().to_json(), json!({ "status": "done" }));
    assert!(p.rs.read_journal().is_none());
    assert_eq!(p.ts("getLatest", json!([{}]))["ok"], true);
    p.same_status("finished");
}

#[test]
fn adding_files_never_overwrites_and_a_lock_can_be_forced() {
    let mut p = Pair::new();
    let src = p.root.join("new src");
    std::fs::create_dir_all(&src).unwrap();
    for n in ["cover.STEP", "~$cover.sldprt", "list.txt"] {
        std::fs::write(src.join(n), n).unwrap();
    }
    let files: Vec<String> = ["cover.STEP", "~$cover.sldprt", "list.txt"].iter().map(|n| src.join(n).to_string_lossy().into_owned()).collect();
    let as_paths: Vec<PathBuf> = files.iter().map(PathBuf::from).collect();
    let r = rs(p.rs.add_files(&as_paths, "Parts/New ÅÄÖ"), |v| json!(v));
    assert_eq!(r, json!(["Parts/New ÅÄÖ/cover.STEP", "Parts/New ÅÄÖ/list.txt"]));
    assert_eq!(r, p.ts("addFiles", json!([files, "Parts/New ÅÄÖ"])));
    assert!(!std::fs::metadata(p.rs_dir().join("Parts/New ÅÄÖ/cover.STEP")).unwrap().permissions().readonly());
    // Again: the file is there already. Outside the vault: refused.
    for dest in ["Parts/New ÅÄÖ", "../outside"] {
        let r = rs(p.rs.add_files(&as_paths, dest), |v| json!(v));
        assert_eq!(r, p.ts("addFiles", json!([files, dest])), "{dest}");
    }
    p.same_status("added");

    // Too large for GitHub (a sparse file, nothing is written).
    let big = src.join("big.txt");
    std::fs::File::create(&big).unwrap().set_len(100 * 1024 * 1024 + 1).unwrap();
    let e = p.rs.add_files(&[big], "").err().unwrap().info();
    assert_eq!(e, json!({ "key": "err.fileTooLargeGit", "params": { "path": "big.txt", "size": format_bytes(100 * 1024 * 1024 + 1) } }));
    assert_eq!(format_bytes(1536), "1.50 KB", "as 1.x: two decimals below 10");
    assert_eq!(format_bytes(100 * 1024 * 1024 + 1), "100 MB");

    // anna's lock on the shaft, released by force (the fake server allows it like GitHub for admins).
    let lock = p.rs.force_unlock(SHAFT).unwrap();
    assert_eq!(lock.owner, "anna");
    assert_eq!(rs(p.rs.force_unlock(SHAFT), |l| json!(l.path)), json!({ "error": "err.notCheckedOut" }));
}

#[test]
fn a_file_changed_again_after_its_upload_stays_checked_out_instead_of_blocking_it() {
    // #11: SolidWorks saved the file once more after the check-in, before the upload finished.
    let mut p = Pair::new();
    p.rs.checkout(&strs(&[PART]), &[]).unwrap();
    write(&p.rs_dir(), PART, "checked in");
    p.gh.cmd(json!({ "cmd": "lfs-fail", "uploads": true }));
    let r = p.rs.checkin(&strs(&[PART]), "Part").unwrap().to_json();
    assert_eq!((r["status"].clone(), r["uploaded"].clone()), (json!("pending"), json!(false)));
    p.gh.cmd(json!({ "cmd": "lfs-fail" }));
    write(&p.rs_dir(), PART, "saved again");

    let r = p.rs.resume_pending().unwrap().to_json();
    assert_eq!(r, json!({ "status": "done", "changedAgain": [PART] }));
    assert!(p.rs.read_journal().is_none(), "nothing is left waiting");
    assert!(p.rs.locks().unwrap().iter().any(|l| l.path == PART && l.owner == "bertil"), "still checked out");
    assert_eq!(std::fs::read_to_string(p.rs_dir().join(PART)).unwrap(), "saved again", "the newer changes are kept");

    // The uploaded version is on the server; the newer one checks in as usual.
    assert_eq!(p.ts("getLatest", json!([{}]))["ok"], true);
    assert_eq!(std::fs::read_to_string(p.root.join("ts").join(PART)).unwrap(), "checked in");
    assert_eq!(p.rs.checkin(&strs(&[PART]), "Saved again").unwrap().to_json(), json!({ "status": "done" }));
    assert!(!p.rs.locks().unwrap().iter().any(|l| l.path == PART));
}

/// "Check in all": changed files get a new version, new files are added, and files checked out
/// but unchanged are only handed back (unlocked), with nothing new on the server for them.
#[test]
fn check_in_all_hands_back_unchanged_files() {
    let mut p = Pair::new();
    p.rs.checkout(&strs(&[PART, DRAWING]), &[]).unwrap();
    write(&p.rs_dir(), PART, "changed in v2");
    std::fs::write(p.rs_dir().join("Docs/added.txt"), "new").unwrap();
    let drawing_before = std::fs::read(p.rs_dir().join(DRAWING)).unwrap();

    let r = p.rs.checkin(&strs(&[DRAWING, PART, "Docs/added.txt"]), "Check in all").unwrap().to_json();
    assert_eq!(r, json!({ "status": "done" }));

    // The one commit holds the changed and the new file, not the unchanged one.
    let out = std::process::Command::new("git").args(["show", "--name-only", "--format=", "HEAD"]).current_dir(p.rs_dir()).output().unwrap();
    // git quotes non-ASCII names, so they are compared by folder.
    let in_commit: Vec<String> = String::from_utf8_lossy(&out.stdout).lines().map(|l| l.trim_matches('"').to_string()).filter(|l| !l.is_empty()).collect();
    assert_eq!(in_commit.len(), 2, "only the changed and the new file: {in_commit:?}");
    assert!(in_commit.iter().any(|f| f == "Docs/added.txt"));
    assert!(in_commit.iter().any(|f| f.starts_with("Parts/")), "the changed part is in the commit: {in_commit:?}");
    assert!(!in_commit.iter().any(|f| f.starts_with("Drawings/")), "the unchanged drawing is not in the commit: {in_commit:?}");

    // Both checked-out files are handed back, and the drawing is as it was.
    let st = p.status("rs");
    for f in st["files"].as_array().unwrap() {
        let path = f["path"].as_str().unwrap();
        if path == PART || path == DRAWING {
            assert_eq!(f["lockState"], json!("available"), "{path} handed back");
            assert_eq!(f["modified"], json!(false), "{path} not changed on disk any more");
        }
    }
    assert_eq!(std::fs::read(p.rs_dir().join(DRAWING)).unwrap(), drawing_before);
}
