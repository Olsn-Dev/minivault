//! Ported from test/github.test.ts, against the same fake GitHub.
mod support;

use minivault_core::github::*;
use minivault_core::token_keeper::{Freshness, TokenKeeper};
use serde_json::json;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use support::FakeGitHub;

fn client(gh: &FakeGitHub, client_id: &str) -> GitHubClient {
    GitHubClient::new(GitHubEndpoints { web_url: gh.url.clone(), api_url: gh.url.clone(), client_id: client_id.into() })
}

fn no_sleep() -> impl FnMut(Duration) -> Result<(), GitHubError> {
    |_| Ok(())
}

fn code_is(e: &GitHubError, code: GitHubErrorCode) -> bool {
    e.code == code
}

fn sign_in(gh: &mut FakeGitHub, c: &GitHubClient, login: &str) -> TokenSet {
    let code = c.request_device_code().unwrap();
    gh.approve(&code.user_code, login);
    c.poll_for_token(&code, &mut no_sleep()).unwrap()
}

#[test]
fn device_flow_waits_for_approval_handles_slow_down_and_returns_an_expiring_token() {
    let mut gh = FakeGitHub::start();
    let c = client(&gh, "fake-client-id");
    let code = c.request_device_code().unwrap();
    assert!(code.user_code.starts_with("ABCD-") && code.user_code[5..].chars().all(|ch| ch.is_ascii_digit()));
    assert!(code.verification_uri.ends_with("/login/device"));
    gh.cmd(json!({ "cmd": "set", "slowDownOnce": true }));
    let mut polls = 0;
    let user_code = code.user_code.clone();
    let got = {
        let gh = &mut gh;
        let mut sleep = |_: Duration| {
            polls += 1;
            if polls == 3 {
                gh.approve(&user_code, "anna");
            }
            Ok(())
        };
        c.poll_for_token(&code, &mut sleep).unwrap()
    };
    let now = minivault_core::now_ms();
    assert_eq!(got.token, "tok-anna");
    assert!(got.refresh_token.is_some());
    let exp = got.expires_at.unwrap();
    assert!(exp > now + 7 * 3_600_000 && exp <= now + 8 * 3_600_000);
    assert!(got.refresh_expires_at.unwrap() > exp);
    assert!(polls >= 3);
    let user = c.get_user(&got.token).unwrap();
    assert_eq!(user.login, "anna");
    assert_eq!(user.name.as_deref(), Some("Anna Andersson"));
    assert_eq!(noreply_email(user.id, &user.login), "1+anna@users.noreply.github.com");
}

#[test]
fn refresh_gives_a_new_token_without_a_client_secret_and_a_used_refresh_token_is_refused() {
    let mut gh = FakeGitHub::start();
    let c = client(&gh, "fake-client-id");
    let first = sign_in(&mut gh, &c, "bertil");
    let next = c.refresh(first.refresh_token.as_deref().unwrap()).unwrap();
    assert_eq!(next.token, "tok-bertil");
    assert_ne!(next.refresh_token, first.refresh_token);
    let e = c.refresh(first.refresh_token.as_deref().unwrap()).unwrap_err();
    assert!(code_is(&e, GitHubErrorCode::Unauthorized));
}

#[test]
fn device_flow_denied_and_cancelled() {
    let mut gh = FakeGitHub::start();
    let c = client(&gh, "fake-client-id");
    let code = c.request_device_code().unwrap();
    gh.cmd(json!({ "cmd": "deny", "userCode": code.user_code }));
    assert!(code_is(&c.poll_for_token(&code, &mut no_sleep()).unwrap_err(), GitHubErrorCode::Denied));

    let code2 = c.request_device_code().unwrap();
    let mut cancelled = |_: Duration| Err(GitHubError::new(GitHubErrorCode::Aborted, "cancelled"));
    let e = c.poll_for_token(&code2, &mut cancelled).unwrap_err();
    assert_eq!(e.message, "cancelled");
}

#[test]
fn unknown_client_id_is_reported_as_not_configured() {
    let gh = FakeGitHub::start();
    assert!(code_is(&client(&gh, "wrong").request_device_code().unwrap_err(), GitHubErrorCode::NotConfigured));
    assert!(code_is(&client(&gh, "").request_device_code().unwrap_err(), GitHubErrorCode::NotConfigured));
}

#[test]
fn bad_token_is_reported_as_unauthorized() {
    let gh = FakeGitHub::start();
    assert!(code_is(&client(&gh, "fake-client-id").get_user("nope").unwrap_err(), GitHubErrorCode::Unauthorized));
}

#[test]
fn create_and_list_private_repositories_personal_and_in_an_organization() {
    let mut gh = FakeGitHub::start();
    let c = client(&gh, "fake-client-id");
    let r = c.create_repo("tok-anna", None, "cad-vault", "CAD files").unwrap();
    assert_eq!(r.full_name, "anna/cad-vault");
    assert!(r.private);
    assert!(gh.dir.path().join("repos/anna/cad-vault.git/HEAD").exists());
    assert!(code_is(&c.create_repo("tok-anna", None, "cad-vault", "").unwrap_err(), GitHubErrorCode::NameTaken));

    let o = c.create_repo("tok-anna", Some("team"), "car-2027", "").unwrap();
    assert_eq!(o.full_name, "team/car-2027");
    assert!(o.owner_is_org);
    let mut names: Vec<String> = c.list_repos("tok-bertil").unwrap().into_iter().map(|x| x.full_name).collect();
    names.sort();
    assert_eq!(names, ["anna/cad-vault", "team/car-2027"]);
    assert_eq!(c.list_orgs("tok-anna").unwrap().into_iter().map(|x| x.login).collect::<Vec<_>>(), ["team"]);

    // Only repositories MiniVault was given are listed.
    gh.cmd(json!({ "cmd": "hide", "repo": "anna/cad-vault" }));
    gh.cmd(json!({ "cmd": "uninstall", "account": "team" }));
    assert!(c.list_repos("tok-bertil").unwrap().is_empty());
    assert!(c.list_orgs("tok-anna").unwrap().is_empty(), "an organization without MiniVault is not offered");
    assert!(code_is(&c.create_repo("tok-anna", Some("team"), "car-2028", "").unwrap_err(), GitHubErrorCode::Forbidden));
    gh.cmd(json!({ "cmd": "reset" }));

    assert_eq!(c.install_url("minivault-plm"), format!("{}/apps/minivault-plm/installations/new", gh.url));
    assert_eq!(c.get_display_name("tok-anna", "bertil"), "Bertil Berg");
    assert_eq!(c.get_display_name("tok-anna", "nobody"), "nobody");
}

#[test]
fn repository_name_validation() {
    assert!(is_valid_repo_name("cad-vault_2027.v1"));
    assert!(!is_valid_repo_name("with space"));
    assert!(!is_valid_repo_name("åäö"));
    assert!(!is_valid_repo_name(""));
    assert!(!is_valid_repo_name(".."));
}

#[test]
fn team_invite_list_withdraw_and_remove_and_protect_released_revisions() {
    let mut gh = FakeGitHub::start();
    let c = client(&gh, "fake-client-id");
    c.create_repo("tok-anna", None, "team-vault", "").unwrap();
    let team = c.team("tok-anna", "anna", "team-vault").unwrap();
    assert!(team.is_admin);
    assert_eq!(team.members, [TeamMember { login: "anna".into(), role: TeamRole::Admin }]);
    assert_eq!(team.revisions_protected, Some(false));

    assert_eq!(c.invite("tok-anna", "anna", "team-vault", "bertil", false).unwrap(), "invited");
    let team = c.team("tok-anna", "anna", "team-vault").unwrap();
    assert_eq!(team.invitations.iter().map(|i| (i.login.as_str(), i.role)).collect::<Vec<_>>(), [("bertil", TeamRole::Read)]);
    assert!(code_is(&c.invite("tok-anna", "anna", "team-vault", "nobody", true).unwrap_err(), GitHubErrorCode::NotFound));
    assert_eq!(c.invite("tok-anna", "anna", "team-vault", "anna", true).unwrap(), "member", "the owner already has access");
    c.cancel_invitation("tok-anna", "anna", "team-vault", team.invitations[0].id).unwrap();
    assert!(c.team("tok-anna", "anna", "team-vault").unwrap().invitations.is_empty());

    // Someone without admin rights sees the members but cannot change anything.
    let as_bertil = c.team("tok-bertil", "anna", "team-vault").unwrap();
    assert!(!as_bertil.is_admin);
    assert_eq!(as_bertil.revisions_protected, None);

    c.protect_revisions("tok-anna", "anna", "team-vault").unwrap();
    c.protect_revisions("tok-anna", "anna", "team-vault").unwrap(); // a second time changes nothing
    assert_eq!(c.team("tok-anna", "anna", "team-vault").unwrap().revisions_protected, Some(true));

    // A private repository on GitHub Free has no rulesets.
    gh.cmd(json!({ "cmd": "set", "rulesetsNeedPlan": true }));
    c.create_repo("tok-anna", None, "free-vault", "").unwrap();
    let free = c.team("tok-anna", "anna", "free-vault").unwrap();
    assert_eq!(free.revisions_protected, None);
    assert!(free.plan_required);
    assert!(code_is(&c.protect_revisions("tok-anna", "anna", "free-vault").unwrap_err(), GitHubErrorCode::PlanRequired));

    // What the UI gets (TeamInfo in src/core/github.ts).
    let v = serde_json::to_value(&free).unwrap();
    assert_eq!(v, json!({ "isAdmin": true, "members": [{ "login": "anna", "role": "admin" }], "invitations": [], "revisionsProtected": null, "planRequired": true }));
}

#[test]
fn token_keeper_renews_shortly_before_expiry_once_and_signs_out_when_the_refresh_token_is_gone() {
    let mut gh = FakeGitHub::start();
    let c = client(&gh, "fake-client-id");
    let first = sign_in(&mut gh, &c, "anna");
    let now = Arc::new(AtomicI64::new(minivault_core::now_ms()));
    let clock = now.clone();
    let keeper = Arc::new(TokenKeeper::with_clock(c, Box::new(move || clock.load(Ordering::SeqCst))));
    keeper.set(Some(first.clone()));

    assert_eq!(keeper.ensure_fresh(), Freshness::Unchanged, "a fresh token is left alone");

    now.store(first.expires_at.unwrap() - 5 * 60_000, Ordering::SeqCst); // five minutes left
    let handles: Vec<_> = (0..3).map(|_| {
        let k = keeper.clone();
        std::thread::spawn(move || k.ensure_fresh())
    }).collect();
    let results: Vec<Freshness> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    let renewed: Vec<&TokenSet> = results.iter().filter_map(|r| if let Freshness::Renewed(t) = r { Some(t) } else { None }).collect();
    assert_eq!(renewed.len(), 1, "three callers, one renewal");
    assert_ne!(renewed[0].refresh_token, first.refresh_token);
    assert_eq!(keeper.tokens().as_ref(), Some(renewed[0]));

    // The refresh token was revoked on GitHub (the app was removed): sign in again.
    let mut t = keeper.tokens().unwrap();
    t.refresh_token = Some("ghr-revoked".into());
    t.expires_at = Some(now.load(Ordering::SeqCst));
    keeper.set(Some(t));
    assert_eq!(keeper.ensure_fresh(), Freshness::SignedOut);
    assert_eq!(keeper.tokens(), None);
}
