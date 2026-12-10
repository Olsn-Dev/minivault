//! The product structure: which files each assembly and drawing uses, matched to the files in the
//! vault, and what each file is used in. Ported from src/core/structure.ts (buildStructure and
//! what it needs; the bill of materials and the grouping stay in the interface).

use crate::solidworks::SwReference;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::cmp::Ordering;
use std::sync::OnceLock;

/// SolidWorks file kind from the name.
pub fn kind_of(name: &str) -> Option<&'static str> {
    match name.rsplit('.').next().map(str::to_lowercase).as_deref() {
        Some("sldasm") => Some("assembly"),
        Some("sldprt") => Some("part"),
        Some("slddrw") => Some("drawing"),
        _ => None,
    }
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).unwrap())
}

/// Other CAD formats SolidWorks can place in an assembly as they are (3D Interconnect).
fn foreign_model(name: &str) -> bool {
    static F: OnceLock<Regex> = OnceLock::new();
    re(&F, r"(?i)\.(step|stp|x_t|x_b|igs|iges|sat|sab|jt|ipt|iam|catpart|catproduct|3dxml|par|psm|prt|asm)$").is_match(name)
}

/// The placed file a 3D Interconnect reference means ("Motor.step.SLDPRT" -> "Motor.step").
pub fn interconnect_source(name: &str) -> Option<String> {
    static I: OnceLock<Regex> = OnceLock::new();
    let c = re(&I, r"(?i)^(.+)\.(sldprt|sldasm)$").captures(name)?;
    foreign_model(&c[1]).then(|| c[1].to_string())
}

/// One file for the structure: `read` None = not on this computer, so it could not be read.
pub struct StructureInput {
    pub path: String,
    pub read: Option<StructureRead>,
}

pub struct StructureRead {
    pub readable: bool,
    pub references: Vec<SwReference>,
    pub properties: Option<Map<String, Value>>,
}

fn dir_of(p: &str) -> &str {
    p.rfind('/').map_or("", |i| &p[..i])
}
fn name_of(p: &str) -> &str {
    p.rfind('/').map_or(p, |i| &p[i + 1..])
}

/// Sorting like String.prototype.localeCompare (ICU's root order): spaces and punctuation before
/// digits before letters, letters compared without case and accents first, lowercase before
/// uppercase last. Close enough for file names; exact ICU rules differ in rare cases.
pub fn locale_cmp(a: &str, b: &str) -> Ordering {
    fn base(c: char) -> char {
        let l = c.to_lowercase().next().unwrap_or(c);
        match l {
            'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' => 'a',
            'ç' | 'č' => 'c',
            'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ě' => 'e',
            'ì' | 'í' | 'î' | 'ï' => 'i',
            'ñ' | 'ň' => 'n',
            'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' => 'o',
            'ù' | 'ú' | 'û' | 'ü' | 'ů' => 'u',
            'ý' | 'ÿ' => 'y',
            'š' => 's',
            'ž' => 'z',
            'ř' => 'r',
            _ => l,
        }
    }
    fn group(c: char) -> u8 {
        if c.is_whitespace() {
            0
        } else if c.is_ascii_punctuation() && !"$+<=>^`|~".contains(c) {
            1
        } else if c.is_numeric() {
            3
        } else if c.is_alphabetic() {
            4
        } else {
            2
        }
    }
    let primary = |s: &str| s.chars().map(|c| (group(c), base(c))).collect::<Vec<_>>();
    let secondary = |s: &str| s.chars().map(|c| c.to_lowercase().next().unwrap_or(c)).collect::<Vec<_>>();
    let tertiary = |s: &str| s.chars().map(|c| (c.is_uppercase(), c)).collect::<Vec<_>>();
    primary(a).cmp(&primary(b)).then_with(|| secondary(a).cmp(&secondary(b))).then_with(|| tertiary(a).cmp(&tertiary(b)))
}

/// Matches a stored reference to a vault file by name: the same folder first, then the one
/// sharing the longest folder prefix (then marked ambiguous).
fn resolve(name: &str, from: &str, by_name: &[(String, Vec<String>)]) -> (Option<String>, bool) {
    let list = by_name.iter().find(|(k, _)| *k == name.to_lowercase()).map(|(_, l)| l.as_slice()).unwrap_or(&[]);
    match list.len() {
        0 => return (None, false),
        1 => return (Some(list[0].clone()), false),
        _ => {}
    }
    if let Some(near) = list.iter().find(|p| dir_of(p) == dir_of(from)) {
        return (Some(near.clone()), false);
    }
    let score = |p: &str| dir_of(p).split('/').zip(dir_of(from).split('/')).take_while(|(a, b)| a == b).count();
    let mut sorted = list.to_vec();
    sorted.sort_by(|x, y| score(y).cmp(&score(x)).then_with(|| locale_cmp(x, y)));
    (Some(sorted[0].clone()), true)
}

/// A name reduced to what people mean by it: no extension, case, spaces, dashes or underscores.
fn core_name(name: &str) -> String {
    static EXT: OnceLock<Regex> = OnceLock::new();
    static SEP: OnceLock<Regex> = OnceLock::new();
    let l = name.to_lowercase();
    let no_ext = re(&EXT, r"\.(sldprt|sldasm|slddrw)$").replace(&l, "");
    re(&SEP, r"[\s_\-.]+").replace_all(&no_ext, "").into_owned()
}
fn family(c: &str) -> String {
    static F: OnceLock<Regex> = OnceLock::new();
    re(&F, r"(v|rev|ver)?\d+$").replace(c, "").into_owned()
}
fn number_of(c: &str) -> f64 {
    static N: OnceLock<Regex> = OnceLock::new();
    re(&N, r"(\d+)$").captures(c).and_then(|m| m[1].parse().ok()).unwrap_or(-1.0)
}

/// Edit distance in UTF-16 units, giving up past `max`.
fn distance(a: &str, b: &str, max: usize) -> usize {
    let (a, b): (Vec<u16>, Vec<u16>) = (a.encode_utf16().collect(), b.encode_utf16().collect());
    if a.len().abs_diff(b.len()) > max {
        return max + 1;
    }
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    for i in 1..=a.len() {
        let mut cur = vec![i];
        for j in 1..=b.len() {
            cur.push((prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + usize::from(a[i - 1] != b[j - 1])));
        }
        prev = cur;
    }
    prev[b.len()]
}

/// The vault file a missing reference most likely means: the same name written differently, a
/// newer number of it, or a small typo. Only files of the same kind; the nearest folder wins.
pub fn suggest_for(name: &str, kind: &str, from: &str, candidates: &[String]) -> Option<String> {
    let want = core_name(name);
    let units = |s: &str| s.encode_utf16().count();
    if units(&want) < 2 {
        return None;
    }
    let same: Vec<&String> = candidates.iter().filter(|p| kind_of(p) == Some(kind)).collect();
    let near = |list: Vec<&String>| {
        let mut l = list;
        l.sort_by(|a, b| (dir_of(b) == dir_of(from)).cmp(&(dir_of(a) == dir_of(from))).then_with(|| locale_cmp(a, b)));
        l.first().map(|s| s.to_string())
    };
    let exact: Vec<&String> = same.iter().copied().filter(|p| core_name(name_of(p)) == want).collect();
    if !exact.is_empty() {
        return near(exact);
    }
    let fam = family(&want);
    if units(&fam) >= 3 && fam != want {
        let kin: Vec<&String> = same.iter().copied().filter(|p| family(&core_name(name_of(p))) == fam).collect();
        if !kin.is_empty() {
            let top = kin.iter().map(|p| number_of(&core_name(name_of(p)))).fold(f64::NEG_INFINITY, f64::max);
            return near(kin.into_iter().filter(|p| number_of(&core_name(name_of(p))) == top).collect());
        }
    }
    if units(&want) < 5 {
        return None;
    }
    let max = if units(&want) < 10 { 1 } else { 2 };
    let close: Vec<&String> = same.into_iter().filter(|p| distance(&core_name(name_of(p)), &want, max) <= max).collect();
    if close.is_empty() { None } else { near(close) }
}

/// The structure index as 1.x's buildStructure gives it (JSON in the same key order).
/// `links` and `ignores` are the board items (added files, ignored missing files).
pub fn build_structure(files: &[StructureInput], links: &[Value], ignores: &[Value]) -> Value {
    let mut by_name: Vec<(String, Vec<String>)> = Vec::new();
    for f in files {
        if kind_of(&f.path).is_none() && !foreign_model(&f.path) {
            continue;
        }
        let k = name_of(&f.path).to_lowercase();
        match by_name.iter_mut().find(|(n, _)| *n == k) {
            Some(e) => e.1.push(f.path.clone()),
            None => by_name.push((k, vec![f.path.clone()])),
        }
    }
    let all_paths: std::collections::HashSet<&str> = files.iter().map(|f| f.path.as_str()).collect();
    let mut nodes = Map::new();
    let mut used_in = Map::new();
    let mut drawings = Map::new();
    for f in files {
        let Some(kind) = kind_of(&f.path) else { continue };
        let state = match &f.read {
            None => "notDownloaded",
            Some(r) if r.readable => "ok",
            Some(_) => "unreadable",
        };
        let refs: &[SwReference] = if kind == "part" { &[] } else { f.read.as_ref().map_or(&[], |r| r.references.as_slice()) };
        let mut children: Vec<Value> = refs
            .iter()
            .filter(|r| r.kind != "drawing")
            .map(|r| {
                let name = interconnect_source(&r.name).unwrap_or_else(|| r.name.clone());
                let (path, ambiguous) = resolve(&name, &f.path, &by_name);
                let mut c = json!({ "path": path });
                if ambiguous {
                    c["ambiguous"] = json!(true);
                }
                c["name"] = json!(name);
                c["kind"] = json!(r.kind);
                c["quantity"] = json!(r.quantity);
                c["excludedFromBom"] = json!(r.excluded_from_bom);
                c
            })
            .collect();
        let mut ignored = Vec::new();
        if kind == "assembly" {
            for g in ignores.iter().filter(|g| g["assembly"] == f.path.as_str()) {
                let gname = g["name"].as_str().unwrap_or("").to_lowercase();
                let before = children.len();
                children.retain(|c| !c["path"].is_null() || c["name"].as_str().unwrap_or("").to_lowercase() != gname);
                if children.len() < before {
                    ignored.push(json!({ "id": g["id"], "name": g["name"] }));
                }
            }
            for l in links {
                let lp = l["path"].as_str().unwrap_or("");
                let lk = kind_of(lp);
                if l["assembly"] != f.path.as_str() || matches!(lk, None | Some("drawing")) || lp == f.path || !all_paths.contains(lp) || children.iter().any(|c| c["path"] == lp) {
                    continue;
                }
                children.push(json!({ "path": lp, "name": name_of(lp), "kind": lk, "quantity": l["quantity"], "excludedFromBom": false, "link": l["id"] }));
            }
        }
        if children.iter().any(|c| c["path"].is_null()) {
            let sw_files: Vec<String> = files.iter().map(|x| x.path.clone()).filter(|x| kind_of(x).is_some() && *x != f.path).collect();
            let shows_assembly = kind == "drawing" && children.iter().any(|c| !c["path"].is_null() && c["kind"] == "assembly");
            for c in children.iter_mut().filter(|c| c["path"].is_null()) {
                if let Some(s) = suggest_for(c["name"].as_str().unwrap_or(""), c["kind"].as_str().unwrap_or(""), &f.path, &sw_files) {
                    c["suggestion"] = json!(s);
                }
                if shows_assembly && c["kind"] == "part" {
                    c["outdated"] = json!(true);
                }
            }
        }
        for c in &children {
            let Some(cp) = c["path"].as_str().filter(|cp| *cp != f.path) else { continue };
            let map = if kind == "drawing" { &mut drawings } else { &mut used_in };
            let list = map.entry(cp.to_string()).or_insert_with(|| json!([])).as_array_mut().unwrap();
            if !list.iter().any(|x| x == f.path.as_str()) {
                list.push(json!(f.path));
            }
        }
        let mut node = json!({ "path": f.path, "kind": kind, "state": state, "children": children });
        if !ignored.is_empty() {
            node["ignored"] = json!(ignored);
        }
        if let Some(p) = f.read.as_ref().and_then(|r| r.properties.as_ref()).filter(|p| !p.is_empty()) {
            node["properties"] = Value::Object(p.clone());
        }
        nodes.insert(f.path.clone(), node);
    }
    for map in [&mut used_in, &mut drawings] {
        for list in map.values_mut() {
            list.as_array_mut().unwrap().sort_by(|a, b| locale_cmp(a.as_str().unwrap_or(""), b.as_str().unwrap_or("")));
        }
    }
    let mut roots: Vec<String> = nodes
        .values()
        .filter(|n| n["kind"] == "assembly" && used_in.get(n["path"].as_str().unwrap_or("")).and_then(Value::as_array).is_none_or(|l| l.is_empty()))
        .map(|n| n["path"].as_str().unwrap_or("").to_string())
        .collect();
    roots.sort_by(|a, b| locale_cmp(name_of(a), name_of(b)).then_with(|| locale_cmp(a, b)));
    json!({ "nodes": nodes, "usedIn": used_in, "drawings": drawings, "roots": roots, "staleDrawings": {} })
}
