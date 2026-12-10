//! CSV exports, the Excel separator and the bill of materials must be what 1.x writes (its
//! functions run in node), and the export methods must write their files where the user chose
//! and never inside the vault.
mod support;

use minivault_core::api::{App, Host};
use minivault_core::config::load_endpoints;
use minivault_core::export::{bom_csv, csv_separator, to_csv};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use support::{repo_root, FakeGitHub, TempDir};

fn node(code: &str, input: &Value) -> Value {
    let o = std::process::Command::new("node").args(["--input-type=module", "-e", code, &input.to_string()]).current_dir(repo_root()).output().unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    serde_json::from_slice(&o.stdout).unwrap()
}

#[test]
fn csv_separator_csv_and_bom_are_what_1x_writes() {
    let locales = ["sv-SE", "sv", "en-US", "en-GB", "de-DE", "de-CH", "fr-FR", "fr-CA", "fr-CH", "es-ES", "es-MX", "it-IT", "it-CH", "nl-NL", "nb-NO", "da-DK", "fi-FI", "pl-PL", "pt-BR", "pt-PT", "ru-RU", "ja-JP", "zh-CN", "ko-KR", "tr-TR", "cs-CZ", "en-ZA", "en-IN", "de-AT", "en", "en-SE", "en-DE", "en-CH", "es-419", "es-AR", "fr-BE", "el-GR", "hi-IN"];
    // A structure with a sub-assembly used twice, a missing file, an excluded part, quantity 0,
    // names that sort differently by case and letters, and properties with several spellings.
    let node_ = |path: &str, kind: &str, children: Value, props: Value| json!({ "path": path, "kind": kind, "children": children, "properties": props });
    let child = |path: Option<&str>, name: &str, kind: &str, q: f64, ex: bool| json!({ "path": path, "name": name, "kind": kind, "quantity": q, "excludedFromBom": ex });
    let index = json!({ "nodes": {
        "Asm/top.sldasm": node_("Asm/top.sldasm", "assembly", json!([
            child(Some("Asm/sub.sldasm"), "sub.sldasm", "assembly", 2.0, false),
            child(Some("Parts/bolt.sldprt"), "bolt.sldprt", "part", 4.0, false),
            child(None, "Missing ÅÄÖ.sldprt", "part", 1.0, false),
            child(Some("Parts/paint.sldprt"), "paint.sldprt", "part", 1.0, true),
            child(Some("Parts/zero.sldprt"), "zero.sldprt", "part", 0.0, false),
            child(Some("Parts/Washer.sldprt"), "Washer.sldprt", "part", 0.5, false),
        ]), json!({})),
        "Asm/sub.sldasm": node_("Asm/sub.sldasm", "assembly", json!([
            child(Some("Parts/bolt.sldprt"), "bolt.sldprt", "part", 3.0, false),
            child(Some("Parts/äxel.sldprt"), "äxel.sldprt", "part", 1.0, false),
        ]), json!({ "Description": "Sub, with \"quotes\"", "Part Number": "S-1" })),
        "Parts/bolt.sldprt": node_("Parts/bolt.sldprt", "part", json!([]), json!({ " PartNo ": "B-8", "Beskrivning": "Bult; M8", "MATERIAL": "Steel\nzinc" })),
        "Parts/äxel.sldprt": node_("Parts/äxel.sldprt", "part", json!([]), json!({ "Part Number": "", "Artikelnummer": "Ä-2" })),
    } });
    let revs = json!({ "Parts/bolt.sldprt": "B", "Asm/sub.sldasm": "A" });
    let code = r#"
const { csvSeparator, toCsv } = await import('./src/core/export.ts');
const { billOfMaterials, totals } = await import('./src/core/structure.ts');
const { description, material, partNumber } = await import('./src/core/labels.ts');
const i = JSON.parse(process.argv[1]);
// The same rows as exportBom in src/main/main.ts.
const bom = (index, root, summed, revs, sep) => {
  const rev = (p) => (p ? revs[p] ?? '' : '');
  const prop = (p, f) => (p ? f(index.nodes[p]?.properties) ?? '' : '');
  const kind = (k) => (k === 'assembly' ? 'Assembly' : 'Part');
  const rows = billOfMaterials(index, root);
  return summed
    ? toCsv(['File', 'Part number', 'Description', 'Material', 'Type', 'Total quantity', 'Revision', 'In vault'],
      totals(rows).map((r) => [r.path ?? r.name, prop(r.path, partNumber), prop(r.path, description), prop(r.path, material), kind(r.kind), String(r.total), rev(r.path), r.path ? 'Yes' : 'No']), sep)
    : toCsv(['Level', 'File', 'Part number', 'Description', 'Material', 'Type', 'Quantity', 'Total quantity', 'Revision', 'In vault'],
      rows.map((r) => [String(r.level), r.path ?? r.name, prop(r.path, partNumber), prop(r.path, description), prop(r.path, material), kind(r.kind), String(r.quantity), String(r.total), rev(r.path), r.path ? 'Yes' : 'No']), sep);
};
process.stdout.write(JSON.stringify({
  seps: i.locales.map((l) => csvSeparator(l)),
  csv: toCsv(['a', 'b;c', 'd"e'], [['1', 'x,y', 'line\nbreak'], ['', 'plain', 'semi;colon']], ';'),
  bom: [bom(i.index, 'Asm/top.sldasm', false, i.revs, ','), bom(i.index, 'Asm/top.sldasm', true, i.revs, ';')],
}));
"#;
    let want = node(code, &json!({ "locales": locales.to_vec(), "index": index, "revs": revs }));
    let seps: Vec<String> = locales.iter().map(|l| csv_separator(l).to_string()).collect();
    let wrong: Vec<&str> = locales.iter().enumerate().filter(|(i, _)| want["seps"][*i] != json!(seps[*i])).map(|(_, l)| *l).collect();
    assert!(wrong.is_empty(), "separator differs for {wrong:?}");
    let rows = vec![vec!["1".into(), "x,y".into(), "line\nbreak".into()], vec!["".into(), "plain".into(), "semi;colon".into()]];
    assert_eq!(to_csv(&["a", "b;c", "d\"e"], &rows, ';'), want["csv"]);
    let rev = |p: &str| revs[p].as_str().unwrap_or("").to_string();
    assert_eq!(bom_csv(&index, "Asm/top.sldasm", false, &rev, ','), want["bom"][0], "indented BOM");
    assert_eq!(bom_csv(&index, "Asm/top.sldasm", true, &rev, ';'), want["bom"][1], "summed BOM");
}

/// A host whose dialogs answer with fixed paths, and that records what it was asked to open.
#[derive(Default)]
struct TestHost {
    folder: Mutex<Option<PathBuf>>,
    save: Mutex<Option<PathBuf>>,
    opened: Mutex<Vec<PathBuf>>,
}
struct Shared(Arc<TestHost>);
impl Host for Shared {
    fn open_url(&self, _: &str) {}
    fn copy_text(&self, _: &str) {}
    fn set_theme(&self, _: &str) {}
    fn choose_folder(&self, _: Option<&Path>) -> Option<PathBuf> {
        self.0.folder.lock().unwrap().clone()
    }
    fn save_file(&self, _: &Path, _: bool) -> Option<PathBuf> {
        self.0.save.lock().unwrap().clone()
    }
    fn open_path(&self, p: &Path) -> Result<(), String> {
        self.0.opened.lock().unwrap().push(p.to_path_buf());
        Ok(())
    }
    fn show_in_folder(&self, p: &Path) {
        self.0.opened.lock().unwrap().push(p.to_path_buf());
    }
    fn system_locale(&self) -> String {
        "sv-SE".into()
    }
}

fn value(r: Value) -> Value {
    assert_eq!(r["ok"], json!(true), "{r}");
    r["value"].clone()
}

#[test]
fn export_methods_write_where_the_user_chose_and_never_inside_the_vault() {
    let mut gh = FakeGitHub::start();
    let ud = TempDir::new("mv2-ud");
    let parent = TempDir::new("mv2-parent");
    let out = TempDir::new("mv2-out");
    let src = TempDir::new("mv2-src");
    let host = Arc::new(TestHost::default());
    let a = App::new(load_endpoints(|k| gh.env(k)), ud.path().to_path_buf(), "2.0.0-dev.1", Box::new(Shared(host.clone())));
    let start = value(a.call("startSignIn", &[]));
    gh.approve(start["userCode"].as_str().unwrap(), "anna");
    value(a.call("waitSignIn", &[json!(true)]));
    value(a.call("createRepo", &[Value::Null, json!("cad")]));
    value(a.call("setupVault", &[json!("anna"), json!("cad"), json!(parent.path()), json!(false), json!(false)]));
    std::fs::write(src.path().join("plate.sldprt"), b"v1").unwrap();
    let added = value(a.call("addFiles", &[json!([src.path().join("plate.sldprt")]), json!("Parts")]));
    value(a.call("checkin", &[added, json!("First")]));
    value(a.call("release", &[json!(["Parts/plate.sldprt"]), json!("To the workshop")]));

    // Cancelled dialogs answer null and write nothing.
    for m in ["exportList", "exportRevisions", "saveVersion"] {
        assert_eq!(value(a.call(m, &[json!(["Parts/plate.sldprt"]), json!("HEAD"), json!("A")])), Value::Null, "{m}");
    }
    assert_eq!(a.call("chooseFolder", &[]), Value::Null);

    // The file list, with Swedish Excel's separator.
    let list = out.path().join("files.csv");
    *host.save.lock().unwrap() = Some(list.clone());
    assert_eq!(value(a.call("exportList", &[])), json!(list.to_string_lossy()));
    let csv = std::fs::read_to_string(&list).unwrap();
    assert_eq!(csv, "\u{feff}File;Revision;Version;Status;Checked out by;Checked out at\r\nParts/plate.sldprt;A;A;Released;;\r\n");

    // A package of released revisions: a dated folder, a second one gets " (2)".
    *host.folder.lock().unwrap() = Some(out.path().to_path_buf());
    let r1 = value(a.call("exportRevisions", &[json!(["Parts/plate.sldprt"]), json!(false)]));
    let r2 = value(a.call("exportRevisions", &[json!(["Parts/plate.sldprt"]), json!(false)]));
    let d1 = PathBuf::from(r1["dir"].as_str().unwrap());
    assert!(d1.file_name().unwrap().to_string_lossy().starts_with("cad export 20"), "{r1}");
    assert_eq!(r2["dir"].as_str().unwrap(), format!("{} (2)", d1.to_string_lossy()));
    assert_eq!((r1["count"].clone(), r1["converted"].clone(), r1["failed"].clone()), (json!(1), json!(0), json!([])));
    assert_eq!(std::fs::read(d1.join("Parts/plate.sldprt")).unwrap(), b"v1");
    assert!(std::fs::read_to_string(d1.join("manifest.csv")).unwrap().starts_with("\u{feff}File;Revision;Released;Released by;Comment;Commit\r\nParts/plate.sldprt;A;20"));
    assert!(host.opened.lock().unwrap().contains(&d1), "the package is shown");

    // Never inside the vault.
    let vault = parent.path().join("cad");
    *host.folder.lock().unwrap() = Some(vault.join("Parts"));
    assert_eq!(a.call("exportRevisions", &[json!(["Parts/plate.sldprt"]), json!(false)])["error"]["key"], "err.copyInsideVault");
    *host.save.lock().unwrap() = Some(vault.join("old.sldprt"));
    assert_eq!(a.call("saveVersion", &[json!("Parts/plate.sldprt"), json!("HEAD"), json!("A")])["error"]["key"], "err.copyInsideVault");
    let copy = out.path().join("plate_A.sldprt");
    *host.save.lock().unwrap() = Some(copy.clone());
    let commit = String::from_utf8(std::process::Command::new("git").args(["rev-parse", "HEAD"]).current_dir(&vault).output().unwrap().stdout).unwrap();
    assert_eq!(value(a.call("saveVersion", &[json!("Parts/plate.sldprt"), json!(commit.trim()), json!("A")])), json!(copy.to_string_lossy()));
    assert_eq!(std::fs::read(&copy).unwrap(), b"v1");

    // Opening files and backups.
    value(a.call("openFile", &[json!("Parts/plate.sldprt")]));
    assert!(host.opened.lock().unwrap().contains(&vault.join("Parts/plate.sldprt")));
    let before = host.opened.lock().unwrap().len();
    a.call("openBackup", &[json!(out.path())]);
    assert_eq!(host.opened.lock().unwrap().len(), before, "only backups inside the vault are opened");
    a.call("openBackup", &[json!(vault.join(".git/minivault/backup/x"))]);
    assert_eq!(host.opened.lock().unwrap().len(), before + 1);
}
