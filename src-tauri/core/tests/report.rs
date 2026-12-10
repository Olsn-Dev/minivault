//! Links, redacting, error reports and the message dictionaries must be what 1.x gives (its
//! functions run in node); diagnostics must hold no secrets.
mod support;

use minivault_core::api::{App, NoHost};
use minivault_core::config::load_endpoints;
use minivault_core::i18n::{parse_dictionary, t};
use minivault_core::report::{issue_url, make_link, parse_link, redact, scrub};
use serde_json::{json, Map, Value};
use support::{repo_root, FakeGitHub, TempDir};

fn node(code: &str, input: &Value) -> Value {
    let o = std::process::Command::new("node").args(["--input-type=module", "-e", code, &input.to_string()]).current_dir(repo_root()).output().unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    serde_json::from_slice(&o.stdout).unwrap()
}

#[test]
fn links_redacting_and_reports_are_what_1x_gives() {
    let texts = [
        "fatal: https://x-access-token:ghs_abcdefgh12345@github.com/a/b.git failed",
        "Authorization: Bearer ghu_secret12345678 and token abc123, Basic dXNlcjpwdw==",
        r#"{"access_token":"ya29.a0AfH6-x_y","refresh_token":"1//0gabcdefghijklmnopqrstuvwxyz","client_secret":"GOCSPX-abc_DEF-1"}"#,
        "password=hunter2&user=x token: Bearer abc tok-anna-1 github_pat_ABCDEFGH_12345678",
        "authorization: token [hidden] and Token   spaced  ",
        r"C:\Users\Anna Svensson\Desktop\vault and /Users/anna/cad/ÅÄÖ and /home/bob/x",
        "Error in team/car-2027: TEAM car-2027 Team",
        "ok text with no secrets 😀 ünïcode",
    ];
    let links = [
        "minivault://open?vault=team/car-2027&file=Parts%2Frear%20bracket%20%C3%85%C3%84%C3%96.sldprt",
        "MINIVAULT://open?file=a+b.txt&vault=anna/x#frag",
        "minivault://open?vault=bad name/x&file=a",
        "minivault://open?vault=team&file=a",
        "https://open?vault=a/b&file=c",
        "minivault://open?vault=a/b&file=",
        "minivault://open?vault=a/b/c&file=%zz%41",
        "not a url",
    ];
    let files = ["Parts/rear bracket ÅÄÖ.sldprt", "a&b=c?d#e+f %.txt", "😀/x'(y)*!~.sldprt"];
    let errors = [None, Some("err.uploadFailed: failed at https://u:p@h/x in C:\\Users\\anna\\v for team/car\nsecond line"), Some(&*"x".repeat(4000)), Some("😀".repeat(1600).leak() as &str)];
    let code = r#"
const { redact } = await import('./src/core/redact.ts');
const { scrub, issueUrl, osLabel } = await import('./src/core/report.ts');
const { makeLink, parseLink } = await import('./src/shared/link.ts');
const i = JSON.parse(process.argv[1]);
process.stdout.write(JSON.stringify({
  redact: i.texts.map((t) => redact(t)),
  scrub: i.texts.map((t) => scrub(t, ['team', 'car-2027', 'x'])),
  links: i.links.map((l) => parseLink(l)),
  made: i.files.map((f) => makeLink({ owner: 'team', repo: 'car-2027', file: f })),
  urls: [
    ...i.errors.map((e) => issueUrl({ kind: 'bug', version: '2.0.0', platform: 'win32', release: '10.0.22631', error: e ?? undefined, hide: ['team', 'car'] })),
    issueUrl({ kind: 'idea', version: '2.0.0', platform: 'darwin', release: '25.1.0' }),
    issueUrl({ kind: 'bug', version: '2.0.0', platform: 'win32', release: '10.0.19045' }),
    issueUrl({ kind: 'bug', version: '2.0.0', platform: 'darwin', release: '25.1.0' }),
  ],
}));
"#;
    let want = node(code, &json!({ "texts": texts, "links": links, "files": files, "errors": errors }));
    let hide: Vec<String> = ["team", "car-2027", "x"].iter().map(|s| s.to_string()).collect();
    for (i, t) in texts.iter().enumerate() {
        assert_eq!(json!(redact(t)), want["redact"][i], "redact {t}");
        assert_eq!(json!(scrub(t, &hide)), want["scrub"][i], "scrub {t}");
    }
    for (i, l) in links.iter().enumerate() {
        let got = parse_link(l).map_or(Value::Null, |(o, r, f)| json!({ "owner": o, "repo": r, "file": f }));
        assert_eq!(got, want["links"][i], "parse {l}");
    }
    for (i, f) in files.iter().enumerate() {
        assert_eq!(json!(make_link("team", "car-2027", f)), want["made"][i]);
        assert_eq!(parse_link(&make_link("team", "car-2027", f)).unwrap().2, *f, "round trip");
    }
    let hide2 = vec!["team".to_string(), "car".to_string()];
    let mut urls: Vec<String> = errors.iter().map(|e| issue_url("bug", "2.0.0", "win32", "10.0.22631", *e, &hide2)).collect();
    urls.push(issue_url("idea", "2.0.0", "darwin", "25.1.0", None, &[]));
    urls.push(issue_url("bug", "2.0.0", "win32", "10.0.19045", None, &[]));
    urls.push(issue_url("bug", "2.0.0", "darwin", "25.1.0", None, &[]));
    for (i, u) in urls.iter().enumerate() {
        assert_eq!(json!(u), want["urls"][i], "issue url {i}");
    }
}

#[test]
fn the_dictionaries_are_the_ones_1x_loads() {
    let want = node(
        "const { en } = await import('./src/i18n/en.ts'); const { sv } = await import('./src/i18n/sv.ts'); process.stdout.write(JSON.stringify({ en, sv }));",
        &json!(null),
    );
    for (lang, file) in [("en", "en.ts"), ("sv", "sv.ts")] {
        let text = std::fs::read_to_string(repo_root().join("src/i18n").join(file)).unwrap();
        let got: Map<String, Value> = parse_dictionary(&text).into_iter().map(|(k, v)| (k, json!(v))).collect();
        assert_eq!(Value::Object(got), want[lang], "{lang}");
    }
    let mut p = Map::new();
    p.insert("details".into(), json!("boom"));
    assert!(t("en", "err.uploadFailed", &p).contains("boom"));
    assert_eq!(t("en", "no.such.key", &p), "no.such.key");
}

#[test]
fn diagnostics_list_the_state_and_recent_errors_without_secrets() {
    let gh = FakeGitHub::start();
    let ud = TempDir::new("mv2-ud");
    let a = App::new(load_endpoints(|k| gh.env(k)), ud.path().to_path_buf(), "2.0.0-dev.1", Box::new(NoHost));
    let d = a.diagnostics_text();
    assert!(d.starts_with("MiniVault 2.0.0-dev.1\nSystem: "), "{d}");
    assert!(d.contains("Signed in to GitHub: no\nVault: none open\nSigned in to Google: no\nNotifications: not chosen\nPresence: not chosen, last shared: never"), "{d}");
    // An error with a token in it is remembered, without the token.
    let r = a.call("openVault", &[json!({ "dir": "/nonexistent tok-anna-secret", "owner": "a", "repo": "b" })]);
    assert_eq!(r["ok"], json!(false));
    let d = a.call("diagnostics", &[]);
    let d = d.as_str().unwrap();
    assert!(d.contains("Recent errors (newest first):\n  20"), "{d}");
    assert!(!d.contains("tok-anna-secret"), "{d}");
    assert!(a.handle_link("minivault://open?vault=team/x&file=a%20b.txt"));
    assert_eq!(a.call("takeLink", &[]), json!({ "owner": "team", "repo": "x", "file": "a b.txt" }));
    assert_eq!(a.call("takeLink", &[]), Value::Null, "taken once");
}
