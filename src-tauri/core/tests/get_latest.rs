//! Get latest, updating single files and Repair must do what 1.x does. Every step is done in a
//! copy driven by 1.x (ts-bertil, through test/serve-fakes.ts) and in one driven by v2
//! (rs-bertil); results and the file list afterwards must be the same.
mod support;

use minivault_core::git::{git, GitIdentity, RunOptions};
use minivault_core::vault::{Vault, VaultOptions};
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
    /// anna's vault (as in vault.rs), and bertil's two copies.
    fn new() -> Pair {
        let mut gh = FakeGitHub::start();
        let root = TempDir::new("mv2-latest");
        let r = root.path().to_path_buf();
        let fx = gh.cmd(json!({ "cmd": "vault-fixture", "root": r }));
        let rs = Vault::clone_vault(fx["bare"].as_str().unwrap(), &r.join("rs"), opts(&gh, &r, "bertil"), None, false).unwrap();
        gh.cmd(json!({ "cmd": "vault-clone", "dir": r.join("ts"), "user": "bertil" }));
        Pair { gh, _root: root, root: r, rs }
    }

    fn ts(&mut self, method: &str, args: Value) -> Value {
        let dir = self.root.join("ts");
        let r = self.gh.cmd(json!({ "cmd": "vault-call", "dir": dir, "user": "bertil", "method": method, "args": args }));
        match r.get("error") {
            Some(e) => json!({ "error": e }),
            None => r["value"].clone(),
        }
    }

    fn anna_edits(&mut self, file: &str, size: u32, seed: u32) {
        self.gh.cmd(json!({ "cmd": "vault-edit", "file": file, "size": size, "seed": seed }));
    }

    /// The same change in both copies.
    fn both(&self, f: impl Fn(&Path)) {
        f(&self.root.join("rs"));
        f(&self.root.join("ts"));
    }

    fn same_status(&mut self, what: &str) {
        let rs = serde_json::to_value(self.rs.status(true, true).unwrap()).unwrap();
        let dir = self.root.join("ts");
        let ts = self.gh.cmd(json!({ "cmd": "vault-status", "dir": dir, "user": "bertil" }))["status"].clone();
        assert_eq!(rs["files"], ts["files"], "{what}: file list");
        for k in ["ahead", "behind", "pending", "folders", "viewOnly", "interrupted"] {
            assert_eq!(rs[k], ts[k], "{what}: {k}");
        }
    }
}

/// A result without the backup folder's name (it holds the time), but with whether there is one.
fn shape(v: Value) -> Value {
    let mut v = v;
    if let Some(d) = v.get("backupDir").and_then(Value::as_str).map(str::to_string) {
        assert!(Path::new(&d).exists(), "backup folder {d}");
        v["backupDir"] = json!("<backup>");
    }
    v
}

fn write(dir: &Path, p: &str, text: &str) {
    let f = dir.join(p);
    let mut perm = std::fs::metadata(&f).map(|m| m.permissions()).ok();
    if let Some(perm) = perm.as_mut() {
        perm.set_readonly(false);
        std::fs::set_permissions(&f, perm.clone()).unwrap();
    }
    std::fs::write(f, text).unwrap();
}

fn g(dir: &Path, args: &[&str]) {
    let ctx = minivault_core::git::GitContext {
        identity: Some(GitIdentity { name: "bertil".into(), email: "bertil@example.com".into() }),
        global_config_path: Some(dir.parent().unwrap().join("bertil.gitconfig")),
        ..Default::default()
    };
    git(args, dir, &ctx, &RunOptions { allow_fail: true, ..Default::default() }).unwrap();
}

#[test]
fn get_latest_never_overwrites_local_changes_without_permission_and_keeps_a_backup() {
    let mut p = Pair::new();
    assert_eq!(shape(p.rs.get_latest(&[]).unwrap().to_json()), shape(p.ts("getLatest", json!([{}]))), "nothing new");

    p.anna_edits(DRAWING, 1700, 4);
    p.anna_edits(NOTES, 150, 6);
    // bertil changed the drawing here too (without checking it out), and a file anna did not touch.
    p.both(|d| write(d, DRAWING, "bertil's own drawing"));
    p.both(|d| write(d, "Parts/shaft.SLDPRT", "bertil's own shaft"));
    p.same_status("before");

    let rs = p.rs.get_latest(&[]).unwrap().to_json();
    assert_eq!(rs, json!({ "ok": false, "reason": "local-changes", "conflicts": [DRAWING] }));
    assert_eq!(rs, p.ts("getLatest", json!([{}])));
    p.same_status("stopped");

    let rs = shape(p.rs.get_latest(&[DRAWING.to_string()]).unwrap().to_json());
    let ts = shape(p.ts("getLatest", json!([{ "overwrite": [DRAWING] }])));
    assert_eq!(rs, ts);
    assert_eq!(rs["backupDir"], "<backup>");
    let mut updated: Vec<String> = serde_json::from_value(rs["updated"].clone()).unwrap();
    updated.sort();
    let mut want = vec![NOTES.to_string(), DRAWING.to_string()];
    want.sort();
    assert_eq!(updated, want);
    p.same_status("after");
    // The other local change is kept; the overwritten one is in the backup.
    assert_eq!(std::fs::read_to_string(p.root.join("rs").join(SHAFT)).unwrap(), "bertil's own shaft");
    assert!(std::fs::metadata(p.root.join("rs").join(DRAWING)).unwrap().permissions().readonly());
}

#[test]
fn before_opening_only_the_file_and_its_references_are_brought_up_to_date() {
    let mut p = Pair::new();
    p.anna_edits(PART, 3200, 8);
    p.anna_edits(DRAWING, 1800, 2);
    let ask = json!([PART, SHAFT, "Parts/none.sldprt", PART]);
    let paths: Vec<String> = serde_json::from_value(ask.clone()).unwrap();
    let rs = json!(p.rs.newer_of(&paths).unwrap());
    assert_eq!(rs, json!([PART]));
    assert_eq!(rs, p.ts("newerOf", json!([ask])));

    let rs = p.rs.update_files(&[PART.to_string()]).unwrap().to_json();
    assert_eq!(rs, json!({ "ok": true, "updated": [PART] }));
    assert_eq!(rs, p.ts("updateFiles", json!([[PART]])));
    p.same_status("one file updated");
    assert_eq!(std::fs::read(p.root.join("rs").join(PART)).unwrap(), std::fs::read(p.root.join("ts").join(PART)).unwrap());

    // A changed file is not replaced.
    p.both(|d| write(d, DRAWING, "mine"));
    let rs = p.rs.update_files(&[DRAWING.to_string()]).unwrap().to_json();
    assert_eq!(rs, json!({ "ok": false, "reason": "local-changes", "conflicts": [DRAWING] }));
    assert_eq!(rs, p.ts("updateFiles", json!([[DRAWING]])));

    // Then get latest brings the rest, and the file updated on its own is no change.
    p.both(|d| g(d, &["checkout", "--", DRAWING]));
    assert_eq!(shape(p.rs.get_latest(&[]).unwrap().to_json()), shape(p.ts("getLatest", json!([{}]))));
    p.same_status("after get latest");
}

#[test]
fn own_check_ins_are_replayed_and_a_conflict_is_reported_and_undone() {
    let mut p = Pair::new();
    // bertil's own check-in that is not uploaded yet (made with Git directly: check-in is ported next).
    p.both(|d| {
        write(d, "Docs/bertil.txt", "bertil's file");
        g(d, &["add", "Docs/bertil.txt"]);
        g(d, &["commit", "-q", "-m", "bertil's file"]);
    });
    p.anna_edits(PART, 3300, 1);
    let rs = shape(p.rs.get_latest(&[]).unwrap().to_json());
    assert_eq!(rs, shape(p.ts("getLatest", json!([{}]))));
    assert_eq!(rs["ok"], true);
    p.same_status("replayed");

    // Both change the same text file: the replay cannot combine them and is undone.
    p.both(|d| {
        write(d, NOTES, "bertil's notes");
        g(d, &["commit", "-q", "-am", "bertil's notes"]);
    });
    p.anna_edits(NOTES, 200, 9);
    let rs = p.rs.get_latest(&[]).err().unwrap().info();
    assert_eq!(rs["key"], "err.cannotCombine");
    assert_eq!(p.ts("getLatest", json!([{}])), json!({ "error": "err.cannotCombine" }));
    p.same_status("conflict undone");
}

#[test]
fn an_interrupted_combination_is_repaired_without_losing_check_ins_or_changes() {
    let mut p = Pair::new();
    p.both(|d| {
        write(d, NOTES, "bertil's notes");
        g(d, &["commit", "-q", "-am", "bertil's notes"]);
    });
    p.anna_edits(NOTES, 210, 3);
    // A rebase that stopped half-way (as when the app was closed during get latest), with a
    // change set aside by rebase.autoStash.
    p.both(|d| {
        write(d, "Docs/loose.txt", "x");
        write(d, SHAFT, "set aside");
        g(d, &["fetch", "-q", "origin"]);
        g(d, &["rebase", "origin/main"]);
    });
    assert!(p.root.join("rs/.git/rebase-merge").exists() || p.root.join("rs/.git/rebase-apply").exists());
    p.same_status("interrupted");

    let rs = shape(p.rs.repair().unwrap().to_json());
    assert_eq!(rs, shape(p.ts("repair", json!([]))));
    assert_eq!(rs["repaired"], true);
    p.same_status("repaired");
    assert_eq!(std::fs::read_to_string(p.root.join("rs/Docs/loose.txt")).unwrap(), "x");
    // A second repair has nothing to do.
    assert_eq!(p.rs.repair().unwrap().to_json(), json!({ "repaired": false }));
}
