//! Writing version and revision into SolidWorks files at check-in and release must do what 1.x
//! does. SolidWorks itself is stood in for by the same fake writer in both versions (see
//! fakePropertyWriter in test/serve-fakes.ts); the real bridge needs Windows with SolidWorks.
//! The PowerShell script must be 1.x's, word for word.
mod support;

use minivault_core::git::GitIdentity;
use minivault_core::sw_bridge::{self, BridgeResult, BRIDGE_SCRIPT};
use minivault_core::vault::{PropertyNames, PropertyWriter, Vault, VaultOptions};
use serde_json::{json, Value};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use support::{repo_root, FakeGitHub, TempDir};

const DRAWING: &str = "Drawings/rear bracket ÅÄÖ.slddrw";

fn opts(gh: &FakeGitHub, root: &Path) -> VaultOptions {
    VaultOptions {
        me: "bertil".into(),
        token: Arc::new(Mutex::new("tok-bertil".into())),
        auth_prefix: gh.lfs.clone(),
        identity: Some(GitIdentity { name: "bertil".into(), email: "bertil@example.com".into() }),
        global_config_path: Some(root.join("bertil.gitconfig")),
        lfs_url: Some(format!("{}vault.git/info/lfs", gh.lfs)),
        retry_delay: Duration::from_millis(20),
    }
}

/// The same as fakePropertyWriter in test/serve-fakes.ts.
fn fake_writer() -> PropertyWriter {
    Arc::new(|files| {
        files
            .iter()
            .map(|(f, props)| {
                if f.file_name().unwrap().to_string_lossy().contains("unsaved") {
                    return BridgeResult { file: f.clone(), error: Some("The file has unsaved changes in SolidWorks.".into()), changed: false };
                }
                let mut fh = std::fs::OpenOptions::new().append(true).open(f).unwrap();
                write!(fh, "\n#props {}", serde_json::to_string(props).unwrap()).unwrap();
                BridgeResult { file: f.clone(), error: None, changed: false }
            })
            .collect()
    })
}

fn log(dir: &Path) -> Vec<String> {
    let o = std::process::Command::new("git").args(["log", "-3", "--format=%s"]).current_dir(dir).output().unwrap();
    String::from_utf8(o.stdout).unwrap().lines().map(str::to_string).collect()
}

/// bertil checks out a released drawing, changes it, adds two parts (one with unsaved changes in
/// SolidWorks), checks in and releases the drawing. `v2` picks the version that does it.
fn scenario(v2: bool) -> Value {
    let mut gh = FakeGitHub::start();
    let root = TempDir::new("mv2-props");
    let r = root.path().to_path_buf();
    let fx = gh.cmd(json!({ "cmd": "vault-fixture", "root": r }));
    let src = r.join("src-props");
    std::fs::create_dir_all(&src).unwrap();
    let parts: Vec<PathBuf> = ["new part.sldprt", "unsaved part.sldprt"].iter().map(|n| src.join(n)).collect();
    for (i, p) in parts.iter().enumerate() {
        std::fs::write(p, vec![i as u8 + 1; 500]).unwrap();
    }
    let dir = r.join("bertil");
    let files = [DRAWING, "Parts/new part.sldprt", "Parts/unsaved part.sldprt"];
    let (checkin, released) = if v2 {
        let v = Vault::clone_vault(fx["bare"].as_str().unwrap(), &dir, opts(&gh, &r), None, false).unwrap();
        v.set_property_writer(Some(fake_writer()));
        v.checkout(&[DRAWING.to_string()], &[]).unwrap();
        std::fs::write(dir.join(DRAWING), b"changed drawing").unwrap();
        v.add_files(&parts, "Parts").unwrap();
        let c = v.checkin(&files.map(String::from), "Change").unwrap().to_json();
        let (rel, problems) = v.release(&[DRAWING.to_string()], "Second").unwrap();
        assert!(problems.is_empty());
        (c, json!(rel.iter().map(|(p, l)| json!({ "path": p, "revision": l })).collect::<Vec<_>>()))
    } else {
        gh.cmd(json!({ "cmd": "vault-clone", "dir": dir, "user": "bertil" }));
        let mut call = |method: &str, args: Value| {
            let r = gh.cmd(json!({ "cmd": "vault-call", "props": true, "dir": dir, "user": "bertil", "method": method, "args": args }));
            assert!(r.get("error").is_none(), "{method}: {r}");
            r["value"].clone()
        };
        call("checkout", json!([[DRAWING], {}]));
        std::fs::write(dir.join(DRAWING), b"changed drawing").unwrap();
        call("addFiles", json!([parts, "Parts"]));
        let mut c = call("checkin", json!([files, "Change"]));
        c.as_object_mut().unwrap().remove("commit");
        (c, call("release", json!([[DRAWING], "Second"])))
    };
    let contents: Vec<String> = files.iter().map(|f| String::from_utf8_lossy(&std::fs::read(dir.join(f)).unwrap()).into_owned()).collect();
    json!({ "checkin": checkin, "released": released, "contents": contents, "log": log(&dir) })
}

#[test]
fn checkin_and_release_write_the_same_properties_as_1x() {
    let rs = scenario(true);
    let ts = scenario(false);
    assert_eq!(rs, ts);
    // What 1.x wrote, so a change in both is noticed.
    assert_eq!(ts["checkin"]["propertyProblems"], json!([{ "path": "Parts/unsaved part.sldprt", "error": "The file has unsaved changes in SolidWorks." }]));
    let drawing = ts["contents"][0].as_str().unwrap();
    assert!(drawing.starts_with("changed drawing\n#props {\"Version\":\"A.1\",\"Revision\":\"A\"}\n#props {\"Revision\":\"B\",\"Version\":\"B\"}"), "{drawing}");
    assert_eq!(ts["log"][0], "Release B: Second");
}

#[test]
fn the_bridge_script_is_1x_word_for_word() {
    let o = std::process::Command::new("node")
        .args(["-e", "import('./src/main/solidworks-bridge.ts').then(m => process.stdout.write(m.BRIDGE_SCRIPT))"])
        .current_dir(repo_root())
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(String::from_utf8(o.stdout).unwrap(), BRIDGE_SCRIPT);
}

#[test]
fn bridge_results_are_matched_to_the_files_asked_about() {
    let files = [PathBuf::from("/v/Parts/A.sldprt"), PathBuf::from("/v/Parts/b.sldprt"), PathBuf::from("/v/c.sldprt")];
    let raw = r#"[{"file":"/v/parts/a.SLDPRT","error":""},{"file":"/v/Parts/b.sldprt","error":"Open with unsaved changes","changed":true}]"#;
    let r = sw_bridge::parse_results(Some(&format!("\u{feff}{raw}")), "", &files);
    assert_eq!(r.iter().map(|x| (x.error.clone(), x.changed)).collect::<Vec<_>>(), vec![
        (None, false),
        (Some("Open with unsaved changes".into()), true),
        (Some("SolidWorks did not answer.".into()), false),
    ]);
    let r = sw_bridge::parse_results(Some(r#"{"file":"/v/c.sldprt","changed":true}"#), "", &files[2..]);
    assert!(r[0].changed && r[0].error.is_none(), "one object instead of a list");
    let r = sw_bridge::parse_results(None, "a\nb\nc\nAccess denied\n", &files[..1]);
    assert_eq!(r[0].error.as_deref(), Some("b c Access denied"), "the last lines of the script's errors");
    assert_eq!(sw_bridge::export_target(Path::new("x/Top.v2.SLDDRW")), Some(PathBuf::from("x/Top.v2.pdf")));
    assert_eq!(sw_bridge::export_target(Path::new("x/a.sldasm")), Some(PathBuf::from("x/a.step")));
    assert_eq!(sw_bridge::export_target(Path::new("x/notes.txt")), None);
    if !cfg!(windows) {
        assert!(!sw_bridge::available());
        assert_eq!(sw_bridge::make_writable(&files[..1])[0].error.as_deref(), Some("SolidWorks is not installed on this computer."));
    }
}

/// Wish 13: the names from Settings are used on check-in, and one file's properties are written
/// only when it is checked out by me and a writer is there.
#[test]
fn property_names_and_writing_one_file() {
    let mut gh = FakeGitHub::start();
    let root = TempDir::new("mv2-propnames");
    let r = root.path().to_path_buf();
    let fx = gh.cmd(json!({ "cmd": "vault-fixture", "root": r }));
    let dir = r.join("bertil");
    let v = Vault::clone_vault(fx["bare"].as_str().unwrap(), &dir, opts(&gh, &r), None, false).unwrap();
    let props = |m: Value| m.as_object().unwrap().clone();

    // No writer (not Windows, or turned off): refused with the reason.
    let e = v.write_file_properties(DRAWING, props(json!({ "Projekt": "X" }))).unwrap_err();
    assert!(format!("{e:?}").contains("err.propertiesNeedWindows"), "{e:?}");

    v.set_property_writer(Some(fake_writer()));
    v.set_property_names(PropertyNames { version: "Utgåva".into(), revision: "Rev".into(), checked_in_by: Some("Konstruerad av".into()) });
    // Not checked out by me: refused.
    let e = v.write_file_properties(DRAWING, props(json!({ "Projekt": "X" }))).unwrap_err();
    assert!(format!("{e:?}").contains("err.notCheckedOutByYou"), "{e:?}");
    // Not a SolidWorks file: refused.
    let e = v.write_file_properties("Docs/notes.txt", props(json!({ "Projekt": "X" }))).unwrap_err();
    assert!(format!("{e:?}").contains("err.notSolidWorks"), "{e:?}");

    v.checkout(&[DRAWING.to_string()], &[]).unwrap();
    let problems = v.write_file_properties(DRAWING, props(json!({ "Projekt": "Nut runner" }))).unwrap();
    assert!(problems.is_empty(), "{problems:?}");
    let text = String::from_utf8_lossy(&std::fs::read(dir.join(DRAWING)).unwrap()).into_owned();
    assert!(text.ends_with("#props {\"Projekt\":\"Nut runner\"}"), "{text}");

    v.checkin(&[DRAWING.to_string()], "Project name").unwrap();
    let text = String::from_utf8_lossy(&std::fs::read(dir.join(DRAWING)).unwrap()).into_owned();
    assert!(text.ends_with("#props {\"Utgåva\":\"A.1\",\"Rev\":\"A\",\"Konstruerad av\":\"bertil\"}"), "{text}");
}
