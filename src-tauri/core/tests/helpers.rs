//! The activity list, storage use, cleaning local copies, intermediate versions and the
//! view-only switch must answer as 1.x does. 1.x works in ts-bertil (test/serve-fakes.ts),
//! v2 in rs-bertil.
mod support;

use minivault_core::git::GitIdentity;
use minivault_core::vault::{iso_ms, Vault, VaultOptions};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use support::{FakeGitHub, TempDir};

const DRAWING: &str = "Drawings/rear bracket ÅÄÖ.slddrw";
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
}

impl Pair {
    fn new() -> Pair {
        let mut gh = FakeGitHub::start();
        let root = TempDir::new("mv2-helpers");
        let r = root.path().to_path_buf();
        let fx = gh.cmd(json!({ "cmd": "vault-fixture", "root": r }));
        let rs = Vault::clone_vault(fx["bare"].as_str().unwrap(), &r.join("rs"), opts(&gh, &r, "bertil"), None, false).unwrap();
        gh.cmd(json!({ "cmd": "vault-clone", "dir": r.join("ts"), "user": "bertil" }));
        Pair { gh, _root: root, root: r, rs }
    }

    fn call(&mut self, folder: &str, method: &str, args: Value) -> Value {
        let dir = self.root.join(folder);
        let r = self.gh.cmd(json!({ "cmd": "vault-call", "dir": dir, "user": "bertil", "method": method, "args": args }));
        match r.get("error") {
            Some(e) => json!({ "error": e }),
            None => r["value"].clone(),
        }
    }

    fn ts(&mut self, method: &str, args: Value) -> Value {
        self.call("ts", method, args)
    }

    fn rs_dir(&self) -> PathBuf {
        self.root.join("rs")
    }

    fn same_status(&mut self, what: &str) {
        let rs = serde_json::to_value(self.rs.status(true, true).unwrap()).unwrap();
        let dir = self.root.join("ts");
        let ts = self.gh.cmd(json!({ "cmd": "vault-status", "dir": dir, "user": "bertil" }))["status"].clone();
        for k in ["files", "folders", "viewOnly"] {
            assert_eq!(rs[k], ts[k], "{what}: {k}");
        }
    }
}

fn key<T>(r: Result<T, minivault_core::error::Error>) -> Value {
    match r {
        Ok(_) => json!("ok"),
        Err(e) => json!({ "error": e.info()["key"] }),
    }
}

#[test]
fn the_activity_list_and_storage_use_are_the_same_as_in_1x() {
    let mut p = Pair::new();
    // A move (its carried-over revision is not a new release), a delete and a new release.
    let anna = |p: &mut Pair, m: &str, a: Value| {
        let dir = p.root.join("anna");
        p.gh.cmd(json!({ "cmd": "vault-call", "dir": dir, "user": "anna", "method": m, "args": a }))
    };
    assert_eq!(anna(&mut p, "checkout", json!([[DRAWING], {}]))["value"]["locked"], json!([DRAWING]));
    assert_eq!(anna(&mut p, "moveFiles", json!([[DRAWING], "Old"]))["value"]["status"], "done");
    assert_eq!(anna(&mut p, "deleteFiles", json!([[NOTES], "Not needed"]))["value"]["status"], "done");
    assert_eq!(anna(&mut p, "release", json!([[PART], "B out"]))["value"][0]["revision"], "B");
    p.rs.get_latest(&[]).unwrap();
    p.ts("getLatest", json!([{}]));

    let rs = json!(p.rs.activity(60).unwrap());
    assert_eq!(rs, p.ts("activity", json!([])));
    let kinds: Vec<(String, String)> = rs.as_array().unwrap().iter().map(|e| (e["kind"].as_str().unwrap().into(), e["files"][0]["change"].as_str().unwrap().into())).collect();
    assert!(kinds.contains(&("commit".into(), "moved".into())) && kinds.contains(&("commit".into(), "deleted".into())), "{kinds:?}");
    assert_eq!(rs.as_array().unwrap().iter().filter(|e| e["kind"] == "release").count(), 3, "A, A and B; the moved copy is left out");
    assert_eq!(json!(p.rs.activity(2).unwrap()), p.ts("activity", json!([2])));

    let rs = p.rs.storage().unwrap();
    let ts = p.ts("storage", json!([]));
    for k in ["lfsBytes", "versions", "files", "snapshotBytes"] {
        assert_eq!(rs[k], ts[k], "storage {k}");
    }
    assert!(rs["localBytes"].as_u64().unwrap() > 0);
    assert_eq!(p.rs.storage().unwrap(), rs, "cached");
}

#[test]
fn cleaning_local_copies_keeps_what_is_not_on_the_server() {
    let mut p = Pair::new();
    p.gh.cmd(json!({ "cmd": "vault-edit", "file": PART, "size": 3500, "seed": 2 }));
    p.rs.get_latest(&[]).unwrap();
    p.ts("getLatest", json!([{}]));
    let freed = p.rs.clean_local().unwrap();
    assert_eq!(json!(freed), p.ts("cleanLocal", json!([])), "the same old versions are removed");
    assert!(p.rs_dir().join(PART).exists());
    // A check-in waiting for upload: its version is kept, as in 1.x.
    p.rs.checkout(&[PART.to_string()], &[]).unwrap();
    p.ts("checkout", json!([[PART], {}]));
    for d in ["rs", "ts"] {
        std::fs::write(p.root.join(d).join(PART), "waiting").unwrap();
    }
    p.gh.cmd(json!({ "cmd": "lfs-fail", "uploads": true }));
    p.rs.checkin(&[PART.to_string()], "Try").unwrap();
    p.ts("checkin", json!([[PART], "Try"]));
    let rs = match p.rs.clean_local() {
        Ok(n) => json!(n),
        Err(e) => json!({ "error": e.info()["key"] }),
    };
    assert_eq!(rs, p.ts("cleanLocal", json!([])));
    p.gh.cmd(json!({ "cmd": "lfs-fail" }));
    assert_eq!(p.rs.resume_pending().unwrap().to_json(), json!({ "status": "done" }), "the waiting version was not removed");
}

#[test]
fn intermediate_versions_are_kept_in_1x_format() {
    let mut p = Pair::new();
    assert_eq!(key(p.rs.save_snapshot(&["Docs/none.txt".into()], "x")), p.ts("saveSnapshot", json!([["Docs/none.txt"], "x"])));
    let snap = p.rs.save_snapshot(&[PART.into(), NOTES.into(), "Docs/none.txt".into()], "  before the change ").unwrap();
    assert_eq!(snap["note"], "before the change");
    assert_eq!(snap["files"], json!([{ "path": PART, "size": 3100 }, { "path": NOTES, "size": 100 }]));
    // 1.x reads v2's intermediate versions.
    assert_eq!(p.call("rs", "snapshots", json!([])), json!([snap.clone()]));
    let id = snap["id"].as_str().unwrap().to_string();
    assert_eq!(key(p.rs.restore_snapshot(&id, PART)), json!({ "error": "err.notCheckedOutByYou" }));
    assert_eq!(key(p.rs.restore_snapshot("../../x", PART)), json!({ "error": "err.snapshotMissing" }));
    p.rs.checkout(&[PART.to_string()], &[]).unwrap();
    std::fs::write(p.rs_dir().join(PART), "changed").unwrap();
    p.rs.restore_snapshot(&id, PART).unwrap();
    assert_eq!(std::fs::read(p.rs_dir().join(PART)).unwrap().len(), 3100);
    assert!(p.rs.storage().unwrap()["snapshotBytes"].as_u64().unwrap() >= 3200);
    p.rs.delete_snapshots(Some(&["../../..".to_string()]));
    assert!(p.rs_dir().exists(), "an id never reaches outside the snapshot folder");
    p.rs.delete_snapshots(None);
    assert_eq!(p.rs.snapshots(), Vec::<Value>::new());
}

#[test]
fn the_view_only_switch_works_as_in_1x() {
    let mut p = Pair::new();
    for d in ["rs", "ts"] {
        std::fs::write(p.root.join(d).join(NOTES), "mine").unwrap();
    }
    assert_eq!(key(p.rs.set_view_only(true)), p.ts("setViewOnly", json!([true])), "local changes");
    for d in ["rs", "ts"] {
        std::fs::write(p.root.join(d).join(NOTES), std::fs::read(p.root.join("anna").join(NOTES)).unwrap()).unwrap();
    }
    p.rs.set_view_only(true).unwrap();
    p.ts("setViewOnly", json!([true]));
    p.same_status("view only");
    assert!(!p.rs_dir().join(PART).exists());
    assert_eq!(key(p.rs.checkout(&[PART.to_string()], &[])), json!({ "error": "err.viewOnly" }));
    p.rs.set_view_only(false).unwrap();
    p.ts("setViewOnly", json!([false]));
    p.same_status("everything again");
    assert!(std::fs::metadata(p.rs_dir().join(PART)).unwrap().permissions().readonly());
}

#[test]
fn times_are_read_as_date_parse_does() {
    assert_eq!(iso_ms("1970-01-01T00:00:00Z"), 0);
    assert_eq!(iso_ms("2026-12-10T20:01:02+01:00"), iso_ms("2026-12-10T19:01:02Z"));
    assert_eq!(iso_ms("2026-12-10T19:01:02.5Z") - iso_ms("2026-12-10T19:01:02Z"), 500);
    assert_eq!(iso_ms("2000-03-01T00:00:00-05:30"), 951_888_600_000);
}
