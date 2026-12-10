//! Reads what MiniVault needs from SolidWorks files, without SolidWorks: which files an assembly
//! or drawing uses (and how many of each), the preview picture, and the custom properties.
//! Ported from src/core/solidworks.ts.
//!
//! SolidWorks 2015 and later store a file as a series of sections. Each starts with the bytes
//! 14 00 06 00 08 00, then five 32-bit little-endian numbers (two unused, the compressed size,
//! the uncompressed size, the length of the name), the name, and the data packed with raw
//! deflate. Sections that do not unpack cleanly are skipped. Older files give no result.

use crate::structure::kind_of;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::sync::OnceLock;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwReference {
    /// File name as stored, e.g. "Bolt.SLDPRT".
    pub name: String,
    /// The full path as stored, e.g. "E:\\Project\\Bolt.SLDPRT".
    pub stored_path: String,
    pub kind: String,
    /// Number of components that use it (suppressed ones are not counted).
    pub quantity: u64,
    /// Every component that uses it is excluded from the bill of materials.
    pub excluded_from_bom: bool,
}

#[derive(Clone, Debug, Default)]
pub struct SwInfo {
    pub readable: bool,
    pub references: Vec<SwReference>,
    pub preview: Option<Vec<u8>>,
    /// Custom properties: the file's own, overridden by those of the first configuration.
    pub properties: Option<Map<String, Value>>,
}

const MARKER: [u8; 6] = [0x14, 0x00, 0x06, 0x00, 0x08, 0x00];
const PNG_START: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_SECTION: usize = 256 * 1024 * 1024;

fn find(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if from > hay.len() || needle.is_empty() {
        return None;
    }
    hay[from..].windows(needle.len()).position(|w| w == needle).map(|p| p + from)
}

fn u32le(b: &[u8], at: usize) -> usize {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]]) as usize
}

/// Unpacks every section that can be unpacked.
pub fn sections(file: &[u8]) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let mut next = find(file, &MARKER, 0);
    while let Some(m) = next {
        if m + 26 > file.len() {
            break;
        }
        let (compressed, size, name_len) = (u32le(file, m + 14), u32le(file, m + 18), u32le(file, m + 22));
        let start = m + 26 + name_len;
        let mut resume = m + 1;
        if !(name_len > 1024 || compressed == 0 || size == 0 || size > MAX_SECTION || start + compressed > file.len()) {
            if let Ok(data) = miniz_oxide::inflate::decompress_to_vec_with_limit(&file[start..start + compressed], size) {
                if data.len() == size {
                    out.push(data);
                    resume = start + compressed;
                }
            }
        }
        next = find(file, &MARKER, resume);
    }
    out
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).unwrap())
}

fn attrs(tag: &str) -> Map<String, Value> {
    static A: OnceLock<Regex> = OnceLock::new();
    let mut out = Map::new();
    for c in re(&A, r#"([A-Za-z0-9_]+)="([^"]*)""#).captures_iter(tag) {
        out.insert(c[1].to_string(), Value::String(decode_xml(&c[2])));
    }
    out
}

fn attr<'a>(m: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

pub fn decode_xml(s: &str) -> String {
    static E: OnceLock<Regex> = OnceLock::new();
    re(&E, r"(?i)&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);")
        .replace_all(s, |c: &regex::Captures| {
            let l = c[1].to_lowercase();
            match l.as_str() {
                "lt" => "<".into(),
                "gt" => ">".into(),
                "quot" => "\"".into(),
                "apos" => "'".into(),
                "amp" => "&".into(),
                _ => {
                    let n = if let Some(h) = l.strip_prefix("#x") { u32::from_str_radix(h, 16).ok() } else { l[1..].parse().ok() };
                    n.and_then(char::from_u32).map(String::from).unwrap_or_else(|| c[0].to_string())
                }
            }
        })
        .into_owned()
}

fn base_name(p: &str) -> &str {
    p.rsplit(['\\', '/']).next().unwrap_or(p)
}

/// Reads the reference list from the XML section. `self_name` is this file's own name. Only the
/// components placed in an assembly itself are listed, so parts of a sub-assembly appear under it.
pub fn parse_reference_xml(xml: &str, self_name: &str) -> Vec<SwReference> {
    static FILE: OnceLock<Regex> = OnceLock::new();
    static MODEL: OnceLock<Regex> = OnceLock::new();
    static REF: OnceLock<Regex> = OnceLock::new();
    let ref_re = re(&REF, r"<swReference\b[^>]*>");
    // id -> (path, kind), in the order of the file.
    let mut files: Vec<(String, String, Option<String>)> = Vec::new();
    for m in re(&FILE, r"<swFile\b[^>]*>").find_iter(xml) {
        let a = attrs(m.as_str());
        let (Some(id), Some(path)) = (attr(&a, "id").filter(|s| !s.is_empty()), attr(&a, "swPath").filter(|s| !s.is_empty())) else { continue };
        let kind = match attr(&a, "swDocType") {
            Some("ASSEMBLY") => Some("assembly"),
            Some("PART") => Some("part"),
            Some("DRAWING") => Some("drawing"),
            _ => kind_of(path),
        };
        let entry = (id.to_string(), path.to_string(), kind.map(str::to_string));
        match files.iter_mut().find(|f| f.0 == id) {
            Some(f) => *f = entry,
            None => files.push(entry),
        }
    }
    let self_lower = self_name.to_lowercase();
    let mut model_file: Vec<(String, String)> = Vec::new();
    let mut placed: Vec<(String, Vec<String>)> = Vec::new();
    for c in re(&MODEL, r"<swModel\b([^>]*?)(?:/>|>([\s\S]*?)</swModel>)").captures_iter(xml) {
        let a = attrs(&c[1]);
        let (Some(id), Some(file)) = (attr(&a, "id").filter(|s| !s.is_empty()), attr(&a, "swFileRef").filter(|s| !s.is_empty())) else { continue };
        let refs: Vec<String> = c.get(2).map(|b| ref_re.find_iter(b.as_str()).map(|r| r.as_str().to_string()).collect()).unwrap_or_default();
        set(&mut model_file, id, file.to_string());
        set(&mut placed, id, refs);
    }
    let file_path = |id: &str| files.iter().find(|f| f.0 == id).map(|f| f.1.as_str());
    let get_placed = |id: &str| placed.iter().find(|p| p.0 == id).map(|p| &p.1);
    let mut root = model_file.iter().find(|(_, f)| base_name(file_path(f).unwrap_or("")).to_lowercase() == self_lower).map(|(id, _)| id.clone());
    if kind_of(self_name) != Some("assembly") {
        root = None;
    } else if root.as_deref().and_then(get_placed).is_none_or(|r| r.is_empty()) {
        let used: Vec<String> = ref_re.find_iter(xml).filter_map(|r| attr(&attrs(r.as_str()), "swModelRef").map(str::to_string)).collect();
        let tops: Vec<&String> = placed.iter().filter(|(id, refs)| !refs.is_empty() && !used.contains(id)).map(|(id, _)| id).collect();
        root = if tops.len() == 1 { Some(tops[0].clone()) } else { None };
    }
    let components: Vec<String> = match &root {
        Some(r) => get_placed(r).cloned().unwrap_or_default(),
        None => ref_re.find_iter(xml).map(|r| r.as_str().to_string()).collect(),
    };
    // file id -> (quantity, in the BOM)
    let mut count: Vec<(String, u64, u64)> = Vec::new();
    for tag in &components {
        let a = attrs(tag);
        if attr(&a, "swIsVirtualComponent") == Some("YES") {
            continue;
        }
        let Some(file_id) = model_file.iter().find(|(m, _)| m == attr(&a, "swModelRef").unwrap_or("")).map(|(_, f)| f.clone()) else { continue };
        let i = match count.iter().position(|c| c.0 == file_id) {
            Some(i) => i,
            None => {
                count.push((file_id, 0, 0));
                count.len() - 1
            }
        };
        if attr(&a, "swSuppressed") != Some("YES") {
            count[i].1 += 1;
            if attr(&a, "swExcludeFromBOM") != Some("YES") {
                count[i].2 += 1;
            }
        }
    }
    let mut out = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for (id, path, kind) in &files {
        let name = base_name(path);
        let c = count.iter().find(|c| &c.0 == id);
        if root.is_some() && c.is_none() {
            continue; // inside a sub-assembly
        }
        let Some(kind) = kind else { continue };
        let lower = name.to_lowercase();
        if lower == self_lower || seen.contains(&lower) {
            continue;
        }
        seen.push(lower);
        out.push(SwReference {
            name: name.to_string(),
            stored_path: path.clone(),
            kind: kind.clone(),
            quantity: c.map_or(0, |c| c.1),
            excluded_from_bom: c.is_some_and(|c| c.1 > 0 && c.2 == 0),
        });
    }
    out
}

fn set<T>(list: &mut Vec<(String, T)>, id: &str, v: T) {
    match list.iter_mut().find(|e| e.0 == id) {
        Some(e) => e.1 = v,
        None => list.push((id.to_string(), v)),
    }
}

fn find_preview(data: &[Vec<u8>]) -> Option<Vec<u8>> {
    let mut best: Option<&[u8]> = None;
    for d in data {
        let mut at = find(d, &PNG_START, 0);
        while let Some(i) = at {
            let Some(end) = find(d, b"IEND", i) else { break };
            let png = &d[i..(end + 8).min(d.len())];
            if best.is_none_or(|b| png.len() > b.len()) {
                best = Some(png);
            }
            at = find(d, &PNG_START, i + 1);
        }
    }
    best.map(<[u8]>::to_vec)
}

const NS_CUSTOM: &str = "officeDocument/2006/custom-properties";
const NS_CONFIG: &str = "solidworks.com/config-properties";
const NS_INFO: &str = "SolidworksInformation-properties";

/// The named properties of one property XML document, in the order of the file.
pub fn parse_property_xml(xml: &str) -> Vec<(String, String)> {
    static SEC: OnceLock<Regex> = OnceLock::new();
    static PROP: OnceLock<Regex> = OnceLock::new();
    static TAIL: OnceLock<Regex> = OnceLock::new();
    let mut out: Vec<(String, String)> = Vec::new();
    for sec in re(&SEC, r"<propertySection\b([^>]*)>([\s\S]*?)</propertySection>").captures_iter(xml) {
        if !sec[1].contains("name=\"UserDefinedProperties\"") {
            continue;
        }
        let body = &sec[2];
        let mut from = 0;
        // <property …>\s*<vt:T>value</vt:T>\s*</property> (the regex crate has no back-references).
        while let Some(c) = re(&PROP, r"<property\b([^>]*)>\s*<vt:([A-Za-z0-9_]+)>").captures_at(body, from) {
            let m = c.get(0).unwrap();
            let close = format!("</vt:{}>", &c[2]);
            let mut search = m.end();
            let mut found = None;
            while let Some(p) = body[search..].find(&close).map(|p| p + search) {
                if let Some(t) = re(&TAIL, r"^\s*</property>").find(&body[p + close.len()..]) {
                    found = Some((p, p + close.len() + t.end()));
                    break;
                }
                search = p + 1;
            }
            let Some((value_end, end)) = found else {
                from = m.start() + 1;
                continue;
            };
            from = end;
            let Some(name) = attr(&attrs(&c[1]), "name").map(|n| n.trim().to_string()).filter(|n| !n.is_empty()) else { continue };
            let value = decode_xml(&body[m.end()..value_end]).trim().to_string();
            set(&mut out, &name, value);
        }
    }
    out
}

/// Custom properties of a file. A link to a SolidWorks value ("SW-Material@Part.SLDPRT") is
/// replaced by that value when the file stores it, and left out otherwise.
pub fn read_properties(xmls: &[String]) -> Option<Map<String, Value>> {
    static LINK: OnceLock<Regex> = OnceLock::new();
    static QUOTED: OnceLock<Regex> = OnceLock::new();
    let mut custom: Vec<Vec<(String, String)>> = Vec::new();
    let mut config: Option<Vec<(String, String)>> = None;
    let mut info: Vec<(String, String)> = Vec::new();
    for xml in xmls {
        let head: String = xml.chars().take(600).collect();
        if head.contains(NS_CUSTOM) {
            custom.push(parse_property_xml(xml));
        } else if head.contains(NS_CONFIG) {
            if config.is_none() {
                config = Some(parse_property_xml(xml));
            }
        } else if head.contains(NS_INFO) {
            info = parse_property_xml(xml);
        }
    }
    if custom.is_empty() && config.is_none() {
        return None;
    }
    let mut merged: Vec<(String, String)> = Vec::new();
    for (k, v) in custom.into_iter().flatten().chain(config.unwrap_or_default()) {
        set(&mut merged, &k, v);
    }
    let mut out = Map::new();
    for (k, v) in merged {
        let value = match re(&LINK, r#"^"?(SW-[^@"]+)@[^"]*"?$"#).captures(&v) {
            Some(l) => info.iter().find(|(n, _)| *n == l[1]).map(|(_, v)| v.clone()).unwrap_or_default(),
            None => re(&QUOTED, r#"^"(.*)"$"#).replace(&v, "$1").into_owned(),
        };
        if !value.is_empty() {
            out.insert(k, Value::String(value));
        }
    }
    Some(out)
}

/// Bytes read as Latin-1, one character per byte (Buffer.toString('latin1')).
fn latin1(b: &[u8]) -> String {
    b.iter().map(|&c| c as char).collect()
}

/// Reads references, preview and properties from the contents of a SolidWorks file named `name`.
pub fn read_solidworks(file: &[u8], name: &str) -> SwInfo {
    let data = sections(file);
    if data.is_empty() {
        return SwInfo::default();
    }
    let mut references: Option<Vec<SwReference>> = None;
    let mut property_xml = Vec::new();
    for d in &data {
        if references.is_none() {
            if let Some(start) = find(d, b"<swSolidWorks", 0) {
                let end = find(d, b"</swSolidWorks>", start).map_or(d.len(), |e| e + 15);
                references = Some(parse_reference_xml(&String::from_utf8_lossy(&d[start..end]), base_name(name)));
                continue;
            }
        }
        if d.len() < 4 * 1024 * 1024 && latin1(&d[..d.len().min(200)]).contains("<?xml") && find(d, b"<propertySection", 0).is_some() {
            property_xml.push(String::from_utf8_lossy(d).into_owned());
        }
    }
    SwInfo { readable: true, references: references.unwrap_or_default(), preview: find_preview(&data), properties: read_properties(&property_xml) }
}
