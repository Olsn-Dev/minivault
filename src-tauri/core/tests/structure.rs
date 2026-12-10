//! The SolidWorks reader and the product structure must give what 1.x gives, and file summaries
//! shared by one version must be read by the other (test/serve-fakes.ts runs 1.x's code).
mod support;

use base64::Engine;
use minivault_core::git::GitIdentity;
use minivault_core::solidworks::{read_solidworks, SwReference};
use minivault_core::structure::{build_structure, StructureInput, StructureRead};
use minivault_core::vault::{Vault, VaultOptions};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use support::{FakeGitHub, TempDir};

fn b64(b: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(b)
}

/// v2's reader as JSON, like the sw-read command gives 1.x's.
fn rs_read(file: &Path) -> Value {
    let r = read_solidworks(&std::fs::read(file).unwrap(), &file.to_string_lossy());
    let mut v = json!({ "readable": r.readable, "references": r.references });
    if let Some(p) = r.preview {
        v["preview"] = json!(b64(&p));
    }
    if let Some(p) = r.properties {
        v["properties"] = Value::Object(p);
    }
    v
}

/// A section as SolidWorks stores it (see solidworks.rs), for files the 1.x fixture cannot make.
fn section(name: &str, data: &[u8]) -> Vec<u8> {
    let packed = miniz_oxide::deflate::compress_to_vec(data, 6);
    let mut out = vec![0x14, 0x00, 0x06, 0x00, 0x08, 0x00];
    for n in [0x7dc1ffdfu32, 0x12345678, packed.len() as u32, data.len() as u32, name.len() as u32] {
        out.extend(n.to_le_bytes());
    }
    out.extend(name.as_bytes());
    out.extend(packed);
    out
}

#[test]
fn the_reader_gives_what_1x_gives() {
    let mut gh = FakeGitHub::start();
    let dir = TempDir::new("mv2-sw");
    let d = dir.path();
    let refs = json!([
        { "file": "Bolt M8.SLDPRT", "type": "PART", "count": 4, "suppressed": 1 },
        { "file": "Washer ÅÄÖ.sldprt", "type": "PART", "count": 0, "suppressed": 2 },
        { "file": "Sub & co.SLDASM", "type": "ASSEMBLY", "count": 2, "excluded": true },
        { "file": "Motor.step.SLDPRT", "type": "PART", "count": 1 },
        { "file": "Top.SLDDRW", "type": "DRAWING" },
    ]);
    let props = json!({
        "custom": { "Description": "Frame & stand", "Material": "\"SW-Material@Frame.SLDASM\"", "Empty": "" },
        "config": { "PartNo": "P-100 ÅÄÖ", "Description": "Config wins", "Weight": "\"SW-Mass@x\"" },
        "info": { "SW-Material": "AISI 304" },
    });
    let cases = [
        ("Frame.SLDASM", json!({ "type": "ASSEMBLY", "refs": refs, "preview": true, "props": props })),
        ("Plate.sldprt", json!({ "type": "PART", "props": { "custom": { "A": "1" } } })),
        ("Top.SLDDRW", json!({ "type": "DRAWING", "refs": [{ "file": "Frame.SLDASM", "type": "ASSEMBLY" }, { "file": "Old part.SLDPRT", "type": "PART" }] })),
    ];
    for (name, c) in cases {
        let f = d.join(name);
        let mut cmd = c.clone();
        cmd["cmd"] = json!("sw-write");
        cmd["file"] = json!(f);
        gh.cmd(cmd);
        assert_eq!(rs_read(&f), gh.cmd(json!({ "cmd": "sw-read", "file": f }))["value"], "{name}");
    }
    // An assembly whose components sit inside the models they are placed in (sub-assemblies),
    // and that was renamed outside SolidWorks.
    let xml = r#"<swSolidWorks><swHeader>
        <swFile id="1" swDocType="ASSEMBLY" swPath="C:\a\Old name.SLDASM"/>
        <swFile id="2" swDocType="ASSEMBLY" swPath="C:\a\Sub.SLDASM"/>
        <swFile id="3" swDocType="PART" swPath="C:\a\Inner.SLDPRT"/>
        <swFile id="4" swDocType="PART" swPath="C:\a\Outer &#xC5;.SLDPRT"/>
        </swHeader><swModelList>
        <swModel id="10" swFileRef="1"><swReference id="20" swModelRef="11"/><swReference id="21" swModelRef="13"/><swReference id="22" swModelRef="13" swExcludeFromBOM="YES"/></swModel>
        <swModel id="11" swFileRef="2"><swReference id="23" swModelRef="12"/><swReference id="24" swModelRef="12"/></swModel>
        <swModel id="12" swFileRef="3"/><swModel id="13" swFileRef="4"/>
        </swModelList></swSolidWorks>"#;
    let mut file = vec![1, 2, 3];
    file.extend(section("Contents/Config", format!("pad {xml} pad").as_bytes()));
    file.extend([0x14, 0x00, 0x06, 0x00, 0x08, 0x00, 1, 2]); // a cut-off record at the end
    for name in ["New name.SLDASM", "Sub.SLDPRT"] {
        let f = d.join(name);
        std::fs::write(&f, &file).unwrap();
        assert_eq!(rs_read(&f), gh.cmd(json!({ "cmd": "sw-read", "file": f }))["value"], "{name}");
    }
    let top = rs_read(&d.join("New name.SLDASM"));
    assert_eq!(top["references"].as_array().unwrap().iter().map(|r| (r["name"].clone(), r["quantity"].clone())).collect::<Vec<_>>(),
        [(json!("Sub.SLDASM"), json!(1)), (json!("Outer Å.SLDPRT"), json!(2))]);
    // Not a SolidWorks 2015+ file.
    std::fs::write(d.join("old.sldprt"), b"\xd0\xcf\x11\xe0 old format").unwrap();
    assert_eq!(rs_read(&d.join("old.sldprt")), gh.cmd(json!({ "cmd": "sw-read", "file": d.join("old.sldprt") }))["value"]);
}

fn reference(name: &str, kind: &str, quantity: u64) -> Value {
    json!({ "name": name, "storedPath": format!("C:\\x\\{name}"), "kind": kind, "quantity": quantity, "excludedFromBom": false })
}

fn input(v: &Value) -> Vec<StructureInput> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|f| StructureInput {
            path: f["path"].as_str().unwrap().into(),
            read: f.get("read").map(|r| StructureRead {
                readable: r["readable"] == json!(true),
                references: serde_json::from_value::<Vec<SwReference>>(r["references"].clone()).unwrap(),
                properties: r["properties"].as_object().cloned(),
            }),
        })
        .collect()
}

#[test]
fn the_structure_is_built_as_in_1x() {
    let mut gh = FakeGitHub::start();
    let ok = |refs: Vec<Value>| json!({ "readable": true, "references": refs });
    let files = json!([
        { "path": "Top/top.SLDASM", "read": ok(vec![reference("frame.sldasm", "assembly", 1), reference("Bolt.SLDPRT", "part", 8), reference("Skal.SLDPRT", "part", 1),
            reference("enclosure_v2.sldprt", "part", 1), reference("Motor.step.SLDPRT", "part", 2), reference("Lid.sldprt", "part", 1), reference("Gone.sldprt", "part", 1), reference("x.SLDDRW", "drawing", 0)]) },
        { "path": "Top/frame.sldasm", "read": ok(vec![reference("Bolt.SLDPRT", "part", 4), reference("Plaet.sldprt", "part", 2)]) },
        { "path": "Top/Bolt.SLDPRT", "read": ok(vec![]) },
        { "path": "Lib/Bolt.SLDPRT", "read": ok(vec![]) },
        { "path": "Lib/deep/Plate.sldprt" },
        { "path": "Top/Skal .SLDPRT", "read": { "readable": false, "references": [] } },
        { "path": "Top/Enclosure_v3.sldprt", "read": { "readable": true, "references": [], "properties": { "PartNo": "E-3" } } },
        { "path": "Top/enclosure_v4.sldprt", "read": ok(vec![]) },
        { "path": "Vendor/Motor.step" },
        { "path": "Top/Ärm.sldprt", "read": ok(vec![]) },
        { "path": "Top/arm.sldprt", "read": ok(vec![]) },
        { "path": "Top/top.SLDDRW", "read": ok(vec![reference("top.SLDASM", "assembly", 0), reference("frame.sldasm", "assembly", 0), reference("Old bolt.sldprt", "part", 0)]) },
        { "path": "Other/b.sldasm", "read": ok(vec![reference("arm.sldprt", "part", 1)]) },
        { "path": "Other/a.sldasm", "read": ok(vec![]) },
        { "path": "readme.txt" },
    ]);
    let links = json!([
        { "id": "l1", "assembly": "Top/top.SLDASM", "path": "Top/Ärm.sldprt", "quantity": 3 },
        { "id": "l2", "assembly": "Top/top.SLDASM", "path": "Top/Bolt.SLDPRT", "quantity": 1 },
        { "id": "l3", "assembly": "Top/top.SLDASM", "path": "nowhere.sldprt", "quantity": 1 },
    ]);
    let ignores = json!([{ "id": "g1", "assembly": "Top/top.SLDASM", "name": "gone.SLDPRT" }, { "id": "g2", "assembly": "Top/top.SLDASM", "name": "Lid.sldprt" }]);
    let rs = build_structure(&input(&files), links.as_array().unwrap(), ignores.as_array().unwrap());
    let ts = gh.cmd(json!({ "cmd": "structure-build", "files": files, "extras": { "links": links, "ignores": ignores } }))["value"].clone();
    assert_eq!(rs, ts);
    assert_eq!(serde_json::to_string(&rs).unwrap(), serde_json::to_string(&ts).unwrap(), "same key order");
    let kids = &rs["nodes"]["Top/top.SLDASM"]["children"];
    let by = |n: &str| kids.as_array().unwrap().iter().find(|c| c["name"] == n).unwrap().clone();
    assert_eq!(by("Skal.SLDPRT")["suggestion"], "Top/Skal .SLDPRT");
    assert_eq!(by("enclosure_v2.sldprt")["suggestion"], "Top/enclosure_v4.sldprt");
    assert_eq!(by("Motor.step")["path"], "Vendor/Motor.step");
}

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

fn call(gh: &mut FakeGitHub, dir: &Path, method: &str, args: Value) -> Value {
    let r = gh.cmd(json!({ "cmd": "vault-call", "dir": dir, "user": "bertil", "method": method, "args": args }));
    assert!(r.get("error").is_none(), "{method}: {r}");
    r["value"].clone()
}

/// Buffer as JSON ({type: "Buffer", data}) to bytes.
fn buffer(v: &Value) -> Option<Vec<u8>> {
    v["data"].as_array().map(|a| a.iter().map(|b| b.as_u64().unwrap() as u8).collect())
}

#[test]
fn the_vault_structure_and_file_summaries_are_shared_with_1x() {
    let mut gh = FakeGitHub::start();
    let tmp = TempDir::new("mv2-structure");
    let r: PathBuf = tmp.path().to_path_buf();
    let fx = gh.cmd(json!({ "cmd": "vault-fixture", "root": r }));
    let bare = fx["bare"].as_str().unwrap().to_string();
    let swf = |p: &str, t: &str, refs: Value, extra: Value| {
        let mut f = json!({ "path": p, "type": t, "refs": refs });
        for (k, v) in extra.as_object().unwrap() {
            f[k] = v.clone();
        }
        f
    };
    let props = json!({ "custom": { "PartNo": "A-1", "Description": "Top ÅÄÖ" } });
    let files = |bolts: u64| json!([
        swf("Asm/top.SLDASM", "ASSEMBLY", json!([{ "file": "sub.SLDASM", "type": "ASSEMBLY", "count": 1 }, { "file": "bolt.SLDPRT", "type": "PART", "count": bolts }, { "file": "missing.sldprt", "type": "PART", "count": 1 }]), json!({ "preview": true, "props": props })),
        swf("Asm/sub.SLDASM", "ASSEMBLY", json!([{ "file": "bolt.SLDPRT", "type": "PART", "count": 2 }]), json!({})),
        swf("Asm/bolt.SLDPRT", "PART", json!([]), json!({ "preview": true, "props": { "custom": { "PartNo": "B-8" } } })),
        swf("Asm/top.SLDDRW", "DRAWING", json!([{ "file": "top.SLDASM", "type": "ASSEMBLY" }, { "file": "bolt.SLDPRT", "type": "PART" }]), json!({})),
    ]);
    gh.cmd(json!({ "cmd": "vault-sw", "files": files(4) }));

    let rs = Vault::clone_vault(&bare, &r.join("rs"), opts(&gh, &r, "bertil"), None, false).unwrap();
    gh.cmd(json!({ "cmd": "vault-clone", "dir": r.join("ts"), "user": "bertil" }));
    // The drawing is released; then the bolt changes, so the drawing is out of date.
    let anna = r.join("anna");
    let rel = gh.cmd(json!({ "cmd": "vault-call", "dir": anna, "user": "anna", "method": "release", "args": [["Asm/top.SLDDRW"], "Rev A"] }));
    assert!(rel.get("error").is_none(), "{rel}");
    let longer = swf("Asm/bolt.SLDPRT", "PART", json!([]), json!({ "preview": true, "props": { "custom": { "PartNo": "B-8", "Length": "60" } } }));
    gh.cmd(json!({ "cmd": "vault-sw", "files": [longer], "message": "Longer bolt" }));
    rs.get_latest(&[]).unwrap();
    call(&mut gh, &r.join("ts"), "getLatest", json!([]));

    let full = rs.structure().unwrap();
    assert_eq!(full, call(&mut gh, &r.join("ts"), "structure", json!([])), "the same structure from the files");
    assert_eq!(full["staleDrawings"], json!({ "Asm/top.SLDDRW": ["Asm/bolt.SLDPRT"] }));
    assert_eq!(full["nodes"]["Asm/top.SLDASM"]["properties"]["Description"], "Top ÅÄÖ");
    let cache: Value = serde_json::from_str(&std::fs::read_to_string(r.join("rs/.git/minivault/solidworks.json")).unwrap()).unwrap();
    assert_eq!(cache["Asm/top.SLDASM"]["v"], 3);
    let ts_pic = buffer(&call(&mut gh, &r.join("ts"), "preview", json!(["Asm/top.SLDASM"])));
    assert_eq!(rs.preview("Asm/top.SLDASM").unwrap(), ts_pic);
    assert!(ts_pic.is_some());
    // 1.x uses v2's cache in the same folder: a marked entry and a marked preview come back as they are.
    let cache_file = r.join("rs/.git/minivault/solidworks.json");
    let mut c: Value = serde_json::from_str(&std::fs::read_to_string(&cache_file).unwrap()).unwrap();
    c["Asm/top.SLDASM"]["properties"]["Marked"] = json!("by the test");
    std::fs::write(&cache_file, serde_json::to_string(&c).unwrap()).unwrap();
    let previews: Vec<PathBuf> = std::fs::read_dir(r.join("rs/.git/minivault/previews")).unwrap().map(|e| e.unwrap().path()).collect();
    for f in &previews {
        let mut b = std::fs::read(f).unwrap();
        b.extend(b"marked");
        std::fs::write(f, b).unwrap();
    }
    let seen = call(&mut gh, &r.join("rs"), "structure", json!([]));
    assert_eq!(seen["nodes"]["Asm/top.SLDASM"]["properties"]["Marked"], "by the test");
    let pic = buffer(&call(&mut gh, &r.join("rs"), "preview", json!(["Asm/top.SLDASM"]))).unwrap();
    assert!(pic.ends_with(b"marked"), "1.x finds the preview where v2 stored it");

    // 1.x shares summaries; a v2 copy that only views the vault shows the same structure.
    let n = call(&mut gh, &r.join("ts"), "publishSummaries", json!([]));
    assert_eq!(n, 7, "four files and the fixture's three");
    let view = Vault::clone_vault(&bare, &r.join("rs-view"), opts(&gh, &r, "bertil"), None, true).unwrap();
    assert!(!r.join("rs-view/Asm/top.SLDASM").exists());
    let seen = view.structure().unwrap();
    assert_eq!(seen["nodes"], full["nodes"]);
    assert_eq!(seen["roots"], full["roots"]);
    assert_eq!(view.preview("Asm/top.SLDASM").unwrap(), ts_pic, "the preview 1.x shared");

    // v2 shares the summaries of a new version; a 1.x copy that only views the vault reads them.
    gh.cmd(json!({ "cmd": "vault-sw", "files": [files(2)[0].clone()], "message": "Fewer bolts" }));
    rs.get_latest(&[]).unwrap();
    assert_eq!(rs.publish_summaries().unwrap(), 1, "only the new version");
    assert_eq!(rs.publish_summaries().unwrap(), 0);
    gh.cmd(json!({ "cmd": "vault-clone", "dir": r.join("ts-view"), "user": "bertil", "viewOnly": true }));
    let full = rs.structure().unwrap();
    let ts_seen = call(&mut gh, &r.join("ts-view"), "structure", json!([]));
    assert_eq!(ts_seen["nodes"], full["nodes"]);
    let small = buffer(&call(&mut gh, &r.join("ts-view"), "preview", json!(["Asm/top.SLDASM"]))).unwrap();
    assert!(small.starts_with(b"\x89PNG"), "v2 shares a PNG");
    assert_eq!(view.publish_summaries().unwrap(), 0, "a copy that only views shares nothing");

    // One version of a file, read from that version (or from its summary in a copy that only views).
    let head = std::process::Command::new("git").args(["-C", &r.join("rs").to_string_lossy(), "rev-parse", "HEAD"]).output().unwrap();
    let head = String::from_utf8(head.stdout).unwrap().trim().to_string();
    call(&mut gh, &r.join("ts"), "getLatest", json!([]));
    view.get_latest(&[]).unwrap();
    for (dir, v) in [("ts", &rs), ("ts-view", &view)] {
        let (mut info, png) = v.version_info("Asm/top.SLDASM", &head).unwrap();
        let ts = call(&mut gh, &r.join(dir), "versionInfo", json!(["Asm/top.SLDASM", head]));
        assert_eq!(png, buffer(&ts["preview"]), "{dir}");
        info["preview"] = ts["preview"].clone();
        assert_eq!(info, ts, "{dir}");
    }
}
