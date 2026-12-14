//! The ported API methods end to end, as the UI calls them, against the fake GitHub and a
//! temporary userData folder: sign in, restart, renew, repositories, sign out.
mod support;

use minivault_core::api::{App, NoHost};
use minivault_core::config::load_endpoints;
use minivault_core::token_store;
use serde_json::{json, Value};
use std::sync::Arc;
use support::{FakeGitHub, TempDir};

fn app(gh: &FakeGitHub, user_data: &TempDir) -> App {
    let endpoints = load_endpoints(|k| gh.env(k));
    assert!(endpoints.web_url.starts_with("http://127.0.0.1:") && endpoints.api_url.starts_with("http://127.0.0.1:"));
    App::new(endpoints, user_data.path().to_path_buf(), "2.0.0-dev.1", Box::new(NoHost))
}

fn value(r: Value) -> Value {
    assert_eq!(r["ok"], json!(true), "{r}");
    r["value"].clone()
}

fn error_key(r: &Value) -> String {
    assert_eq!(r["ok"], json!(false), "{r}");
    r["error"]["key"].as_str().unwrap().to_string()
}

fn sign_in(gh: &mut FakeGitHub, a: &App, login: &str, remember: bool) -> Value {
    let start = value(a.call("startSignIn", &[]));
    assert!(start["verificationUri"].as_str().unwrap().ends_with("/login/device"));
    gh.approve(start["userCode"].as_str().unwrap(), login);
    value(a.call("waitSignIn", &[json!(remember)]))
}

#[test]
fn sign_in_is_remembered_across_a_restart_and_signing_out_forgets_it() {
    let mut gh = FakeGitHub::start();
    let ud = TempDir::new("mv2-ud");
    let a = app(&gh, &ud);
    assert_eq!(value(a.call("currentUser", &[])), json!({ "user": null, "configured": true }));
    assert_eq!(error_key(&a.call("listRepos", &[])), "err.notSignedIn");

    let user = sign_in(&mut gh, &a, "anna", true);
    assert_eq!(user, json!({ "id": 1, "login": "anna", "name": "Anna Andersson", "avatarUrl": "" }));
    assert_eq!(a.git_token(), "tok-anna");
    let file: Value = serde_json::from_str(&std::fs::read_to_string(token_store::file(ud.path())).unwrap()).unwrap();
    assert_eq!(file["kind"], "github-app");

    // A new start finds the sign-in.
    drop(a);
    let a = app(&gh, &ud);
    assert_eq!(value(a.call("currentUser", &[]))["user"]["login"], "anna");

    assert_eq!(error_key(&a.call("createRepo", &[Value::Null, json!("with space")])), "err.invalidRepoName");
    let repo = value(a.call("createRepo", &[Value::Null, json!("cad-vault")]));
    assert_eq!(repo["fullName"], "anna/cad-vault");
    assert_eq!(repo["ownerIsOrg"], false);
    assert_eq!(error_key(&a.call("createRepo", &[Value::Null, json!("cad-vault")])), "gh.nameTaken");
    value(a.call("createRepo", &[json!("team"), json!("car-2027")]));
    let repos = value(a.call("listRepos", &[]));
    assert_eq!(repos.as_array().unwrap().len(), 2);
    assert_eq!(value(a.call("listOrgs", &[])), json!([{ "login": "team", "avatarUrl": "" }]));

    a.call("signOut", &[]);
    assert!(!token_store::file(ud.path()).exists());
    assert_eq!(a.git_token(), "");
    assert_eq!(error_key(&a.call("listRepos", &[])), "err.notSignedIn");
    assert_eq!(value(a.call("currentUser", &[]))["user"], Value::Null);
}

#[test]
fn without_remember_me_nothing_is_kept() {
    let mut gh = FakeGitHub::start();
    let ud = TempDir::new("mv2-ud");
    let a = app(&gh, &ud);
    sign_in(&mut gh, &a, "bertil", false);
    assert!(!token_store::file(ud.path()).exists());
    assert_eq!(value(a.call("listRepos", &[])), json!([]));
    drop(a);
    assert_eq!(value(app(&gh, &ud).call("currentUser", &[]))["user"], Value::Null);
}

#[test]
fn an_expired_token_is_renewed_at_start_and_the_new_one_is_saved() {
    let mut gh = FakeGitHub::start();
    let ud = TempDir::new("mv2-ud");
    let a = app(&gh, &ud);
    sign_in(&mut gh, &a, "anna", true);
    drop(a);
    // Pretend eight hours went by.
    let path = token_store::file(ud.path());
    let mut v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    let old_refresh = v["refreshToken"].clone();
    v["expiresAt"] = json!(minivault_core::now_ms() - 1000);
    std::fs::write(&path, v.to_string()).unwrap();

    let a = app(&gh, &ud);
    assert_eq!(value(a.call("currentUser", &[]))["user"]["login"], "anna");
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_ne!(saved["refreshToken"], old_refresh, "the renewed tokens are saved");
    assert!(saved["expiresAt"].as_i64().unwrap() > minivault_core::now_ms() + 7 * 3_600_000);

    // The refresh token no longer works (MiniVault was removed on GitHub): signed out.
    drop(a);
    let mut v = saved;
    v["expiresAt"] = json!(minivault_core::now_ms() - 1000);
    v["refreshToken"] = old_refresh; // already used
    std::fs::write(&path, v.to_string()).unwrap();
    let a = app(&gh, &ud);
    assert_eq!(value(a.call("currentUser", &[])), json!({ "user": null, "configured": true }));
    assert!(!path.exists());
}

#[test]
fn an_old_oauth_sign_in_asks_to_sign_in_again() {
    let gh = FakeGitHub::start();
    let ud = TempDir::new("mv2-ud");
    std::fs::write(token_store::file(ud.path()), r#"{"token":"gho_old"}"#).unwrap();
    assert_eq!(value(app(&gh, &ud).call("currentUser", &[])), json!({ "user": null, "configured": true, "oldSignIn": true }));
}

#[test]
fn a_waiting_sign_in_can_be_cancelled() {
    let gh = FakeGitHub::start();
    let ud = TempDir::new("mv2-ud");
    let a = Arc::new(app(&gh, &ud));
    value(a.call("startSignIn", &[]));
    let waiter = {
        let a = a.clone();
        std::thread::spawn(move || a.call("waitSignIn", &[json!(true)]))
    };
    std::thread::sleep(std::time::Duration::from_millis(300));
    a.call("cancelSignIn", &[]);
    let r = waiter.join().unwrap();
    assert_eq!(r["error"], json!({ "key": "err.unexpected", "params": { "details": "cancelled" } }));
    assert_eq!(error_key(&a.call("waitSignIn", &[json!(true)])), "err.notSignedIn");
}

#[test]
fn settings_methods_write_settings_json() {
    let gh = FakeGitHub::start();
    let ud = TempDir::new("mv2-ud");
    let a = app(&gh, &ud);
    let info = a.call("appInfo", &[]);
    assert_eq!(info["version"], "2.0.0-dev.1");
    assert_eq!(info["theme"], "system");
    assert!(info.get("notifications").is_none() && info.get("presence").is_none(), "not chosen yet");
    a.call("setTheme", &[json!("dark")]);
    a.call("setTheme", &[json!("purple")]);
    a.call("setLanguage", &[json!("sv")]);
    a.call("setLanguage", &[json!("de")]);
    a.call("setTutorialSeen", &[]);
    a.call("setWriteProperties", &[json!(true)]);
    a.call("setSharing", &[json!({ "notifications": false, "presence": "online" })]);
    a.call("setSharing", &[json!({ "presence": "everyone" })]);
    let v: Value = serde_json::from_str(&std::fs::read_to_string(ud.path().join("settings.json")).unwrap()).unwrap();
    assert_eq!(v["theme"], "dark");
    assert_eq!(v["language"], "sv");
    assert_eq!(v["tutorialSeen"], true);
    assert_eq!(v["writeProperties"], true);
    assert_eq!(v["notifications"], false);
    assert_eq!(v["presence"], "online");
    let info = a.call("appInfo", &[]);
    assert_eq!((info["language"].clone(), info["presence"].clone()), (json!("sv"), json!("online")));
    assert_eq!(a.call("knownVaults", &[]), json!([]));
}

#[test]
fn a_new_vault_is_set_up_opened_again_and_its_status_read() {
    let mut gh = FakeGitHub::start();
    let ud = TempDir::new("mv2-ud");
    let parent = TempDir::new("mv2-parent");
    let a = app(&gh, &ud);
    assert_eq!(error_key(&a.call("status", &[])), "err.noVaultOpen");
    sign_in(&mut gh, &a, "anna", true);
    value(a.call("createRepo", &[Value::Null, json!("cad")]));
    assert_eq!(a.call("folderWarning", &[json!(parent.path().join("cad"))]), Value::Null);
    let r = value(a.call("setupVault", &[json!("anna"), json!("cad"), json!(parent.path()), json!(false), json!(false)]));
    let dir = parent.path().join("cad");
    assert_eq!(r, json!({ "dir": dir, "owner": "anna", "repo": "cad" }));
    assert!(dir.join(".gitattributes").exists());
    let s = value(a.call("status", &[json!(true)]));
    assert_eq!((s["files"].clone(), s["names"].clone(), s["viewOnly"].clone()), (json!([]), json!({}), json!(false)));
    assert!(s["checkedAt"].as_str().unwrap().ends_with('Z'));
    assert_eq!(a.call("knownVaults", &[]), json!([r]));
    assert_eq!(a.call("folderWarning", &[json!(dir)]), Value::Null, "an earlier clone may be reopened");
    assert_eq!(a.call("folderWarning", &[json!("/Users/x/Library/Mobile Documents/cad")]), json!("cloud"));

    a.call("closeVault", &[]);
    assert_eq!(error_key(&a.call("status", &[])), "err.noVaultOpen");
    drop(a);
    let a = app(&gh, &ud);
    value(a.call("currentUser", &[]));
    assert_eq!(value(a.call("openVault", &[json!(dir)])), r);
    value(a.call("status", &[json!(false)]));
    let settings: Value = serde_json::from_str(&std::fs::read_to_string(ud.path().join("settings.json")).unwrap()).unwrap();
    assert_eq!(settings["lastVault"], json!(dir));
    a.call("forgetVault", &[json!(dir)]);
    assert_eq!(a.call("knownVaults", &[]), json!([]));
    assert_eq!(error_key(&a.call("openVault", &[json!(dir)])), "err.notAVault");
}

#[test]
fn the_vault_methods_are_reached_through_the_api_with_the_ui_argument_shapes() {
    let mut gh = FakeGitHub::start();
    let ud = TempDir::new("mv2-ud");
    let parent = TempDir::new("mv2-parent");
    let src = TempDir::new("mv2-src");
    let a = app(&gh, &ud);
    sign_in(&mut gh, &a, "anna", true);
    value(a.call("createRepo", &[Value::Null, json!("cad")]));
    value(a.call("setupVault", &[json!("anna"), json!("cad"), json!(parent.path()), json!(false), json!(false)]));
    let part = src.path().join("plate.sldprt");
    std::fs::write(&part, "plate").unwrap();
    std::fs::write(src.path().join("readme.txt"), "hi").unwrap();

    // Only absolute paths to files are added; no folder means the vault's top folder.
    let added = value(a.call("addFiles", &[json!([part, "relative.txt", src.path()]), json!("Parts")]));
    assert_eq!(added, json!(["Parts/plate.sldprt"]));
    assert_eq!(value(a.call("addFiles", &[json!([src.path().join("readme.txt")]), Value::Null])), json!(["readme.txt"]));
    assert_eq!(value(a.call("addFiles", &[json!("not a list"), Value::Null])), json!([]));
    assert_eq!(error_key(&a.call("checkin", &[json!(["Parts/plate.sldprt", "readme.txt"]), json!("")])), "err.commentRequired");
    assert_eq!(value(a.call("checkin", &[json!(["Parts/plate.sldprt", "readme.txt"]), json!("First")])), json!({ "status": "done" }));
    assert_eq!(value(a.call("resumeUpload", &[])), json!({ "status": "done" }));
    assert_eq!(value(a.call("getLatest", &[Value::Null])), json!({ "ok": true, "updated": [] }));
    assert_eq!(value(a.call("newerOf", &[json!(["Parts/plate.sldprt"])])), json!([]));
    assert_eq!(value(a.call("updateFiles", &[json!(["Parts/plate.sldprt"])])), json!({ "ok": true, "updated": [] }));
    assert_eq!(value(a.call("repairVault", &[])), json!({ "repaired": false }));
    let h = value(a.call("history", &[json!("Parts/plate.sldprt")]));
    assert_eq!((h[0]["label"].clone(), h[0]["message"].clone(), h[0]["author"].clone()), (json!("–.1"), json!("First"), json!("Anna Andersson")));
    assert_eq!(value(a.call("release", &[json!(["Parts/plate.sldprt"]), json!("Out")])), json!({ "released": [{ "path": "Parts/plate.sldprt", "revision": "A" }] }));
    assert_eq!(error_key(&a.call("release", &[json!(["Parts/plate.sldprt"]), json!("Again")])), "err.alreadyReleased");
    assert_eq!(value(a.call("createFolder", &[json!("Drawings")])), json!({ "status": "done" }));
    assert_eq!(value(a.call("moveFiles", &[json!(["readme.txt"]), json!("Drawings")])), json!({ "status": "done" }));
    let d = value(a.call("deleteFiles", &[json!(["Drawings/readme.txt"]), json!("Gone")]));
    assert_eq!((d["status"].clone(), d["backupDir"].is_string()), (json!("done"), true));
    assert_eq!(value(a.call("folders", &[])), json!({ "all": ["Drawings", "Parts"], "selected": null, "newBig": [] }));
    assert_eq!(value(a.call("setFolders", &[json!(["Parts"])])), Value::Null);
    assert_eq!(value(a.call("folders", &[]))["selected"], json!(["Parts"]));
    assert_eq!(value(a.call("setFolders", &[Value::Null])), Value::Null);
    assert_eq!(value(a.call("activity", &[]))[0]["message"], "Gone", "newest first");
    assert_eq!(value(a.call("storage", &[]))["versions"], 1);
    assert!(value(a.call("cleanLocal", &[])).is_u64());
    let snap = value(a.call("saveSnapshot", &[json!(["Parts/plate.sldprt"]), json!("note")]));
    assert_eq!(value(a.call("snapshots", &[])), json!([snap]));
    assert_eq!(error_key(&a.call("restoreSnapshot", &[snap["id"].clone(), json!("Parts/plate.sldprt")])), "err.notCheckedOutByYou");
    assert_eq!(value(a.call("deleteSnapshots", &[Value::Null])), Value::Null);
    value(a.call("checkout", &[json!(["Parts/plate.sldprt"]), Value::Null]));
    assert_eq!(value(a.call("releaseUnchanged", &[])), json!({ "released": ["Parts/plate.sldprt"] }));
    let steps = value(a.call("testConnection", &[]));
    assert_eq!(steps.as_array().unwrap().iter().map(|s| (s["name"].clone(), s["ok"].clone())).collect::<Vec<_>>(),
        [("signIn", true), ("repo", true), ("fetch", true), ("locks", true)].map(|(n, o)| (json!(n), json!(o))));
    assert_eq!(value(a.call("setViewOnly", &[json!(true)])), Value::Null);
    assert_eq!(value(a.call("status", &[json!(false)]))["viewOnly"], true);
    assert_eq!(value(a.call("setViewOnly", &[json!(false)])), Value::Null);

    // Check out, change, undo (needs `true` to throw the change away).
    let co = value(a.call("checkout", &[json!(["Parts/plate.sldprt"]), Value::Null]));
    assert_eq!(co, json!({ "locked": ["Parts/plate.sldprt"], "failed": [] }));
    let file = parent.path().join("cad/Parts/plate.sldprt");
    std::fs::write(&file, "changed").unwrap();
    assert_eq!(value(a.call("undoCheckout", &[json!(["Parts/plate.sldprt"]), Value::Null])), json!({ "ok": false, "modified": ["Parts/plate.sldprt"] }));
    let undone = value(a.call("undoCheckout", &[json!(["Parts/plate.sldprt"]), json!(true)]));
    assert_eq!(undone["ok"], true);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "plate");

    // Force unlock: anna owns the repository, so she is an admin.
    value(a.call("checkout", &[json!(["Parts/plate.sldprt"]), json!([])]));
    assert_eq!(value(a.call("forceUnlock", &[json!("Parts/plate.sldprt")])), json!({ "requested": false }));
    assert_eq!(error_key(&a.call("forceUnlock", &[json!("Parts/plate.sldprt")])), "err.notCheckedOut");
    let s = value(a.call("status", &[json!(true)]));
    assert!(s["files"].as_array().unwrap().iter().all(|f| f["lockState"] == "available"), "{s}");
}

#[test]
fn the_board_team_and_presence_are_reached_through_the_api() {
    let mut gh = FakeGitHub::start();
    let ud = TempDir::new("mv2-ud");
    let parent = TempDir::new("mv2-parent");
    let a = app(&gh, &ud);
    sign_in(&mut gh, &a, "anna", true);
    value(a.call("createRepo", &[Value::Null, json!("cad")]));
    value(a.call("setupVault", &[json!("anna"), json!("cad"), json!(parent.path()), json!(false), json!(false)]));

    let b = value(a.call("board", &[]));
    assert_eq!((b["notes"].clone(), b["settings"].clone(), b["storage"].clone(), b["offline"].clone()),
        (json!([]), json!({ "requireReview": false }), json!({ "kind": "github-lfs" }), json!(false)));
    let n = value(a.call("addNote", &[json!("a.sldprt"), json!("Hi"), json!(true), json!("bertil"), json!("2027-01-02")]));
    assert_eq!(value(a.call("notes", &[]))["notes"], json!([n]));
    let id = n["id"].clone();
    assert_eq!(value(a.call("updateTodo", &[id.clone(), json!({ "assignee": null })])), Value::Null);
    let after = &value(a.call("notes", &[]))["notes"][0];
    assert_eq!((after.get("assignee"), after["due"].clone()), (None, json!("2027-01-02")), "null clears, missing keeps");
    assert_eq!(error_key(&a.call("setNoteDone", &[json!("nope"), json!(true)])), "err.noteNotFound");
    assert_eq!(error_key(&a.call("requestFile", &[json!("a.sldprt")])), "err.requestNotLocked");
    let c = value(a.call("addChange", &[json!("Title"), Value::Null, json!(["x", 3])]));
    assert_eq!((c["reason"].clone(), c["files"].clone()), (json!(""), json!(["x", "3"])));
    assert_eq!(value(a.call("updateChange", &[c["id"].clone(), json!({ "status": "bogus", "reason": "Why" })])), Value::Null);
    assert_eq!(value(a.call("board", &[]))["changes"][0]["status"], "open", "unknown status is ignored");
    assert_eq!(value(a.call("setBoardSettings", &[json!({ "requireReview": "yes" })])), Value::Null);
    assert_eq!(value(a.call("board", &[]))["settings"]["requireReview"], false, "only true turns it on");
    assert_eq!(error_key(&a.call("addLink", &[json!("a.sldprt"), json!("b.sldprt"), json!("2")])), "err.linkNotAssembly");
    assert_eq!(value(a.call("honorRelease", &[json!("nope")])), json!({ "result": "gone" }));
    assert_eq!(value(a.call("structure", &[])), json!({ "nodes": {}, "usedIn": {}, "drawings": {}, "roots": [], "staleDrawings": {} }));
    assert_eq!(value(a.call("preview", &[json!("readme.txt"), json!(64)])), Value::Null);

    let names = value(a.call("names", &[json!(["anna", "bad login!", "bertil"])]));
    assert_eq!(names.as_object().unwrap().keys().collect::<Vec<_>>(), ["anna", "bertil"], "bad logins are left out");
    assert_eq!(value(a.call("names", &[json!(["anna"])]))["anna"], "Anna Andersson");
    assert_eq!(error_key(&a.call("invite", &[json!("-bad"), json!("write")])), "err.invalidLogin");
    assert_eq!(error_key(&a.call("invite", &[json!("nobody"), json!("write")])), "err.userNotFound");
    assert_eq!(value(a.call("invite", &[json!("@bertil"), json!("read")])), "invited");
    let team = value(a.call("team", &[]));
    assert_eq!(team["invitations"][0]["login"], "bertil");
    assert_eq!(value(a.call("cancelInvitation", &[team["invitations"][0]["id"].clone()])), Value::Null);
    assert_eq!(value(a.call("team", &[]))["invitations"], json!([]));

    // Own status: hidden remembers the mode before; online brings it back; others see it.
    assert_eq!(a.call("setSharing", &[json!({ "presence": "activity" })]), Value::Null, "a plain method, without ok");
    let s = a.call("myStatus", &[]);
    assert_eq!((s["mode"].clone(), s["manualAway"].clone(), s["sharedAt"].is_string()), (json!("activity"), json!(false), true));
    let s = a.call("setMyStatus", &[json!("away")]);
    assert_eq!(s["manualAway"], true);
    let p = value(a.call("presence", &[]));
    assert_eq!((p[0]["login"].clone(), p[0]["away"].clone(), p[0]["name"].clone(), p[0]["checkedOut"].clone()),
        (json!("anna"), json!(true), json!("Anna Andersson"), json!(0)));
    assert_eq!(a.call("setMyStatus", &[json!("hidden")])["mode"], "off");
    assert_eq!(value(a.call("presence", &[]))[0]["online"], false, "said once that she left");
    assert_eq!(a.call("setMyStatus", &[json!("online")])["mode"], "activity");
    assert_eq!(value(a.call("presence", &[]))[0]["online"], true);
    a.call("closeVault", &[]);
    let v = value(a.call("openVault", &[json!(parent.path().join("cad"))]));
    assert_eq!(v["repo"], "cad");
    assert_eq!(value(a.call("presence", &[]))[0]["online"], false, "closing the vault says she left");
}

#[test]
fn a_forced_unlock_github_refuses_becomes_a_release_request_the_owner_honors() {
    let mut gh = FakeGitHub::start();
    let (ud_a, ud_b) = (TempDir::new("mv2-ud"), TempDir::new("mv2-ud"));
    let (pa, pb, src) = (TempDir::new("mv2-parent"), TempDir::new("mv2-parent"), TempDir::new("mv2-src"));
    let anna = app(&gh, &ud_a);
    sign_in(&mut gh, &anna, "anna", true);
    value(anna.call("createRepo", &[Value::Null, json!("cad")]));
    value(anna.call("setupVault", &[json!("anna"), json!("cad"), json!(pa.path()), json!(false), json!(false)]));
    std::fs::write(src.path().join("plate.sldprt"), "plate").unwrap();
    value(anna.call("addFiles", &[json!([src.path().join("plate.sldprt")]), Value::Null]));
    assert_eq!(value(anna.call("checkin", &[json!(["plate.sldprt"]), json!("First")])), json!({ "status": "done" }));

    let bertil = app(&gh, &ud_b);
    sign_in(&mut gh, &bertil, "bertil", true);
    value(bertil.call("setupVault", &[json!("anna"), json!("cad"), json!(pb.path()), json!(false), json!(false)]));
    value(bertil.call("checkout", &[json!(["plate.sldprt"]), Value::Null]));
    assert_eq!(error_key(&bertil.call("forceUnlock", &[json!("plate.sldprt")])), "err.forceAdminOnly");

    // GitHub refuses the App's forced unlock (#5): a release request goes to bertil instead.
    gh.cmd(json!({ "cmd": "lfs-fail", "refuseForce": true }));
    assert_eq!(value(anna.call("forceUnlock", &[json!("plate.sldprt")])), json!({ "requested": true }));
    let reqs = value(bertil.call("board", &[]))["requests"].clone();
    assert_eq!((reqs[0]["from"].clone(), reqs[0]["to"].clone(), reqs[0]["release"].clone()), (json!("anna"), json!("bertil"), json!(true)));
    let r = value(bertil.call("honorRelease", &[reqs[0]["id"].clone()]));
    assert_eq!(r, json!({ "result": "released", "path": "plate.sldprt", "from": "anna" }));
    assert_eq!(value(anna.call("board", &[]))["requests"], json!([]));
    let files = value(anna.call("status", &[json!(true)]))["files"].clone();
    assert_eq!(files.as_array().unwrap().iter().find(|f| f["path"] == "plate.sldprt").unwrap()["lockState"], "available");

    // Without the refusal, the forced unlock simply works.
    gh.cmd(json!({ "cmd": "lfs-fail" }));
    value(bertil.call("checkout", &[json!(["plate.sldprt"]), Value::Null]));
    assert_eq!(value(anna.call("forceUnlock", &[json!("plate.sldprt")])), json!({ "requested": false }));
}

#[test]
fn google_sign_in_and_switching_a_vault_to_drive_and_back() {
    minivault_core::drive::set_agent_program(std::path::PathBuf::from(env!("CARGO_BIN_EXE_minivault-drive-agent")));
    let mut gh = FakeGitHub::start();
    let ud = TempDir::new("mv2-ud");
    let parent = TempDir::new("mv2-parent");
    let src = TempDir::new("mv2-src");
    let a = app(&gh, &ud);
    sign_in(&mut gh, &a, "anna", true);
    value(a.call("createRepo", &[Value::Null, json!("cad")]));
    value(a.call("setupVault", &[json!("anna"), json!("cad"), json!(parent.path()), json!(false), json!(false)]));
    std::fs::write(src.path().join("plate.sldprt"), vec![7u8; 50_000]).unwrap();
    let added = value(a.call("addFiles", &[json!([src.path().join("plate.sldprt")]), json!("Parts")]));
    assert_eq!(value(a.call("checkin", &[added, json!("First")]))["status"], "done");

    let s = value(a.call("googleStatus", &[]));
    assert_eq!((s["configured"].clone(), s["account"].clone(), s["storage"].clone()), (json!(true), Value::Null, json!("github-lfs")));
    assert_eq!(error_key(&a.call("switchToDrive", &[])), "err.driveNotSignedIn");

    let start = value(a.call("startGoogleSignIn", &[]));
    gh.approve_google(start["userCode"].as_str().unwrap(), "anna");
    assert_eq!(value(a.call("waitGoogleSignIn", &[]))["email"], "anna@example.com");
    let saved = std::fs::read_to_string(minivault_core::google_store::access_token_file(ud.path())).unwrap();
    assert!(saved.contains("gtok-anna"), "the agent reads the token from this file");

    let r = value(a.call("switchToDrive", &[]));
    assert_eq!((r["uploaded"].clone(), r["skipped"].clone()), (json!(1), json!(0)), "{r}");
    assert_eq!(a.call("driveProgress", &[]), json!({ "running": false, "done": 1, "total": 1 }));
    let b = value(a.call("board", &[]));
    assert_eq!((b["storage"]["kind"].clone(), b["storage"]["folderId"].clone(), b["storage"]["setBy"].clone()), (json!("google-drive"), r["folderId"].clone(), json!("anna")));
    let s = value(a.call("googleStatus", &[]));
    assert_eq!(s["storage"], "google-drive");
    assert!(s["quota"]["usage"].as_u64().unwrap() >= 50_000, "{s}");
    assert_eq!(error_key(&a.call("switchToDrive", &[])), "err.driveAlready");
    assert_eq!(error_key(&a.call("shareDriveFolder", &[json!("not an address")])), "err.invalidEmail");
    assert_eq!(value(a.call("shareDriveFolder", &[json!("bertil@example.com")])), Value::Null);
    assert_eq!(value(a.call("openDriveFolder", &[])), Value::Null);

    // A new version now goes to Drive through the agent.
    let dir = parent.path().join("cad");
    value(a.call("checkout", &[json!(["Parts/plate.sldprt"])]));
    std::fs::write(dir.join("Parts/plate.sldprt"), vec![9u8; 60_000]).unwrap();
    assert_eq!(value(a.call("checkin", &[json!(["Parts/plate.sldprt"]), json!("Second")]))["status"], "done");

    let r = value(a.call("switchToGitHub", &[]));
    assert_eq!(r, json!({ "objects": 2 }));
    assert_eq!(value(a.call("board", &[]))["storage"]["kind"], "github-lfs");
    assert_eq!(value(a.call("googleStatus", &[]))["storage"], "github-lfs");
    assert_eq!(error_key(&a.call("switchToGitHub", &[])), "err.driveNotUsed");

    a.call("googleSignOut", &[]);
    assert_eq!(value(a.call("googleStatus", &[]))["account"], Value::Null);
    assert!(!minivault_core::google_store::access_token_file(ud.path()).exists());
}
