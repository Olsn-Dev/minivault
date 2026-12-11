//! The files in the userData folder must be byte for byte what 1.x writes and reads, so going
//! back and forth between 1.x and v2 works. The expected text is made by Node's JSON.stringify,
//! exactly as 1.x makes it (settings.ts, token-store.ts, google-store.ts).
mod support;

use minivault_core::github::TokenSet;
use minivault_core::{google_store, paths, settings, token_store};
use serde_json::{json, Value};
use std::process::Command;
use support::TempDir;

/// `JSON.stringify(value, null, indent)` in Node.
fn js_stringify(v: &Value, indent: u32) -> String {
    let out = Command::new("node")
        .args(["-e", &format!("process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]), null, {indent}))"), &v.to_string()])
        .output()
        .unwrap();
    String::from_utf8(out.stdout).unwrap()
}

#[test]
fn settings_written_by_1x_are_read_and_written_back_the_same_way() {
    let dir = TempDir::new("mv2-settings");
    // A file as 1.2.8 writes it, with a key a later 1.x might add.
    let stored = json!({
        "language": "sv",
        "vaults": [{ "dir": "/tmp/a", "owner": "anna", "repo": "cad" }, { "owner": "no-dir" }, { "dir": "/tmp/b", "owner": "team", "repo": "car" }],
        "lastVault": "/tmp/a",
        "theme": "dark",
        "tutorialSeen": true,
        "writeProperties": false,
        "notifications": true,
        "presence": "activity",
        "away": false,
        "betaUpdates": true,
        "futureSetting": { "x": 1 },
    });
    std::fs::write(settings::file(dir.path()), js_stringify(&stored, 2)).unwrap();
    let s = settings::load(dir.path(), || panic!("the language is stored; the system is not asked"));
    assert_eq!(s.language, "sv");
    assert_eq!(s.vaults.len(), 2, "a vault without a folder is dropped, as in 1.x");
    assert_eq!(s.theme, "dark");
    assert_eq!(s.presence.as_deref(), Some("activity"));
    assert_eq!(s.presence_before, None);
    assert!(s.beta_updates);

    settings::save(dir.path(), &s).unwrap();
    let written = std::fs::read_to_string(settings::file(dir.path())).unwrap();
    let mut expected = stored.clone();
    expected["vaults"] = json!([stored["vaults"][0], stored["vaults"][2]]);
    // 1.x puts the keys in this order; the unknown key is kept, at the end.
    let ordered = json!({
        "language": "sv", "vaults": expected["vaults"], "lastVault": "/tmp/a", "theme": "dark", "tutorialSeen": true,
        "writeProperties": false, "notifications": true, "presence": "activity", "away": false, "betaUpdates": true, "futureSetting": { "x": 1 },
    });
    assert_eq!(written, js_stringify(&ordered, 2));
    assert!(!dir.path().join("settings.json.tmp").exists());
}

#[test]
fn settings_defaults_and_bad_values_as_in_1x() {
    let dir = TempDir::new("mv2-settings");
    let s = settings::load(dir.path(), || Some("sv-SE".into()));
    assert_eq!((s.language.as_str(), s.theme.as_str(), s.tutorial_seen, s.away), ("sv", "system", false, false));
    assert_eq!(settings::load(dir.path(), || Some("en-US".into())).language, "en");
    assert_eq!(settings::load(dir.path(), || None).language, "en");

    std::fs::write(settings::file(dir.path()), r#"{"language":"de","theme":"blue","presence":"everyone","tutorialSeen":"yes","vaults":"x"}"#).unwrap();
    let s = settings::load(dir.path(), || Some("sv".into()));
    assert_eq!((s.language.as_str(), s.theme.as_str(), s.presence.clone(), s.tutorial_seen), ("sv", "system", None, false));
    assert!(s.vaults.is_empty());

    std::fs::write(settings::file(dir.path()), "not json").unwrap();
    assert_eq!(settings::load(dir.path(), || None).theme, "system");
    // Unset choices are left out of the file, as `undefined` is in 1.x; betaUpdates is always written (1.2.8).
    settings::save(dir.path(), &settings::load(dir.path(), || None)).unwrap();
    let v: Value = serde_json::from_str(&std::fs::read_to_string(settings::file(dir.path())).unwrap()).unwrap();
    assert_eq!(v, json!({ "language": "en", "vaults": [], "theme": "system", "tutorialSeen": false, "writeProperties": false, "away": false, "betaUpdates": false }));
}

fn tokens() -> TokenSet {
    TokenSet { token: "tok-anna".into(), refresh_token: Some("ghr-anna-1".into()), expires_at: Some(1_765_400_000_123), refresh_expires_at: Some(1_781_000_000_456) }
}

#[test]
fn session_json_is_the_same_file_as_in_1x() {
    let dir = TempDir::new("mv2-session");
    let d = dir.path();
    token_store::save_session(d, &tokens(), true).unwrap();
    let text = std::fs::read_to_string(token_store::file(d)).unwrap();
    let expected = json!({ "kind": "github-app", "token": "tok-anna", "refreshToken": "ghr-anna-1", "expiresAt": 1_765_400_000_123i64, "refreshExpiresAt": 1_781_000_000_456i64 });
    assert_eq!(text, js_stringify(&expected, 0));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(token_store::file(d)).unwrap().permissions().mode() & 0o777, 0o600);
    }
    assert_eq!(token_store::load_session(d), token_store::StoredSession::Session(tokens()));

    // Without "Remember me" nothing is kept.
    token_store::save_session(d, &tokens(), false).unwrap();
    assert!(!token_store::file(d).exists());
    assert_eq!(token_store::load_session(d), token_store::StoredSession::None);

    // A token without expiry (no refresh token) leaves those fields out.
    let plain = TokenSet { token: "t".into(), refresh_token: None, expires_at: None, refresh_expires_at: None };
    token_store::save_session(d, &plain, true).unwrap();
    assert_eq!(std::fs::read_to_string(token_store::file(d)).unwrap(), r#"{"kind":"github-app","token":"t"}"#);
}

#[test]
fn old_sign_ins_and_files_of_earlier_versions_are_removed() {
    let dir = TempDir::new("mv2-session");
    let d = dir.path();
    std::fs::write(d.join("token.bin"), "x").unwrap();
    std::fs::write(d.join("token.dev.txt"), "x").unwrap();
    std::fs::write(token_store::file(d), r#"{"token":"gho_old"}"#).unwrap();
    assert_eq!(token_store::load_session(d), token_store::StoredSession::OldSignIn);
    assert!(!token_store::file(d).exists());
    assert!(!d.join("token.bin").exists() && !d.join("token.dev.txt").exists());
    std::fs::write(token_store::file(d), r#"{"kind":"github-app","token":""}"#).unwrap();
    assert_eq!(token_store::load_session(d), token_store::StoredSession::None);
    std::fs::write(token_store::file(d), r#"{"kind":"github-app","token":"t","expiresAt":12.7}"#).unwrap();
    let token_store::StoredSession::Session(t) = token_store::load_session(d) else { panic!() };
    assert_eq!(t.expires_at, Some(12));
}

#[test]
fn google_session_files_are_the_same_as_in_1x() {
    let dir = TempDir::new("mv2-google");
    let d = dir.path();
    let t = TokenSet { token: "ya29.x".into(), refresh_token: Some("1//r".into()), expires_at: Some(1_765_400_000_000), refresh_expires_at: None };
    google_store::save_google_session(d, &t, true).unwrap();
    assert_eq!(
        std::fs::read_to_string(d.join("google-session.json")).unwrap(),
        js_stringify(&json!({ "token": "ya29.x", "refreshToken": "1//r", "expiresAt": 1_765_400_000_000i64 }), 0)
    );
    assert_eq!(
        std::fs::read_to_string(google_store::access_token_file(d)).unwrap(),
        js_stringify(&json!({ "accessToken": "ya29.x", "expiresAt": 1_765_400_000_000i64 }), 0)
    );
    assert_eq!(google_store::load_google_session(d), Some(t.clone()));
    google_store::delete_google_session(d, true);
    assert!(d.join("google-session.json").exists() && !google_store::access_token_file(d).exists());
    google_store::save_google_session(d, &t, false).unwrap();
    assert!(!d.join("google-session.json").exists() && google_store::access_token_file(d).exists());
    assert_eq!(google_store::load_google_session(d), None);
}

#[test]
fn a_development_build_never_uses_the_installed_minivaults_folder() {
    let app_data = TempDir::new("mv2-appdata");
    let a = app_data.path();
    assert_eq!(paths::user_data_dir(None, a).unwrap(), a.join("MiniVault v2 dev"));
    assert_eq!(paths::user_data_dir(Some(""), a).unwrap(), a.join("MiniVault v2 dev"));
    assert_eq!(paths::user_data_dir(Some("/tmp/x"), a).unwrap(), std::path::PathBuf::from("/tmp/x"));
    assert!(paths::user_data_dir(Some(&a.join("MiniVault").to_string_lossy()), a).is_err());
    assert!(paths::user_data_dir(Some(&a.join("x/../MiniVault").to_string_lossy()), a).is_err());
    assert!(paths::user_data_dir(Some(&a.join("minivault").to_string_lossy()), a).is_err());
    // The real MiniVault (feature real-id) uses 1.x's own folder, as 1.x does.
    assert_eq!(paths::user_data_dir_for(None, a, true).unwrap(), a.join("MiniVault"));
    assert_eq!(paths::user_data_dir_for(Some("/tmp/x"), a, true).unwrap(), std::path::PathBuf::from("/tmp/x"));
    assert!(paths::user_data_dir_for(None, a, false).unwrap().ends_with("MiniVault v2 dev"));
    std::fs::create_dir_all(a.join("MiniVault")).unwrap();
    std::fs::create_dir_all(a.join("x")).unwrap();
    assert!(paths::user_data_dir(Some(&a.join("x/../MiniVault").to_string_lossy()), a).is_err());
}

#[test]
fn the_settings_folder_base_is_electrons_app_data() {
    // Electron's userData is <appData>/<productName>: the real build must land in the same folder.
    let home = dirs::home_dir().unwrap();
    if cfg!(target_os = "macos") {
        assert_eq!(paths::app_data_dir(), home.join("Library/Application Support"));
    } else if cfg!(windows) {
        assert_eq!(paths::app_data_dir(), std::path::PathBuf::from(std::env::var("APPDATA").unwrap()));
    }
}
