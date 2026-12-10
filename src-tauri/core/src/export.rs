//! Plain-text exports for people and systems outside MiniVault: CSV file lists, bills of
//! materials and the manifest of a package of released revisions. Ported from
//! src/core/export.ts, the BOM part of src/core/structure.ts and the property names in labels.ts.

use crate::structure::locale_cmp;
use serde_json::{Map, Value};

/// The separator Excel expects for this locale: ';' where the decimal mark is a comma
/// (Swedish, German …), otherwise ','. 1.x asks `(1.5).toLocaleString(locale)`; this is the
/// same answer from a list of the languages that write 1,5.
pub fn csv_separator(locale: &str) -> char {
    const COMMA: &[&str] = &[
        "af", "az", "be", "bg", "bs", "ca", "cs", "da", "de", "el", "es", "et", "eu", "fi", "fo", "fr", "gl", "hr", "hu", "hy", "id", "is", "it", "ka", "kk", "ky", "lt", "lv",
        "mk", "mn", "nb", "nl", "nn", "no", "pl", "pt", "ro", "ru", "sk", "sl", "sq", "sr", "sv", "tr", "uk", "uz", "vi",
    ];
    let l = locale.replace('_', "-").to_lowercase();
    let lang = l.split('-').next().unwrap_or("");
    // Exceptions where the region writes a point: Spanish in Mexico and most of the Americas'
    // English-influenced countries, German in Switzerland and Liechtenstein, Italian in Switzerland.
    const POINT_REGIONS: &[&str] = &["es-mx", "es-us", "es-pr", "es-do", "es-gt", "es-hn", "es-ni", "es-pa", "es-sv", "es-419", "de-ch", "de-li", "it-ch"];
    if POINT_REGIONS.iter().any(|r| l == *r || l.starts_with(&format!("{r}-"))) {
        return ',';
    }
    // English as used in countries that write 1,5.
    const ENGLISH_COMMA: &[&str] = &["at", "be", "de", "dk", "fi", "nl", "se", "si", "za"];
    if lang == "en" && l.split('-').nth(1).is_some_and(|r| ENGLISH_COMMA.contains(&r)) {
        return ';';
    }
    if COMMA.contains(&lang) { ';' } else { ',' }
}

fn cell(v: &str, sep: char) -> String {
    if v.contains(['"', '\r', '\n']) || v.contains(sep) {
        format!("\"{}\"", v.replace('"', "\"\""))
    } else {
        v.to_string()
    }
}

/// CSV with a byte order mark (so Excel reads UTF-8) and Windows line ends.
pub fn to_csv(header: &[&str], rows: &[Vec<String>], sep: char) -> String {
    let mut lines = vec![header.iter().map(|c| cell(c, sep)).collect::<Vec<_>>().join(&sep.to_string())];
    lines.extend(rows.iter().map(|r| r.iter().map(|c| cell(c, sep)).collect::<Vec<_>>().join(&sep.to_string())));
    format!("\u{feff}{}\r\n", lines.join("\r\n"))
}

// ----- Property names (labels.ts) -----

const PART_NUMBER: &[&str] = &["part number", "partnumber", "part no", "part no.", "partno", "artikelnummer", "artikelnr", "artnr", "art.nr", "number", "nummer", "item number", "drawing number", "ritningsnummer"];
const DESCRIPTION: &[&str] = &["description", "beskrivning", "benämning", "title", "titel", "name", "namn"];
const MATERIAL: &[&str] = &["material"];

fn pick(props: Option<&Map<String, Value>>, names: &[&str]) -> Option<String> {
    let props = props?;
    // Like `new Map(entries)`: a later key with the same lower-case name wins.
    let mut lower: Vec<(String, String)> = Vec::new();
    for (k, v) in props {
        let key = k.trim().to_lowercase();
        let val = v.as_str().unwrap_or("").to_string();
        match lower.iter_mut().find(|(x, _)| *x == key) {
            Some(e) => e.1 = val,
            None => lower.push((key, val)),
        }
    }
    names.iter().find_map(|n| lower.iter().find(|(k, _)| k == n).map(|(_, v)| v.clone()).filter(|v| !v.is_empty()))
}

pub fn part_number(p: Option<&Map<String, Value>>) -> Option<String> {
    pick(p, PART_NUMBER)
}
pub fn description(p: Option<&Map<String, Value>>) -> Option<String> {
    pick(p, DESCRIPTION)
}
pub fn material(p: Option<&Map<String, Value>>) -> Option<String> {
    pick(p, MATERIAL)
}

// ----- Bill of materials (structure.ts) -----

#[derive(Clone, Debug, PartialEq)]
pub struct BomRow {
    pub level: u32,
    pub path: Option<String>,
    pub name: String,
    pub kind: String,
    /// Per parent.
    pub quantity: f64,
    /// In the whole top assembly.
    pub total: f64,
}

/// The indented bill of materials under `root` (a structure from build_structure).
pub fn bill_of_materials(index: &Value, root: &str) -> Vec<BomRow> {
    fn walk(index: &Value, p: &str, level: u32, factor: f64, seen: &[String], rows: &mut Vec<BomRow>) {
        let mut children: Vec<&Value> = index["nodes"][p]["children"].as_array().map(|a| a.iter().collect()).unwrap_or_default();
        children.sort_by(|a, b| locale_cmp(a["name"].as_str().unwrap_or(""), b["name"].as_str().unwrap_or("")));
        for c in children {
            let quantity = c["quantity"].as_f64().unwrap_or(0.0);
            if c["excludedFromBom"] == Value::Bool(true) || quantity == 0.0 {
                continue;
            }
            let total = factor * quantity;
            let path = c["path"].as_str().map(str::to_string);
            let kind = c["kind"].as_str().unwrap_or("").to_string();
            rows.push(BomRow { level, path: path.clone(), name: c["name"].as_str().unwrap_or("").into(), kind: kind.clone(), quantity, total });
            if let Some(cp) = path.filter(|cp| kind == "assembly" && !seen.contains(cp)) {
                let mut next = seen.to_vec();
                next.push(cp.clone());
                walk(index, &cp, level + 1, total, &next, rows);
            }
        }
    }
    let mut rows = Vec::new();
    walk(index, root, 1, 1.0, &[root.to_string()], &mut rows);
    rows
}

/// Total quantity of each file in the whole structure (for purchasing).
pub fn totals(rows: &[BomRow]) -> Vec<BomRow> {
    let mut out: Vec<(String, BomRow)> = Vec::new();
    for r in rows {
        let key = r.path.clone().unwrap_or_else(|| format!("?{}", r.name.to_lowercase()));
        match out.iter_mut().find(|(k, _)| *k == key) {
            Some((_, e)) => e.total += r.total,
            None => out.push((key, BomRow { level: 0, quantity: 0.0, ..r.clone() })),
        }
    }
    let mut list: Vec<BomRow> = out.into_iter().map(|(_, r)| r).collect();
    list.sort_by(|a, b| locale_cmp(&a.name, &b.name));
    list
}

/// A number as JavaScript's String(n) writes it (2, 0.5, 1e+21).
pub fn js_number(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    }
}

/// The BOM as CSV, as exportBom in 1.x writes it. `revision` gives a file's current revision.
pub fn bom_csv(index: &Value, root: &str, summed: bool, revision: &dyn Fn(&str) -> String, sep: char) -> String {
    let props = |p: &Option<String>| p.as_ref().and_then(|p| index["nodes"][p.as_str()]["properties"].as_object());
    let rev = |p: &Option<String>| p.as_deref().map_or(String::new(), revision);
    let kind = |k: &str| if k == "assembly" { "Assembly" } else { "Part" }.to_string();
    let in_vault = |p: &Option<String>| if p.is_some() { "Yes" } else { "No" }.to_string();
    let rows = bill_of_materials(index, root);
    if summed {
        let out: Vec<Vec<String>> = totals(&rows)
            .iter()
            .map(|r| {
                let pr = props(&r.path);
                vec![r.path.clone().unwrap_or(r.name.clone()), part_number(pr).unwrap_or_default(), description(pr).unwrap_or_default(), material(pr).unwrap_or_default(), kind(&r.kind), js_number(r.total), rev(&r.path), in_vault(&r.path)]
            })
            .collect();
        to_csv(&["File", "Part number", "Description", "Material", "Type", "Total quantity", "Revision", "In vault"], &out, sep)
    } else {
        let out: Vec<Vec<String>> = rows
            .iter()
            .map(|r| {
                let pr = props(&r.path);
                vec![
                    r.level.to_string(),
                    r.path.clone().unwrap_or(r.name.clone()),
                    part_number(pr).unwrap_or_default(),
                    description(pr).unwrap_or_default(),
                    material(pr).unwrap_or_default(),
                    kind(&r.kind),
                    js_number(r.quantity),
                    js_number(r.total),
                    rev(&r.path),
                    in_vault(&r.path),
                ]
            })
            .collect();
        to_csv(&["Level", "File", "Part number", "Description", "Material", "Type", "Quantity", "Total quantity", "Revision", "In vault"], &out, sep)
    }
}
