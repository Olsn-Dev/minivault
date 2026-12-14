//! The team board must be shared between v2 and 1.x: what one writes, the other reads the same,
//! in the same file format, and both refuse the same things. 1.x works as bertil in ts-bertil and
//! as anna in her folder (test/serve-fakes.ts); v2 is bertil in rs-bertil.
mod support;

use minivault_core::git::GitIdentity;
use minivault_core::vault::{Vault, VaultOptions};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use support::{FakeGitHub, TempDir};

const PART: &str = "Parts/rear bracket ÅÄÖ.sldprt";
const SHAFT: &str = "Parts/shaft.SLDPRT";
const NOTES: &str = "Docs/notes.txt";
const ASM: &str = "Parts/frame.sldasm";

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
    rs: Arc<Vault>,
}

impl Pair {
    fn new() -> Pair {
        let mut gh = FakeGitHub::start();
        let root = TempDir::new("mv2-board");
        let r = root.path().to_path_buf();
        let fx = gh.cmd(json!({ "cmd": "vault-fixture", "root": r }));
        let rs = Vault::clone_vault(fx["bare"].as_str().unwrap(), &r.join("rs"), opts(&gh, &r, "bertil"), None, false).unwrap();
        gh.cmd(json!({ "cmd": "vault-clone", "dir": r.join("ts"), "user": "bertil" }));
        Pair { gh, _root: root, root: r, rs: Arc::new(rs) }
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

    /// v2's board and 1.x's board must be the same.
    fn same_board(&mut self, what: &str) -> Value {
        let (b, offline) = self.rs.board().unwrap();
        let rs = b.to_json(offline);
        assert_eq!(rs, self.ts("board", json!([])), "{what}");
        rs
    }

    /// The raw file of an item on the board branch, as stored.
    fn raw(&self, file: &str) -> String {
        let out = std::process::Command::new("git")
            .args(["--git-dir", &self.root.join("vault.git").to_string_lossy(), "show", &format!("minivault-notes:{file}")])
            .output()
            .unwrap();
        String::from_utf8(out.stdout).unwrap()
    }
}

fn key<T>(r: Result<T, minivault_core::error::Error>) -> Value {
    match r {
        Ok(_) => json!("ok"),
        Err(e) => json!({ "error": e.info()["key"] }),
    }
}

/// The file must be what JSON.stringify(item, null, 2) + "\n" gives.
fn same_format(raw: &str) {
    let v: Value = serde_json::from_str(raw).unwrap();
    assert_eq!(raw, serde_json::to_string_pretty(&v).unwrap() + "\n");
}

#[test]
fn comments_and_to_dos_are_shared_both_ways() {
    let mut p = Pair::new();
    assert_eq!(p.same_board("empty board")["settings"], json!({ "requireReview": false }));
    let png = json!({ "type": "image/png", "data": "iVBORw0KGgo=" });
    let bad = json!({ "type": "image/gif", "data": "R0lGOD" });
    let n = p.rs.add_note(PART, "  Check the hole ÅÄÖ  ", true, &[" anna ".into()], Some("2026-12-24"), &[png, bad]).unwrap();
    assert_eq!((n["text"].clone(), n["assignee"].clone(), n["due"].clone()), (json!("Check the hole ÅÄÖ"), json!("anna"), json!("2026-12-24")));
    assert_eq!(n["images"].as_array().unwrap().len(), 1, "only jpeg and png");
    let id = n["id"].as_str().unwrap().to_string();
    let raw = p.raw(&format!("notes/{id}.json"));
    same_format(&raw);
    assert_eq!(serde_json::from_str::<Value>(&raw).unwrap(), n);
    p.same_board("v2's to-do");
    let img = n["images"][0].as_str().unwrap();
    assert_eq!(p.rs.comment_image(img), p.ts("commentImage", json!([img])));
    assert_eq!(p.rs.comment_image(img)["data"], "iVBORw0KGgo=");

    // 1.x writes, v2 reads; anna marks v2's to-do done; v2 clears the due date.
    let t = p.ts("addNote", json!([NOTES, "From 1.x", false]));
    same_format(&p.raw(&format!("notes/{}.json", t["id"].as_str().unwrap())));
    p.anna("setNoteDone", json!([id, true]));
    p.rs.update_todo(&id, None, Some(None)).unwrap();
    let b = p.same_board("both");
    let mine = b["notes"].as_array().unwrap().iter().find(|x| x["id"] == id.as_str()).unwrap();
    assert_eq!((mine["done"].clone(), mine["doneBy"].clone(), mine.get("due")), (json!(true), json!("anna"), None));
    p.rs.set_note_done(&id, false).unwrap();
    assert!(p.same_board("reopened")["notes"][0].get("doneBy").is_none());

    // Refusals.
    let anna_note = p.anna("addNote", json!([PART, "anna's", false]))["id"].as_str().unwrap().to_string();
    assert_eq!(key(p.rs.delete_note(&anna_note)), p.ts("deleteNote", json!([anna_note])), "not yours");
    assert_eq!(key(p.rs.delete_note(&anna_note)), json!({ "error": "err.noteNotYours" }));
    assert_eq!(key(p.rs.add_note(PART, "  ", false, &[], None, &[])), p.ts("addNote", json!([PART, "  ", false])));
    assert_eq!(key(p.rs.set_note_done("nope", true)), p.ts("setNoteDone", json!(["nope", true])));
    p.rs.delete_note(&id).unwrap();
    assert!(p.rs.comment_image(img).is_null(), "its picture goes too");
    assert_eq!(p.same_board("deleted")["notes"].as_array().unwrap().len(), 2);

    // Writing at the same time as 1.x: nothing is lost.
    let rs = p.rs.clone();
    let writer = std::thread::spawn(move || (0..4).for_each(|i| drop(rs.add_note(NOTES, &format!("v2 {i}"), false, &[], None, &[]).unwrap())));
    for i in 0..4 {
        p.ts("addNote", json!([NOTES, format!("1.x {i}"), false]));
    }
    writer.join().unwrap();
    assert_eq!(p.same_board("at the same time")["notes"].as_array().unwrap().len(), 10);
}

#[test]
fn reviews_are_shared_and_refused_as_in_1x() {
    let mut p = Pair::new();
    // 1.x accepts this (it stores the name as the version: a 1.x bug); v2 refuses it, as 1.x meant to.
    assert_eq!(key(p.rs.request_review("Docs/none.txt", "x", None)), json!({ "error": "err.notOnServer" }));
    assert_eq!(p.ts("requestReview", json!(["Docs/none.txt", "x"]))["blob"], "origin/main:Docs/none.txt", "the 1.x bug is still there");
    let open = p.ts("board", json!([]))["reviews"][0]["id"].clone();
    p.ts("withdrawReview", json!([open]));
    let first = p.rs.request_review(PART, "Please", Some("anna")).unwrap();
    let second = p.rs.request_review(PART, " Again ", Some("anna")).unwrap();
    same_format(&p.raw(&format!("reviews/{}.json", second["id"].as_str().unwrap())));
    let b = p.same_board("requested");
    // 1.x's review of the missing file, v2's first and second.
    assert_eq!(b["reviews"].as_array().unwrap().iter().map(|r| r["state"].clone()).collect::<Vec<_>>(), [json!("withdrawn"), json!("withdrawn"), json!("open")]);
    let (id1, id2) = (first["id"].as_str().unwrap(), second["id"].as_str().unwrap());
    // bertil asked: he may not decide; the first is closed.
    for (r, what) in [(id2, "own"), (id1, "closed")] {
        assert_eq!(key(p.rs.decide_review(r, true, "")), p.ts("decideReview", json!([r, true, ""])), "{what}");
    }
    // anna asks carl; bertil is not the reviewer.
    let carl = p.anna("requestReview", json!(["Drawings/rear bracket ÅÄÖ.slddrw", "Carl?", "carl"]));
    let cid = carl["id"].as_str().unwrap_or_else(|| panic!("{carl}"));
    assert_eq!(key(p.rs.decide_review(cid, true, "")), json!({ "error": "err.notReviewer" }));
    assert_eq!(key(p.rs.withdraw_review(cid)), p.ts("withdrawReview", json!([cid])), "not yours");
    p.anna("decideReview", json!([id2, false, "Too thin"]));
    let b = p.same_board("decided");
    let r = b["reviews"].as_array().unwrap().iter().find(|r| r["id"] == id2).unwrap();
    assert_eq!((r["state"].clone(), r["decidedBy"].clone(), r["decision"].clone()), (json!("rejected"), json!("anna"), json!("Too thin")));
}

#[test]
fn change_orders_links_hidden_issues_and_settings_are_shared() {
    let mut p = Pair::new();
    let c1 = p.rs.add_change(" Thicker bracket ", "Cracks", &[PART.into(), PART.into(), NOTES.into()]).unwrap();
    assert_eq!((c1["number"].clone(), c1["files"].clone()), (json!(1), json!([PART, NOTES])));
    let c2 = p.ts("addChange", json!(["From 1.x", "", []]));
    assert_eq!(c2["number"], 2);
    let c3 = p.rs.add_change("Third", "", &[]).unwrap();
    assert_eq!(c3["number"], 3);
    assert_eq!(key(p.rs.add_change("  ", "", &[])), p.ts("addChange", json!(["  ", "", []])));
    let id = c1["id"].as_str().unwrap();
    p.rs.update_change(id, None, Some("Cracks at the hole"), None, Some("done")).unwrap();
    let b = p.same_board("done");
    assert_eq!((b["changes"][0]["status"].clone(), b["changes"][0]["closedBy"].clone()), (json!("done"), json!("bertil")));
    p.anna("updateChange", json!([id, { "status": "open" }]));
    assert!(p.same_board("reopened")["changes"][0].get("closedBy").is_none());
    assert_eq!(key(p.rs.update_change(id, Some(" "), None, None, None)), p.ts("updateChange", json!([id, { "title": " " }])));

    for (asm, file) in [(PART, SHAFT), (ASM, "Drawings/x.slddrw"), (ASM, ASM)] {
        assert_eq!(key(p.rs.add_link(asm, file, 1.0)), p.ts("addLink", json!([asm, file, 1])), "{asm} {file}");
    }
    p.rs.add_link(ASM, SHAFT, 2.4).unwrap();
    p.ts("addLink", json!([ASM, SHAFT, 3]));
    let b = p.same_board("one link per pair");
    assert_eq!((b["links"].as_array().unwrap().len(), b["links"][0]["quantity"].clone()), (1, json!(3)));
    p.rs.remove_link(b["links"][0]["id"].as_str().unwrap()).unwrap();
    p.rs.ignore_reference(ASM, "Bolt.SLDPRT").unwrap();
    p.ts("ignoreReference", json!([ASM, "bolt.sldprt"]));
    let b = p.same_board("ignored once");
    assert_eq!((b["links"].as_array().unwrap().len(), b["ignores"].as_array().unwrap().len()), (0, 1));
    p.rs.unignore_reference(b["ignores"][0]["id"].as_str().unwrap()).unwrap();

    assert_eq!(key(p.rs.dismiss_issue("dup:a", " ")), p.ts("dismissIssue", json!(["dup:a", " "])));
    p.rs.dismiss_issue("dup:a", "On purpose").unwrap();
    p.ts("dismissIssue", json!(["dup:a", "Really on purpose"]));
    let b = p.same_board("replaced");
    assert_eq!(b["dismissed"].as_array().unwrap().iter().map(|d| d["reason"].clone()).collect::<Vec<_>>(), [json!("Really on purpose")]);
    p.rs.undismiss_issue(b["dismissed"][0]["id"].as_str().unwrap()).unwrap();
    p.rs.set_board_settings(true).unwrap();
    same_format(&p.raw("settings.json"));
    assert_eq!(p.same_board("settings")["settings"], json!({ "requireReview": true }));
}

#[test]
fn file_requests_release_requests_and_presence() {
    let mut p = Pair::new();
    // anna has the shaft checked out.
    assert_eq!(key(p.rs.request_file(PART, "x", false)), p.ts("requestFile", json!([PART, "x"])), "not checked out");
    let r = p.rs.request_file(SHAFT, " When can I have it? ", false).unwrap();
    assert_eq!((r["to"].clone(), r["message"].clone()), (json!("anna"), json!("When can I have it?")));
    p.rs.request_file(SHAFT, "", false).unwrap();
    let b = p.same_board("one request per person and file");
    assert_eq!(b["requests"].as_array().unwrap().len(), 1);
    p.rs.close_request(b["requests"][0]["id"].as_str().unwrap()).unwrap();

    // An admin (anna) asks v2 to release an unchanged check-out: v2 does.
    p.rs.checkout(&[PART.to_string()], &[]).unwrap();
    let req = p.anna("requestFile", json!([PART, "", true]));
    assert_eq!(req["release"], true);
    assert_eq!(p.rs.honor_release(&req).unwrap(), "released");
    let b = p.same_board("released");
    assert!(b["requests"].as_array().unwrap().is_empty());
    assert_eq!(p.rs.honor_release(&req).unwrap(), "gone");

    // Presence: v2's and 1.x's entries are read the same by both.
    let mut me = Map::new();
    me.insert("online".into(), json!(true));
    me.insert("name".into(), json!("Bertil B"));
    me.insert("file".into(), json!(PART));
    me.insert("checkedOut".into(), json!(1));
    p.rs.set_presence(&me).unwrap();
    p.anna("setPresence", json!([{ "online": true, "away": true }]));
    let mut rs = p.rs.presence().unwrap();
    let mut ts = p.ts("presence", json!([])).as_array().unwrap().clone();
    let by_login = |a: &Value, b: &Value| a["login"].as_str().cmp(&b["login"].as_str());
    rs.sort_by(by_login);
    ts.sort_by(by_login);
    assert_eq!(rs, ts);
    assert_eq!(rs.iter().map(|x| (x["login"].clone(), x.get("away").cloned())).collect::<Vec<_>>(), [(json!("anna"), Some(json!(true))), (json!("bertil"), None)]);
    assert_eq!(rs[1]["file"], PART);
}

fn keys(v: &Value) -> Vec<String> {
    v.as_object().unwrap().keys().cloned().collect()
}

/// The board files hold the keys in the order 1.x writes them (Value equality ignores order).
#[test]
fn items_have_the_keys_in_the_order_1x_writes_them() {
    let mut p = Pair::new();
    let png = json!({ "type": "image/png", "data": "iVBORw0KGgo=" });
    let item = |b: &Value, list: &str, id: &Value| b[list].as_array().unwrap().iter().find(|x| x["id"] == *id).unwrap().clone();
    let same = |what: &str, rs: &Value, ts: &Value| assert_eq!(keys(rs), keys(ts), "{what}");

    let n1 = p.rs.add_note(PART, "a", true, &["anna".into()], Some("2026-12-24"), std::slice::from_ref(&png)).unwrap();
    let n2 = p.ts("addNote", json!([PART, "b", true, { "assignee": "anna", "due": "2026-12-24", "images": [png] }]));
    same("note", &n1, &n2);
    p.rs.set_note_done(n1["id"].as_str().unwrap(), true).unwrap();
    p.ts("setNoteDone", json!([n2["id"], true]));
    p.rs.update_todo(n1["id"].as_str().unwrap(), Some(vec!["bertil".into()]), None).unwrap();
    p.ts("updateTodo", json!([n2["id"], { "assignee": "bertil" }]));
    let b = p.ts("board", json!([]));
    same("done to-do", &item(&b, "notes", &n1["id"]), &item(&b, "notes", &n2["id"]));

    let r1 = p.rs.request_review(PART, "m", Some("anna")).unwrap();
    let r2 = p.ts("requestReview", json!(["Drawings/rear bracket ÅÄÖ.slddrw", "m", "anna"]));
    same("review", &r1, &r2);
    let a1 = p.anna("requestReview", json!([NOTES, "x"]));
    let a2 = p.anna("requestReview", json!(["Docs/readme.md", "y"]));
    let a2 = if a2.get("error").is_some() { p.anna("requestReview", json!([PART, "y"])) } else { a2 };
    p.rs.decide_review(a1["id"].as_str().unwrap(), true, "Fine").unwrap();
    p.ts("decideReview", json!([a2["id"], true, "Fine"]));
    let b = p.ts("board", json!([]));
    same("decided review", &item(&b, "reviews", &a1["id"]), &item(&b, "reviews", &a2["id"]));

    let c1 = p.rs.add_change("T", "R", &[PART.into()]).unwrap();
    let c2 = p.ts("addChange", json!(["T", "R", [PART]]));
    same("change", &c1, &c2);
    p.rs.update_change(c1["id"].as_str().unwrap(), None, None, None, Some("done")).unwrap();
    p.ts("updateChange", json!([c2["id"], { "status": "done" }]));
    let b = p.ts("board", json!([]));
    same("closed change", &item(&b, "changes", &c1["id"]), &item(&b, "changes", &c2["id"]));

    let q1 = p.rs.request_file(SHAFT, "m", true).unwrap();
    let q2 = p.ts("requestFile", json!([SHAFT, "m", true]));
    same("request", &q1, &q2);

    p.rs.add_link(ASM, SHAFT, 2.0).unwrap();
    p.ts("addLink", json!([ASM, PART, 2]));
    p.rs.ignore_reference(ASM, "a.sldprt").unwrap();
    p.ts("ignoreReference", json!([ASM, "b.sldprt"]));
    p.rs.dismiss_issue("k1", "why").unwrap();
    p.ts("dismissIssue", json!(["k2", "why"]));
    let b = p.ts("board", json!([]));
    for list in ["links", "ignores", "dismissed"] {
        let items = b[list].as_array().unwrap();
        assert_eq!(items.len(), 2, "{list}");
        same(list, &items[0], &items[1]);
    }

    let mut me = Map::new();
    for (k, v) in [("online", json!(true)), ("name", json!("B")), ("file", json!(PART)), ("checkedOut", json!(1)), ("away", json!(true))] {
        me.insert(k.into(), v);
    }
    p.rs.set_presence(&me).unwrap();
    p.anna("setPresence", json!([me]));
    let pr = p.rs.presence().unwrap();
    same("presence", &pr[0], &pr[1]);
}

#[test]
fn a_to_do_for_several_people_reads_in_1x_as_for_the_first() {
    // Wish 2: `assignees` holds everyone; `assignee` (what 1.x reads and shows) is the first.
    let mut p = Pair::new();
    let who: Vec<String> = ["anna", "bertil", "Anna", "not a login", "cecilia"].iter().map(|s| s.to_string()).collect();
    let n = p.rs.add_note(PART, "Check the hole", true, &who, None, &[]).unwrap();
    assert_eq!((n["assignee"].clone(), n["assignees"].clone()), (json!("anna"), json!(["anna", "bertil", "cecilia"])));
    let id = n["id"].as_str().unwrap().to_string();
    let b = p.same_board("several people");
    let by_1x = b["notes"].as_array().unwrap().iter().find(|x| x["id"] == id.as_str()).unwrap().clone();
    assert_eq!(by_1x["assignee"], "anna");
    // 1.x changes who it is for: it keeps the other fields as they are.
    p.ts("updateTodo", json!([id, { "assignee": "cecilia" }]));
    let b = p.same_board("changed by 1.x");
    let n = b["notes"].as_array().unwrap().iter().find(|x| x["id"] == id.as_str()).unwrap().clone();
    assert_eq!(n["assignee"], "cecilia", "the UI then shows only cecilia (assignees[0] is not the assignee)");
    // One person again: only `assignee`, as 1.x writes it; nobody: neither.
    p.rs.update_todo(&id, Some(vec!["bertil".into()]), None).unwrap();
    let n = p.rs.board().unwrap().0.notes.iter().find(|x| x["id"] == id.as_str()).unwrap().clone();
    assert_eq!((n["assignee"].clone(), n.get("assignees")), (json!("bertil"), None));
    p.rs.update_todo(&id, Some(vec![]), None).unwrap();
    let n = p.rs.board().unwrap().0.notes.iter().find(|x| x["id"] == id.as_str()).unwrap().clone();
    assert_eq!((n.get("assignee"), n.get("assignees")), (None, None));
}
