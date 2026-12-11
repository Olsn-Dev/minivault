//! The window's saved choices between 1.x and v2 (local-data.json).
mod support;

use minivault_core::local_data;
use serde_json::{json, Value};
use support::TempDir;

#[test]
fn the_copy_1x_keeps_is_put_into_the_window_once_per_copy() {
    let ud = TempDir::new("mv2-ld");
    assert_eq!(local_data::import_script(ud.path()), "", "nothing kept yet");
    // As 1.2.8 writes it.
    std::fs::write(local_data::file(ud.path()), json!({ "savedAt": "2026-12-11T10:00:00.000Z", "version": "1.2.8", "data": { "minivault.favorites": "[\"a.sldprt\"]", "mv.glassLevel": "6", "bad": 3 } }).to_string()).unwrap();
    let (saved, version, data) = local_data::read(ud.path()).unwrap();
    assert_eq!((saved.as_str(), version.as_str()), ("2026-12-11T10:00:00.000Z", "1.2.8"));
    assert_eq!(Value::Object(data), json!({ "minivault.favorites": "[\"a.sldprt\"]", "mv.glassLevel": "6" }), "only text values");
    let js = local_data::import_script(ud.path());
    assert!(js.contains(local_data::TAKEN_KEY) && js.contains("\"2026-12-11T10:00:00.000Z\"") && js.contains("mv.glassLevel"));

    // v2 keeps a copy in the same form, for going back and forward again.
    local_data::keep(ud.path(), &json!({ "mv.density": "compact", "n": 1 }), "2.0.0-beta.1").unwrap();
    let v: Value = serde_json::from_str(&std::fs::read_to_string(local_data::file(ud.path())).unwrap()).unwrap();
    assert_eq!((v["version"].clone(), v["data"].clone()), (json!("2.0.0-beta.1"), json!({ "mv.density": "compact" })));
    assert!(v["savedAt"].as_str().unwrap().ends_with('Z'));
    // Not an object: nothing changes.
    local_data::keep(ud.path(), &json!("x"), "2").unwrap();
    assert_eq!(local_data::read(ud.path()).unwrap().2.len(), 1);
    // v2's own copy is never taken back (it would put an older state over later changes).
    assert_eq!(local_data::import_script(ud.path()), "");
}
