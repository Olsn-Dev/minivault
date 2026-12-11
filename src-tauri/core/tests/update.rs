//! The updater must read releases, notes and checksums as 1.x does (its functions run in node),
//! use 1.x's install scripts word for word, and refuse to install anything before v2 ships.
//! Releases come from a small local server, never from GitHub.
mod support;

use minivault_core::update::{self, CheckOptions, ReleaseAsset};
use minivault_core::updater::{install_target, Target, RELEASED};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::Path;
use support::{repo_root, TempDir};

/// Runs 1.x's src/core/update.ts functions on `input` and answers what they give.
fn ts(input: &Value) -> Value {
    let code = r#"
const m = await import('./src/core/update.ts');
const i = JSON.parse(process.argv[1]);
const out = {
  notes: i.notes.map((n) => m.parseNotes(n)),
  sums: i.sums.map((t) => [...m.parseChecksums(t)]),
  cmp: i.cmp.map(([a, b]) => Math.sign(m.compareVersions(a, b))),
  names: i.names.map(([v, p, a, inst]) => m.assetName(v, p, a, inst)),
  foreign: m.foreignEntries(i.installed, i.incoming),
  win: m.windowsInstallScript(),
  mac: m.macInstallScript(),
  setup: m.windowsSetupArgs(4242, 'C:/x/install.log'),
};
process.stdout.write(JSON.stringify(out));
"#;
    let o = std::process::Command::new("node").args(["--input-type=module", "-e", code, &input.to_string()]).current_dir(repo_root()).output().unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    serde_json::from_slice(&o.stdout).unwrap()
}

#[test]
fn notes_checksums_versions_and_scripts_are_what_1x_gives() {
    let input = json!({
        "notes": [
            "## What's new\n\n- **Bold** item with `code` and [a link](https://x)\n  continued here\n* star item\nPlain text\n<!-- hidden -->\n### Fixed\n- Ö-fix\r\n<!-- end of notes -->\n- never shown",
            "",
            "  - indented item\n    more\ntext after\n  not continued",
        ],
        "sums": [format!("{}  MiniVault-2.0.0-mac-arm64.zip\n{} *MiniVault-2.0.0-win-x64.zip\r\nnot a line\n{}  SHA256SUMS", "a".repeat(64), "B".repeat(64), "c".repeat(63))],
        "cmp": [["1.2.3", "1.2.2"], ["v1.10.0", "1.9.9"], ["2.0.0-dev.1", "2.0.0"], ["x", "1.0.0"], ["1.0.0", "1.0.1"]],
        "names": [["2.0.0", "darwin", "arm64", false], ["2.0.0", "win32", "x64", true], ["2.0.0", "darwin", "x64", true], ["2.0.0", "linux", "x64", false], ["2.0.0", "win32", "ia32", false]],
        "installed": ["MiniVault.exe", "resources", "Thumbs.db", "debug.log", "x.tmp", "My CAD.sldprt", "LOCALES"],
        "incoming": ["minivault.exe", "resources", "locales"],
    });
    let want = ts(&input);
    let names: Vec<Value> = input["names"].as_array().unwrap().iter().map(|n| json!(update::asset_name(n[0].as_str().unwrap(), n[1].as_str().unwrap(), n[2].as_str().unwrap(), n[3].as_bool().unwrap()))).collect();
    let strs = |v: &Value| v.as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_string()).collect::<Vec<_>>();
    let got = json!({
        "notes": input["notes"].as_array().unwrap().iter().map(|n| update::parse_notes(n.as_str().unwrap())).collect::<Vec<_>>(),
        "sums": input["sums"].as_array().unwrap().iter().map(|t| update::parse_checksums(t.as_str().unwrap()).into_iter().map(|(n, h)| json!([n, h])).collect::<Vec<_>>()).collect::<Vec<_>>(),
        "cmp": input["cmp"].as_array().unwrap().iter().map(|c| update::compare_versions(c[0].as_str().unwrap(), c[1].as_str().unwrap()).signum()).collect::<Vec<_>>(),
        "names": names,
        "foreign": update::foreign_entries(&strs(&input["installed"]), &strs(&input["incoming"])),
        "win": update::WINDOWS_INSTALL_SCRIPT,
        "mac": update::MAC_INSTALL_SCRIPT,
        "setup": update::windows_setup_args(4242, "C:/x/install.log"),
    });
    for k in ["notes", "sums", "cmp", "names", "foreign", "win", "mac", "setup"] {
        assert_eq!(got[k], want[k], "{k}");
    }
}

/// Serves `routes` (path -> (status, body)) on a local port until the test ends.
fn serve(routes: Vec<(String, u16, Vec<u8>)>) -> String {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let mut r = BufReader::new(s.try_clone().unwrap());
            let mut first = String::new();
            r.read_line(&mut first).unwrap();
            let mut auth = false;
            loop {
                let mut h = String::new();
                if r.read_line(&mut h).unwrap() == 0 || h == "\r\n" {
                    break;
                }
                auth |= h.to_lowercase().starts_with("authorization: bearer dead");
            }
            let path = first.split(' ').nth(1).unwrap_or("").to_string();
            let (status, body) = if auth { (401, b"{}".to_vec()) } else { routes.iter().find(|r| r.0 == path).map(|r| (r.1, r.2.clone())).unwrap_or((404, b"{}".to_vec())) };
            let mut s = s;
            let _ = write!(s, "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = s.write_all(&body);
        }
    });
    url
}

#[test]
fn a_newer_release_is_found_downloaded_and_verified() {
    let zip = b"pretend zip".to_vec();
    let sha: String = Sha256::digest(&zip).iter().map(|b| format!("{b:02x}")).collect();
    // Two servers: the release list needs the download server's address in its links.
    let mut routes = vec![("/dl/zip".to_string(), 200, zip.clone()), ("/dl/sums".to_string(), 200, format!("{sha}  MiniVault-1.3.0-mac-arm64.zip\n").into_bytes()), ("/dl/bad".to_string(), 200, b"tampered".to_vec())];
    let url = serve(routes.clone());
    let release = |tag: &str, draft: bool, pre: bool| {
        json!({ "tag_name": tag, "name": tag, "body": "## New\n- Thing", "html_url": format!("https://github.com/x/{tag}"), "published_at": "2026-12-01T00:00:00Z", "draft": draft, "prerelease": pre,
            "assets": [
                { "name": format!("MiniVault-{}-mac-arm64.zip", tag.trim_start_matches('v')), "browser_download_url": format!("{url}/dl/zip"), "size": 11 },
                { "name": "SHA256SUMS", "browser_download_url": format!("{url}/dl/sums"), "size": 90 },
            ] })
    };
    let list = json!([release("v1.2.0", false, false), release("v1.3.0", false, false), release("v1.4.0", true, false), release("v1.5.0-beta.1", false, true), release("v1.2.9", false, false), { "tag_name": "nightly", "draft": false, "prerelease": false, "assets": [] }]);
    routes.push(("/releases?per_page=30".into(), 200, list.to_string().into_bytes()));
    let url2 = serve(routes);
    let o = |current, token| CheckOptions { api_base: &url2, current, platform: "darwin", arch: "arm64", installer: false, beta: false, token };
    let plan = update::check_for_update(&o("1.2.5", Some("dead-token"))).unwrap().expect("1.3.0 is newer (a dead token is dropped)");
    assert_eq!(plan.latest.version, "1.3.0");
    assert_eq!(plan.newer.iter().map(|r| r.version.as_str()).collect::<Vec<_>>(), ["1.3.0", "1.2.9"], "no drafts or pre-releases, newest first");
    assert_eq!(plan.asset.as_ref().unwrap().name, "MiniVault-1.3.0-mac-arm64.zip");
    assert!(update::check_for_update(&o("1.3.0", None)).unwrap().is_none());
    assert!(update::check_for_update(&o("2.0.0", None)).unwrap().is_none(), "v2 sees no 1.x release as newer");
    // With beta versions chosen (1.2.8's setting): the pre-release too, newest first.
    let b = |current| CheckOptions { api_base: &url2, current, platform: "darwin", arch: "arm64", installer: false, beta: true, token: None };
    let plan_b = update::check_for_update(&b("1.2.5")).unwrap().unwrap();
    assert_eq!(plan_b.latest.version, "1.5.0-beta.1");
    assert_eq!(plan_b.asset.as_ref().unwrap().name, "MiniVault-1.5.0-beta.1-mac-arm64.zip");
    // A beta without a file for this system is passed over for the newest release that has one.
    let w = CheckOptions { api_base: &url2, current: "1.2.5", platform: "win32", arch: "x64", installer: false, beta: true, token: None };
    let plan_w = update::check_for_update(&w).unwrap().unwrap();
    assert_eq!(plan_w.latest.version, "1.3.0", "no beta or release has a Windows file: only normal releases are offered");
    assert!(!plan_b.back && !plan_w.back);

    // The way back: a v2 beta with beta versions turned off is offered the newest normal release
    // that has a file for this system (1.3.0), never a draft or another beta.
    let v2 = |current, beta, platform| CheckOptions { api_base: &url2, current, platform, arch: "arm64", installer: false, beta, token: None };
    let back = update::check_for_update(&v2("2.0.0-beta.1", false, "darwin")).unwrap().expect("a way back");
    assert!(back.back);
    assert_eq!((back.latest.version.as_str(), back.newer.len()), ("1.3.0", 1));
    assert_eq!(back.asset.as_ref().unwrap().name, "MiniVault-1.3.0-mac-arm64.zip");
    assert!(update::check_for_update(&v2("2.0.0-beta.1", true, "darwin")).unwrap().is_none(), "with beta versions on, the beta stays");
    assert!(update::check_for_update(&v2("2.0.0", false, "darwin")).unwrap().is_none(), "a normal release never goes back");
    assert!(update::check_for_update(&v2("2.0.0-beta.1", false, "linux")).unwrap().is_none(), "no file for this system: no way back offered");

    let dir = TempDir::new("mv2-update");
    let sums = update::parse_checksums(&update::fetch_text(&plan.checksums.unwrap().url).unwrap());
    let dest = dir.path().join("updates/MiniVault-1.3.0-mac-arm64.zip");
    let mut seen = vec![];
    update::download_verified(plan.asset.as_ref().unwrap(), &sums[0].1, &dest, &mut |r, t| seen.push((r, t))).unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), zip);
    assert_eq!(seen.last(), Some(&(11, 11)));
    let bad = ReleaseAsset { name: "x.zip".into(), url: format!("{url}/dl/bad"), size: 8 };
    let e = update::download_verified(&bad, &sha, &dir.path().join("updates/x.zip"), &mut |_, _| {}).unwrap_err();
    assert_eq!(e.code, update::UpdateErrorCode::Checksum);
    assert!(!dir.path().join("updates/x.zip").exists() && !dir.path().join("updates/x.zip.part").exists(), "a bad download is removed");
}

#[test]
fn nothing_is_installed_before_v2_ships() {
    assert!(!RELEASED);
    for platform in ["darwin", "win32", "linux"] {
        assert_eq!(install_target(Path::new("/Applications/MiniVault.app/Contents/MacOS/MiniVault"), platform, false), Target::Blocked("update.blockedDev"));
    }
    let d = TempDir::new("mv2-target");
    let exe = d.path().join("MiniVault.app/Contents/MacOS/MiniVault");
    std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
    assert_eq!(install_target(&exe, "darwin", true), Target::Install(d.path().join("MiniVault.app"), "mac"));
    assert_eq!(install_target(Path::new("/private/var/folders/x/AppTranslocation/y/d/MiniVault.app/Contents/MacOS/MiniVault"), "darwin", true), Target::Blocked("update.blockedTranslocated"));
    assert_eq!(install_target(&d.path().join("bin/minivault"), "darwin", true), Target::Blocked("update.blockedDev"));
    std::fs::write(d.path().join("unins000.exe"), b"").unwrap();
    assert_eq!(install_target(&d.path().join("MiniVault.exe"), "win32", true), Target::Install(d.path().to_path_buf(), "winSetup"));
    assert_eq!(install_target(&d.path().join("MiniVault.exe"), "freebsd", true), Target::Blocked("update.blockedPlatform"));
}

#[test]
fn versions_follow_semver_like_1_2_8() {
    use minivault_core::update::{compare_versions as c, pre_release};
    assert_eq!(pre_release("2.0.0-beta.1"), vec!["beta", "1"]);
    assert!(pre_release("v1.2.8").is_empty());
    assert!(c("2.0.0-beta.1", "1.2.8") > 0);
    assert!(c("2.0.0-beta.2", "2.0.0-beta.1") > 0);
    assert!(c("2.0.0-beta.10", "2.0.0-beta.9") > 0, "numbers compare as numbers");
    assert!(c("2.0.0", "2.0.0-beta.3") > 0, "the release is newer than its betas");
    assert!(c("2.0.0-beta.1", "2.0.0-alpha.5") > 0);
    assert!(c("2.0.0-beta", "2.0.0-beta.1") < 0);
    assert_eq!(c("v1.2.8", "1.2.8"), 0);
}
