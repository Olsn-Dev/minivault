//! The MiniVault Beta build (read only): it never writes to GitHub and never opens the folder a
//! 1.x install works in. Run here by turning the read-only mode on for the test's thread.
mod support;

use minivault_core::api::{App, NoHost, READ_ONLY_METHODS};
use minivault_core::config::load_endpoints;
use minivault_core::git::writes_to_server;
use serde_json::{json, Value};
use std::process::Command;
use support::{FakeGitHub, TempDir};

fn app(gh: &FakeGitHub, user_data: &TempDir) -> App {
    App::new(load_endpoints(|k| gh.env(k)), user_data.path().to_path_buf(), "2.0.0-beta.1", Box::new(NoHost))
}

fn value(r: Value) -> Value {
    assert_eq!(r["ok"], json!(true), "{r}");
    r["value"].clone()
}

fn error_key(r: &Value) -> String {
    assert_eq!(r["ok"], json!(false), "{r}");
    r["error"]["key"].as_str().unwrap().to_string()
}

fn sign_in(gh: &mut FakeGitHub, a: &App, login: &str) {
    let start = value(a.call("startSignIn", &[]));
    gh.approve(start["userCode"].as_str().unwrap(), login);
    value(a.call("waitSignIn", &[json!(true)]));
}

/// Every branch, tag and note on the server, with what it points at.
fn server_refs(gh: &FakeGitHub) -> String {
    let bare = gh.env("MINIVAULT_GIT_REMOTE").unwrap().replace("{owner}", "anna").replace("{repo}", "cad");
    let out = Command::new("git").args(["for-each-ref"]).current_dir(&bare).output().unwrap();
    assert!(out.status.success());
    String::from_utf8(out.stdout).unwrap()
}

#[test]
fn git_commands_that_change_the_server_are_known() {
    for args in [&["push", "origin", "HEAD"][..], &["lfs", "lock", "--json", "a.sldprt"], &["lfs", "unlock", "a"], &["lfs", "push", "origin"], &["-c", "x=y", "push"]] {
        assert!(writes_to_server(args), "{args:?}");
    }
    for args in [&["fetch", "origin"][..], &["lfs", "locks", "--json"], &["config", "--local", "remote.origin.pushurl", "x"], &["merge", "--ff-only", "origin/main"]] {
        assert!(!writes_to_server(args), "{args:?}");
    }
}

#[test]
fn the_beta_views_a_vault_in_its_own_folder_and_changes_nothing_on_the_server() {
    let mut gh = FakeGitHub::start();
    // The 1.x install: a vault with a file, in the folder the team works in.
    let ud_1x = TempDir::new("mv2-ud");
    let work = TempDir::new("mv2-work");
    let src = TempDir::new("mv2-src");
    let a = app(&gh, &ud_1x);
    sign_in(&mut gh, &a, "anna");
    value(a.call("createRepo", &[Value::Null, json!("cad")]));
    value(a.call("setupVault", &[json!("anna"), json!("cad"), json!(work.path()), json!(false), json!(false)]));
    std::fs::write(src.path().join("plate.sldprt"), "plate").unwrap();
    value(a.call("addFiles", &[json!([src.path().join("plate.sldprt")]), json!("Parts")]));
    value(a.call("checkin", &[json!(["Parts/plate.sldprt"]), json!("First")]));
    value(a.call("checkout", &[json!(["Parts/plate.sldprt"])]));
    let real = work.path().join("cad");
    let real_config = std::fs::read_to_string(real.join(".git/config")).unwrap();
    let before = server_refs(&gh);
    let beta_dir = TempDir::new("mv2-beta");
    std::env::set_var("MINIVAULT_BETA_VAULTS", beta_dir.path());

    minivault_core::set_read_only_for_this_thread(true);

    // The same settings as 1.x (as if the Beta found them): the 1.x folder is refused.
    assert_eq!(error_key(&a.call("openVault", &[json!(real)])), "err.betaNotOwnClone");
    assert_eq!(error_key(&a.call("checkin", &[json!(["Parts/plate.sldprt"]), json!("x")])), "err.betaReadOnly");

    // The Beta's own settings folder.
    let ud = TempDir::new("mv2-ud");
    let b = app(&gh, &ud);
    sign_in(&mut gh, &b, "anna");
    assert_eq!(b.call("appInfo", &[])["betaReadOnly"], json!(true));
    assert_eq!(value(b.call("checkUpdate", &[])), Value::Null, "no updates in the Beta");

    // A folder that is not a Beta clone, where the Beta would clone: refused, left as it was.
    std::env::set_var("MINIVAULT_BETA_VAULTS", work.path());
    assert_eq!(error_key(&b.call("setupVault", &[json!("anna"), json!("cad"), json!("/anywhere"), json!(false), json!(false)])), "err.betaNotOwnClone");
    assert_eq!(std::fs::read_to_string(real.join(".git/config")).unwrap(), real_config);
    std::env::set_var("MINIVAULT_BETA_VAULTS", beta_dir.path());

    // Its own clone: wherever the UI asked, always in the Beta folder and view only.
    let r = value(b.call("setupVault", &[json!("anna"), json!("cad"), json!(work.path()), json!(true), json!(false)]));
    let dir = beta_dir.path().join("cad");
    assert_eq!(r["dir"], json!(dir));
    assert!(minivault_core::paths::is_beta_clone(&dir));
    assert!(!minivault_core::paths::is_beta_clone(&real));
    let s = value(b.call("status", &[json!(true)]));
    assert_eq!(s["viewOnly"], json!(true));
    assert_eq!(s["files"][0]["path"], json!("Parts/plate.sldprt"));
    assert_eq!(s["files"][0]["lockState"], json!("locked-by-me"), "the same account checked it out in 1.x");
    assert!(!dir.join("Parts/plate.sldprt").exists(), "view only: no files downloaded");
    value(b.call("getLatest", &[Value::Null]));
    value(b.call("history", &[json!("Parts/plate.sldprt")]));
    value(b.call("notes", &[]));
    value(b.call("board", &[]));
    b.call("closeVault", &[]);
    assert_eq!(value(b.call("openVault", &[json!(dir)]))["dir"], json!(dir));

    // Everything that writes is refused.
    for (method, args) in [
        ("checkout", json!([["Parts/plate.sldprt"]])),
        ("checkin", json!([["Parts/plate.sldprt"], "x"])),
        ("forceUnlock", json!([["Parts/plate.sldprt"]])),
        ("release", json!([["Parts/plate.sldprt"], "x"])),
        ("addNote", json!([{ "target": "file:Parts/plate.sldprt", "body": "hi" }])),
        ("requestReview", json!(["Parts/plate.sldprt", "anna"])),
        ("addChange", json!([{ "title": "x" }])),
        ("setViewOnly", json!([false])),
        ("setMyStatus", json!([{ "away": true }])),
        ("createRepo", json!([null, "other"])),
        ("invite", json!(["bertil", "write"])),
        ("reportIssue", json!([{}])),
        ("installUpdate", json!([])),
    ] {
        assert!(!READ_ONLY_METHODS.contains(&method));
        assert_eq!(error_key(&b.call(method, args.as_array().unwrap())), "err.betaReadOnly", "{method}");
    }
    // Sharing presence (the first-start choice) is kept on this computer only.
    b.call("setSharing", &[json!({ "presence": "name" })]);
    b.tick();
    b.set_auto_away(true);
    b.share_summaries();
    b.call("closeVault", &[]);

    assert_eq!(server_refs(&gh), before, "the Beta changed something on the server");
    minivault_core::set_read_only_for_this_thread(false);
}
