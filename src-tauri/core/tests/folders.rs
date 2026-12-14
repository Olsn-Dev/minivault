//! Creating folders, moving and deleting files, and choosing folders to download must answer as
//! 1.x does, and what v2 does must look the same to 1.x. 1.x works in ts-bertil (and anna's
//! folder) through test/serve-fakes.ts, v2 in rs-bertil.
mod support;

use minivault_core::git::GitIdentity;
use minivault_core::vault::{CheckinResult, Vault, VaultOptions};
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
    bare: String,
}

impl Pair {
    fn new() -> Pair {
        let mut gh = FakeGitHub::start();
        let root = TempDir::new("mv2-folders");
        let r = root.path().to_path_buf();
        let fx = gh.cmd(json!({ "cmd": "vault-fixture", "root": r }));
        let rs = Vault::clone_vault(fx["bare"].as_str().unwrap(), &r.join("rs"), opts(&gh, &r, "bertil"), None, false).unwrap();
        gh.cmd(json!({ "cmd": "vault-clone", "dir": r.join("ts"), "user": "bertil" }));
        let bare = fx["bare"].as_str().unwrap().to_string();
        Pair { gh, _root: root, root: r, rs, bare }
    }

    /// A 1.x Vault method in ts-bertil; errors (thrown or in a result) as their key only.
    fn ts(&mut self, method: &str, args: Value) -> Value {
        let dir = self.root.join("ts");
        let r = self.gh.cmd(json!({ "cmd": "vault-call", "dir": dir, "user": "bertil", "method": method, "args": args }));
        match r.get("error") {
            Some(e) => json!({ "error": e }),
            None => norm(r["value"].clone()),
        }
    }

    fn rs_dir(&self) -> PathBuf {
        self.root.join("rs")
    }

    fn both(&self, f: impl Fn(&Path)) {
        f(&self.root.join("rs"));
        f(&self.root.join("ts"));
    }

    fn same_status(&mut self, what: &str) {
        let rs = serde_json::to_value(self.rs.status(true, true).unwrap()).unwrap();
        let dir = self.root.join("ts");
        let ts = self.gh.cmd(json!({ "cmd": "vault-status", "dir": dir, "user": "bertil" }))["status"].clone();
        for k in ["files", "ahead", "behind", "pending", "folders"] {
            assert_eq!(rs[k], ts[k], "{what}: {k}");
        }
    }
}

/// Errors as `{error: key}`; commit ids and backup folder names left out.
fn norm(v: Value) -> Value {
    match v {
        Value::Object(m) if m.contains_key("key") && m.contains_key("params") => json!({ "error": m["key"] }),
        Value::Object(m) => Value::Object(
            m.into_iter()
                .filter(|(k, v)| k != "commit" && !v.is_null())
                .map(|(k, v)| if k == "backupDir" { (k, json!("<backup>")) } else { (k, norm(v)) })
                .collect(),
        ),
        x => x,
    }
}

fn rs(r: Result<CheckinResult, minivault_core::error::Error>) -> Value {
    match r {
        Ok(x) => norm(x.to_json()),
        Err(e) => json!({ "error": e.info()["key"] }),
    }
}

fn strs(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| s.to_string()).collect()
}

#[test]
fn folders_are_created_as_in_1x() {
    let mut p = Pair::new();
    for bad in ["", "..", "Parts", "a/./b"] {
        assert_eq!(rs(p.rs.create_folder(bad)), p.ts("createFolder", json!([bad])), "{bad:?}");
    }
    assert_eq!(rs(p.rs.create_folder(" Parts\\Sub ÅÄÖ ")), json!({ "status": "done" }));
    assert!(p.rs_dir().join("Parts/Sub ÅÄÖ/.keep").exists());
    p.ts("getLatest", json!([{}]));
    assert_eq!(p.ts("createFolder", json!(["Parts/Sub ÅÄÖ"])), json!({ "error": "err.folderExists" }), "1.x sees v2's folder");
    p.same_status("new folder");
}

#[test]
fn moving_refuses_as_1x_and_revisions_follow_the_file() {
    let mut p = Pair::new();
    p.both(|d| std::fs::write(d.join(NOTES), "mine").unwrap());
    for (files, dest, what) in [
        (vec![SHAFT], "Archive", "anna's check-out"),
        (vec![PART], "Archive", "not checked out"),
        (vec![NOTES], "Archive", "changed here"),
        (vec![DRAWING], "Parts/..", "bad folder"),
        (vec!["Docs/none.txt"], "Archive", "not downloaded"),
    ] {
        assert_eq!(rs(p.rs.move_files(&strs(&files), dest)), p.ts("moveFiles", json!([files, dest])), "{what}");
    }
    p.both(|d| {
        let f = d.join(NOTES);
        std::fs::write(f, std::fs::read(d.parent().unwrap().join("anna").join(NOTES)).unwrap()).unwrap();
    });

    // A new file is only renamed; a released, checked-out part is moved on the server.
    std::fs::write(p.rs_dir().join("Docs/loose.txt"), "l").unwrap();
    assert_eq!(rs(p.rs.move_files(&strs(&["Docs/loose.txt"]), "")), json!({ "status": "done" }));
    assert!(p.rs_dir().join("loose.txt").exists());
    std::fs::remove_file(p.rs_dir().join("loose.txt")).unwrap();
    p.rs.checkout(&strs(&[PART]), &[]).unwrap();
    let r = p.rs.move_files(&strs(&[PART]), "Archive/2026").unwrap();
    assert!(matches!(r, CheckinResult::Done { commit: Some(_), .. }), "{r:?}");
    assert!(p.rs.read_journal().is_none());

    p.ts("getLatest", json!([{}]));
    p.same_status("moved");
    let to = "Archive/2026/rear bracket ÅÄÖ.sldprt";
    assert_eq!(json!(p.rs.history(to).unwrap()), p.ts("history", json!([to])));
    let s = serde_json::to_value(p.rs.status(true, false).unwrap()).unwrap();
    let f = s["files"].as_array().unwrap().iter().find(|f| f["path"] == to).unwrap();
    assert_eq!((f["revision"].clone(), f["lockState"].clone()), (json!("A"), json!("available")), "revision A kept, lock released");
    // The carried-over tag is the one 1.x writes.
    let ex = p.ts("exportRevisions", json!([[to], p.root.join("ex")]));
    assert_eq!(ex[0]["comment"], "To manufacturing\n\n(Moved from Parts/rear bracket ÅÄÖ.sldprt.)");
}

#[test]
fn deleting_refuses_as_1x_keeps_a_backup_and_1x_sees_it() {
    let mut p = Pair::new();
    for (files, msg, what) in [
        (vec![NOTES], " ", "no comment"),
        (vec![PART], "x", "not checked out"),
        (vec![SHAFT], "x", "anna's"),
        (vec!["Docs/none.txt"], "x", "not downloaded"),
    ] {
        assert_eq!(rs(p.rs.delete_files(&strs(&files), msg).map(|x| x.0)), p.ts("deleteFiles", json!([files, msg])), "{what}");
    }
    std::fs::write(p.rs_dir().join("Docs/new.txt"), "n").unwrap();
    p.rs.checkout(&strs(&[DRAWING]), &[]).unwrap();
    let (r, backup) = p.rs.delete_files(&strs(&[DRAWING, NOTES, "Docs/new.txt"]), "Not needed").unwrap();
    assert_eq!(norm(r.to_json()), json!({ "status": "done" }));
    let backup = PathBuf::from(backup.unwrap());
    for f in [DRAWING, NOTES, "Docs/new.txt"] {
        assert!(backup.join(f).exists(), "{f} in the backup");
        assert!(!p.rs_dir().join(f).exists(), "{f} gone");
    }
    p.ts("getLatest", json!([{}]));
    p.same_status("deleted");
    // Still in the history.
    assert_eq!(json!(p.rs.history(NOTES).unwrap()), p.ts("history", json!([NOTES])));
}

#[test]
fn choosing_folders_to_download_as_in_1x() {
    let mut p = Pair::new();
    p.both(|d| std::fs::write(d.join(NOTES), "mine").unwrap());
    let refuse = |r: Result<(), minivault_core::error::Error>| match r {
        Ok(()) => json!(null),
        Err(e) => json!({ "error": e.info()["key"] }),
    };
    assert_eq!(refuse(p.rs.set_folders(Some(&strs(&["Drawings"])))), p.ts("setFolders", json!([["Drawings"]])), "local changes in Docs");
    let mut all = p.rs.all_folders().unwrap();
    all.sort();
    assert_eq!(all, ["Docs", "Drawings", "Parts"]);
    assert_eq!(refuse(p.rs.set_folders(Some(&strs(&["Drawings", "Docs"])))), json!(null));
    assert_eq!(p.ts("setFolders", json!([["Drawings", "Docs"]])), json!(null));
    p.same_status("two folders");
    assert!(!p.rs_dir().join(PART).exists());
    assert_eq!(refuse(p.rs.set_folders(None)), json!(null));
    assert_eq!(p.ts("setFolders", json!([null])), json!(null));
    p.same_status("everything again");
    assert!(p.rs_dir().join(PART).exists());
}

#[test]
fn new_files_in_a_folder_not_downloaded_here_can_be_checked_in() {
    // #10: a file put straight into a folder outside the downloaded folders.
    let mut p = Pair::new();
    p.rs.set_folders(Some(&strs(&["Drawings"]))).unwrap();
    let f = "Imported 10/trelleborg/trelleborg.SLDASM";
    std::fs::create_dir_all(p.rs_dir().join("Imported 10/trelleborg")).unwrap();
    std::fs::write(p.rs_dir().join(f), "model").unwrap();
    assert_eq!(rs(p.rs.checkin(&strs(&[f]), "Imported model")), json!({ "status": "done" }));
    let s = serde_json::to_value(p.rs.status(false, false).unwrap()).unwrap();
    assert!(s["folders"].as_array().unwrap().iter().any(|d| f.starts_with(&format!("{}/", d.as_str().unwrap()))), "its folder is downloaded from now on: {}", s["folders"]);
    assert_eq!(std::fs::read_to_string(p.rs_dir().join(f)).unwrap(), "model", "the file stays here");
    p.ts("getLatest", json!([{}]));
    assert_eq!(std::fs::read_to_string(p.root.join("ts").join(f)).unwrap(), "model");
}

#[test]
fn new_small_folders_are_downloaded_and_big_ones_are_marked() {
    // Wish 9: bertil downloads only Drawings; anna adds two folders.
    let mut p = Pair::new();
    p.rs.set_folders(Some(&strs(&["Drawings"]))).unwrap();
    assert_eq!(p.rs.include_new_folders(5_000).unwrap(), Vec::<String>::new(), "nothing new yet");
    let anna_dir = p.root.join("anna-rs");
    let anna = Vault::clone_vault(&p.bare, &anna_dir, opts(&p.gh, &p.root, "anna"), None, false).unwrap();
    std::fs::create_dir_all(anna_dir.join("Small")).unwrap();
    std::fs::create_dir_all(anna_dir.join("Big")).unwrap();
    std::fs::write(anna_dir.join("Small/notes.txt"), "a small file").unwrap();
    // A Git LFS file: counted by the size it points to, not by its pointer.
    std::fs::write(anna_dir.join("Big/housing.sldprt"), vec![7u8; 20_000]).unwrap();
    let added = strs(&["Small/notes.txt", "Big/housing.sldprt"]);
    assert_eq!(rs(anna.checkin(&added, "New folders")), json!({ "status": "done" }));

    p.rs.get_latest(&[]).unwrap();
    // The fixed limit (500 MB) lets both in during Get latest; the limit itself is checked below.
    let selected = p.rs.sparse_folders().unwrap().unwrap();
    assert!(selected.iter().any(|f| f == "Small") && selected.iter().any(|f| f == "Big"), "{selected:?}");
    assert!(p.rs_dir().join("Small/notes.txt").exists());
    // Once decided, a folder the user leaves out is not added again.
    p.rs.set_folders(Some(&strs(&["Drawings"]))).unwrap();
    p.rs.get_latest(&[]).unwrap();
    assert_eq!(p.rs.sparse_folders().unwrap().unwrap(), strs(&["Drawings"]));

    // With a small limit: a new small folder comes, a new big one is marked.
    std::fs::create_dir_all(anna_dir.join("Small 2")).unwrap();
    std::fs::create_dir_all(anna_dir.join("Big 2")).unwrap();
    std::fs::write(anna_dir.join("Small 2/a.txt"), "a").unwrap();
    std::fs::write(anna_dir.join("Big 2/b.sldprt"), vec![9u8; 20_000]).unwrap();
    assert_eq!(rs(anna.checkin(&strs(&["Small 2/a.txt", "Big 2/b.sldprt"]), "More")), json!({ "status": "done" }));
    p.rs.fetch().unwrap();
    assert!(p.rs.folder_size("Big 2").unwrap() >= 20_000, "the real size, not the pointer's");
    assert_eq!(p.rs.include_new_folders(5_000).unwrap(), strs(&["Small 2"]));
    assert_eq!(p.rs.new_big_folders(), strs(&["Big 2"]));
}
