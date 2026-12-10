//! Ported from test/git.test.ts, plus checks that the bundled Git runs with 1.x's settings.
mod support;

use minivault_core::git::*;
use std::time::Duration;
use support::TempDir;

fn res(code: i32, stderr: &str) -> RunResult {
    RunResult { exit_code: code, stdout: String::new(), stderr: stderr.into() }
}

#[test]
fn a_fetch_that_only_lost_a_ref_lock_race_is_run_again() {
    let lost = "error: cannot lock ref 'refs/remotes/origin/minivault-notes': is at 1255eb1 but expected a977daa\n ! a977daa..1255eb1  minivault-notes -> origin/minivault-notes  (unable to update local ref)";
    assert!(ref_lock_race().is_match(lost));
    assert!(!ref_lock_race().is_match("fatal: unable to access: Could not resolve host: github.com"));
    let mut calls = 0;
    let r = retry_ref_race(|| {
        calls += 1;
        Ok(if calls < 2 { res(1, lost) } else { res(0, "") })
    })
    .unwrap();
    assert_eq!(r.exit_code, 0);
    assert_eq!(calls, 2);
    // Other failures are returned at once.
    calls = 0;
    let other = retry_ref_race(|| {
        calls += 1;
        Ok(res(128, "fatal: no network"))
    })
    .unwrap();
    assert_eq!(other.exit_code, 128);
    assert_eq!(calls, 1);
}

#[test]
fn short_network_hiccups_when_locking_are_worth_a_new_try() {
    let refused = "Locking 16100-2z_03.SLDPRT failed: Post \"https://github.com/o/r.git/info/lfs/locks\": http2: Transport: cannot retry err [stream error: stream ID 1; REFUSED_STREAM; received from peer] after Request.Body was written; define Request.GetBody to avoid this error";
    assert!(is_transient_error(refused));
    assert!(looks_like_network_error(refused));
    assert!(is_transient_error("Locking a.sldprt failed: Post \"http://127.0.0.1/locks\": EOF"));
    assert!(!is_transient_error("Locking a.sldprt failed: Lock exists"));
    assert!(!is_transient_error("Unable to unlock: lock is owned by someone else"));
    let mut calls = 0;
    let r = retry_transient(
        || {
            calls += 1;
            Ok(if calls < 3 { res(2, refused) } else { res(0, "") })
        },
        3,
        Duration::from_millis(1),
    )
    .unwrap();
    assert_eq!((r.exit_code, calls), (0, 3));
}

#[test]
fn the_bundled_git_runs_with_minivaults_settings() {
    let dir = TempDir::new("mv2-git");
    let global = dir.path().join("gitconfig");
    std::fs::write(&global, "").unwrap();
    let ctx = GitContext {
        auth: Some(GitAuth { token: "tok-anna".into(), url_prefix: "http://127.0.0.1:1/".into() }),
        identity: Some(GitIdentity { name: "Anna Andersson".into(), email: "1+anna@users.noreply.github.com".into() }),
        global_config_path: Some(global),
    };
    let o = RunOptions::default();
    git(&["init", "-q", "work"], dir.path(), &ctx, &o).unwrap();
    let work = dir.path().join("work");
    let get = |key: &str| git(&["config", "--get", key], &work, &ctx, &o).unwrap().stdout.trim().to_string();
    assert_eq!(get("core.autocrlf"), "false");
    assert_eq!(get("core.quotepath"), "false");
    assert_eq!(get("user.name"), "Anna Andersson");
    assert_eq!(get("user.email"), "1+anna@users.noreply.github.com");
    // x-access-token:tok-anna, in Base64
    assert_eq!(get("http.http://127.0.0.1:1/.extraHeader"), "Authorization: Basic eC1hY2Nlc3MtdG9rZW46dG9rLWFubmE=");
    assert_eq!(git(&["symbolic-ref", "HEAD"], &work, &ctx, &o).unwrap().stdout.trim(), "refs/heads/main");
    // Git LFS is part of the bundle.
    assert!(git(&["lfs", "version"], &work, &ctx, &o).unwrap().stdout.starts_with("git-lfs/"));

    // Standard input, and a failing command.
    std::fs::write(work.join("a.txt"), "hello\n").unwrap();
    let hash = git(&["hash-object", "--stdin"], &work, &ctx, &RunOptions { input: Some("hello\n".into()), ..Default::default() }).unwrap();
    assert_eq!(hash.stdout.trim(), "ce013625030ba8dba906f756967f9e9ca394464a");
    let e = git(&["checkout", "no-such-branch"], &work, &ctx, &o).unwrap_err();
    assert_ne!(e.exit_code, 0);
    assert!(e.to_string().starts_with("git checkout failed (exit "));
    let allowed = git(&["checkout", "no-such-branch"], &work, &ctx, &RunOptions { allow_fail: true, ..Default::default() }).unwrap();
    assert_ne!(allowed.exit_code, 0);
}
