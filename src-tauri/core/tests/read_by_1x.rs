//! The way back: MiniVault 1.x must read everything v2 writes in the settings folder they share.
//! v2 writes the files with its own code, then 1.x's own readers (run by Node through
//! scripts/read-as-1x.ts) say what they see.
mod support;

use minivault_core::github::TokenSet;
use minivault_core::{google_store, local_data, settings, token_store};
use serde_json::{json, Value};
use std::path::Path;
use support::TempDir;

#[test]
fn everything_v2_writes_reads_the_same_in_1x() {
    let ud = TempDir::new("mv2-back");
    let mut s = settings::load(ud.path(), || Some("sv-SE".into()));
    s.vaults = vec![json!({ "dir": "/tmp/vault", "owner": "anna", "repo": "cad" })];
    s.last_vault = Some("/tmp/vault".into());
    s.theme = "dark".into();
    s.tutorial_seen = true;
    s.notifications = Some(false);
    s.presence = Some("online".into());
    s.away = true;
    s.presence_before = Some("activity".into());
    s.beta_updates = true;
    settings::save(ud.path(), &s).unwrap();
    let github = TokenSet { token: "ghu-anna".into(), refresh_token: Some("ghr-anna".into()), expires_at: Some(1_765_400_000_123), refresh_expires_at: Some(1_781_000_000_456) };
    token_store::save_session(ud.path(), &github, true).unwrap();
    let google = TokenSet { token: "ya29-anna".into(), refresh_token: Some("1//anna".into()), expires_at: Some(1_765_400_100_000), refresh_expires_at: None };
    google_store::save_google_session(ud.path(), &google, true).unwrap();
    local_data::keep(ud.path(), &json!({ "minivault.favorites": "[\"a.sldprt\"]" }), "2.0.0-beta.1").unwrap();

    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let out = match std::process::Command::new("node").arg(root.join("src-tauri/scripts/read-as-1x.ts")).arg(ud.path()).current_dir(&root).output() {
        Ok(o) => o,
        Err(e) => return eprintln!("skipped: Node is not available ({e})"),
    };
    assert!(out.status.success(), "1.x could not read the folder: {}", String::from_utf8_lossy(&out.stderr));
    let seen: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        seen["settings"],
        json!({ "language": "sv", "vaults": [{ "dir": "/tmp/vault", "owner": "anna", "repo": "cad" }], "lastVault": "/tmp/vault", "theme": "dark",
            "tutorialSeen": true, "writeProperties": false, "notifications": false, "presence": "online", "away": true, "presenceBefore": "activity", "betaUpdates": true })
    );
    assert_eq!(seen["session"], json!({ "kind": "session", "tokens": { "token": "ghu-anna", "refreshToken": "ghr-anna", "expiresAt": 1_765_400_000_123u64, "refreshExpiresAt": 1_781_000_000_456u64 } }));
    assert_eq!(seen["google"], json!({ "token": "ya29-anna", "refreshToken": "1//anna", "expiresAt": 1_765_400_100_000u64 }));
    // The sign-in stays private to the user, as 1.x keeps it.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for f in [token_store::file(ud.path()), ud.path().join("google-session.json")] {
            assert_eq!(std::fs::metadata(&f).unwrap().permissions().mode() & 0o777, 0o600, "{}", f.display());
        }
    }
}

/// A secret scrambled by scripts/scramble.mjs (as the release workflow does) is read back
/// exactly, and a broken blob gives nothing instead of garbage.
#[test]
fn google_secret_scrambled_by_the_release_script() {
    let blob = "=Q33REOSzXO9t/mf9mgN7aJyQrweMfCHgoXAAKQwgw+o.==gaQqbJmJ/e/6tlHjQsRX5yX5DtiewQfrQnCjl+Gfnh";
    assert_eq!(minivault_core::google::unscramble(blob).as_deref(), Some("GOCSPX-not-a-real-secret_åäö"));
    assert_eq!(minivault_core::google::unscramble("no-dot"), None);
    assert_eq!(minivault_core::google::unscramble(".abc"), None);
    // Development builds have nothing built in.
    assert_eq!(minivault_core::google::embedded_client_secret(), None);
}
