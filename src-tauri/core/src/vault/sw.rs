//! SolidWorks files in the vault: reading them (with a cache shared with 1.x in
//! .git/minivault/solidworks.json), previews, the product structure, and file summaries on the
//! board for computers that do not have the files. Ported from src/core/vault.ts.

use super::{latest_letter, split_z, Res, Vault};
use crate::picture;
use crate::solidworks::{read_solidworks, SwReference};
use crate::structure::{build_structure, kind_of, StructureInput, StructureRead};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::OnceLock;

/// 3: only the components placed in the assembly itself.
const SW_CACHE_VERSION: u64 = 3;
/// 2: an assembly lists only its own components.
pub const SUMMARY_VERSION: u64 = 2;
/// Previews larger than this are left out of file summaries.
const MAX_SUMMARY_PREVIEW: usize = 48 * 1024;

fn blob_ok(b: &str) -> bool {
    static B: OnceLock<Regex> = OnceLock::new();
    B.get_or_init(|| Regex::new(r"^[0-9a-f]{40,64}$").unwrap()).is_match(b)
}

fn is_summary(v: &Value) -> bool {
    ["part", "assembly", "drawing"].contains(&v["kind"].as_str().unwrap_or(""))
        && v["readable"].is_boolean()
        && v["references"].as_array().is_some_and(|a| a.iter().all(|r| r["name"].is_string() && r["quantity"].is_number()))
        && v.get("preview").is_none_or(Value::is_string)
        && v.get("properties").is_none_or(|p| p.is_object() || p.is_array() || p.is_null())
}

fn references_of(v: &Value) -> Vec<SwReference> {
    serde_json::from_value(v.clone()).unwrap_or_else(|_| {
        // A summary from another version may lack fields: keep what is there.
        v.as_array()
            .into_iter()
            .flatten()
            .map(|r| SwReference {
                name: r["name"].as_str().unwrap_or("").into(),
                stored_path: r["storedPath"].as_str().unwrap_or("").into(),
                kind: r["kind"].as_str().unwrap_or("").into(),
                quantity: r["quantity"].as_f64().unwrap_or(0.0) as u64,
                excluded_from_bom: r["excludedFromBom"] == json!(true),
            })
            .collect()
    })
}

fn properties_of(v: &Value) -> Option<Map<String, Value>> {
    v.as_object().cloned()
}

impl Vault {
    fn sw_cache_path(&self) -> PathBuf {
        self.dir.join(".git").join("minivault").join("solidworks.json")
    }

    fn preview_path(&self, p: &str, key: &str) -> PathBuf {
        self.dir.join(".git").join("minivault").join("previews").join(format!("{}.png", picture::sha1_hex(format!("{p}\0{key}").as_bytes())))
    }

    /// Reads a SolidWorks file in the working folder, or takes the result from the cache if it is
    /// unchanged (same size and time).
    fn read_sw(&self, p: &str) -> Option<Value> {
        let abs = self.dir.join(p);
        let meta = std::fs::metadata(&abs).ok()?;
        let mtime = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as f64 / 1e6).unwrap_or(0.0);
        let key = format!("{}:{}", meta.len(), mtime.round() as i64);
        let mut cache = self.sw_cache.lock().unwrap_or_else(|e| e.into_inner());
        let cache = cache.get_or_insert_with(|| {
            std::fs::read_to_string(self.sw_cache_path()).ok().and_then(|t| serde_json::from_str::<Map<String, Value>>(&t).ok()).unwrap_or_default()
        });
        let hit = cache.get(p).cloned();
        if let Some(h) = &hit {
            if h["key"] == key.as_str() && h["v"] == json!(SW_CACHE_VERSION) {
                return Some(h.clone());
            }
        }
        let info = std::fs::read(&abs).map(|b| read_solidworks(&b, p)).unwrap_or_default();
        if let Some(png) = &info.preview {
            let pp = self.preview_path(p, &key);
            let _ = std::fs::create_dir_all(pp.parent().unwrap());
            let _ = std::fs::write(&pp, png);
        }
        if let Some(h) = &hit {
            if h["preview"] == json!(true) && h["key"] != key.as_str() {
                let _ = std::fs::remove_file(self.preview_path(p, h["key"].as_str().unwrap_or("")));
            }
        }
        let mut entry = json!({ "key": key, "readable": info.readable, "references": info.references, "preview": info.preview.is_some() });
        if let Some(props) = info.properties {
            entry["properties"] = Value::Object(props);
        }
        entry["v"] = json!(SW_CACHE_VERSION);
        cache.insert(p.to_string(), entry.clone());
        Some(entry)
    }

    /// Writes the cache, forgetting files that are gone.
    fn save_sw_cache(&self, existing: &HashSet<String>) {
        let mut guard = self.sw_cache.lock().unwrap_or_else(|e| e.into_inner());
        let Some(cache) = guard.as_mut() else { return };
        let gone: Vec<String> = cache.keys().filter(|k| !existing.contains(*k)).cloned().collect();
        for p in gone {
            if let Some(e) = cache.shift_remove(&p) {
                if e["preview"] == json!(true) {
                    let _ = std::fs::remove_file(self.preview_path(&p, e["key"].as_str().unwrap_or("")));
                }
            }
        }
        let f = self.sw_cache_path();
        let _ = std::fs::create_dir_all(f.parent().unwrap());
        let _ = crate::files::write_atomic(&f, &serde_json::to_string(cache).unwrap());
    }

    fn ls_tagged(&self) -> Res<Vec<(char, String)>> {
        Ok(split_z(&self.g(&["ls-files", "-z", "-t"])?.stdout).into_iter().filter(|e| e.len() > 2).map(|e| (e.chars().next().unwrap(), e[2..].to_string())).collect())
    }

    /// Content id of each path in the index (files brought up to date on their own are newer than HEAD).
    fn index_blobs(&self, paths: &[String]) -> Res<HashMap<String, String>> {
        static E: OnceLock<Regex> = OnceLock::new();
        let mut out = HashMap::new();
        if paths.is_empty() {
            return Ok(out);
        }
        let mut args = vec!["ls-files", "-s", "-z", "--"];
        args.extend(paths.iter().map(String::as_str));
        for e in split_z(&self.g_soft(&args)?.stdout) {
            if let Some(c) = E.get_or_init(|| Regex::new(r"(?s)^\d+ ([0-9a-f]+) 0\t(.*)$").unwrap()).captures(&e) {
                out.insert(c[2].to_string(), c[1].to_string());
            }
        }
        Ok(out)
    }

    // ----- Summaries on the board -----

    /// Blobs that have a summary on the server. `refresh` = download the newest board first.
    fn summary_blobs(&self, refresh: bool) -> HashSet<String> {
        if refresh {
            let _ = self.board_fetch(); // offline: use the last download
        }
        let Some(head) = self.board_head() else { return HashSet::new() };
        static S: OnceLock<Regex> = OnceLock::new();
        let re = S.get_or_init(|| Regex::new(r"^summaries/([0-9a-f]+)\.json$").unwrap());
        self.g_soft(&["ls-tree", "--name-only", &head, "summaries/"])
            .map(|r| r.stdout.split('\n').filter_map(|f| re.captures(f).map(|c| c[1].to_string())).collect())
            .unwrap_or_default()
    }

    /// The summaries of these blobs that exist (from the last download).
    fn read_summaries(&self, blobs: &[String]) -> HashMap<String, Value> {
        let mut out = HashMap::new();
        let list: Vec<&String> = blobs.iter().filter(|b| blob_ok(b)).collect();
        let Some(head) = self.board_head() else { return out };
        if list.is_empty() {
            return out;
        }
        let input: String = list.iter().map(|b| format!("{head}:summaries/{b}.json\n")).collect();
        let Ok(text) = self.run_input(&["cat-file", "--batch"], &input) else { return out };
        for (b, t) in list.iter().zip(super::board::parse_batch(&text, list.len())) {
            if let Some(v) = t.and_then(|t| serde_json::from_str::<Value>(&t).ok()).filter(is_summary) {
                out.insert(b.to_string(), v);
            }
        }
        out
    }

    /// Summaries of these blobs, from memory or the last downloaded board.
    fn summaries(&self, blobs: &[String]) -> HashMap<String, Value> {
        let want: Vec<String> = {
            let cache = self.summary_cache.lock().unwrap();
            let mut seen = HashSet::new();
            blobs.iter().filter(|b| !cache.contains_key(*b) && seen.insert((*b).clone())).cloned().collect()
        };
        if !want.is_empty() {
            let mut at = self.summary_fetched_at.lock().unwrap();
            if crate::now_ms() - *at > 30_000 {
                // Some are missing: someone may have shared them since the last download.
                *at = crate::now_ms();
                drop(at);
                self.summary_blobs(true);
            }
            let found = self.read_summaries(&want);
            self.summary_cache.lock().unwrap().extend(found);
        }
        let cache = self.summary_cache.lock().unwrap();
        blobs.iter().filter_map(|b| cache.get(b).map(|s| (b.clone(), s.clone()))).collect()
    }

    /// Shares a summary (references, properties, small preview) of every SolidWorks file on this
    /// computer that is unchanged since its last check-in and has none yet. Returns how many were
    /// added (at most 200 per call).
    pub fn publish_summaries(&self) -> Res<usize> {
        if self.is_view_only() {
            return Ok(0);
        }
        let have = self.summary_blobs(true);
        let items: Vec<(String, Value)> = self.serial(|| {
            let mut out: Vec<(String, Value)> = Vec::new();
            let ls = self.ls_tagged()?;
            let (modified, _) = self.dirty_files()?;
            let local: Vec<String> = ls.iter().filter(|(t, p)| *t != 'S' && kind_of(p).is_some() && !modified.contains(p)).map(|(_, p)| p.clone()).collect();
            if local.is_empty() {
                return Ok(out);
            }
            let blobs = self.index_blobs(&local)?;
            // Assemblies summarized by older versions also list their sub-assemblies' parts: redo them.
            let shared: Vec<String> = local.iter().filter(|p| kind_of(p) == Some("assembly")).filter_map(|p| blobs.get(p)).filter(|b| have.contains(*b)).cloned().collect();
            let old: HashSet<String> = if shared.is_empty() {
                HashSet::new()
            } else {
                self.read_summaries(&shared).into_iter().filter(|(_, s)| s["v"].as_u64().unwrap_or(1) < SUMMARY_VERSION).map(|(b, _)| b).collect()
            };
            for p in &local {
                let Some(blob) = blobs.get(p) else { continue };
                if (have.contains(blob) && !old.contains(blob)) || out.iter().any(|(b, _)| b == blob) {
                    continue;
                }
                let Some(e) = self.read_sw(p) else { continue };
                let mut sum = json!({ "kind": kind_of(p), "readable": e["readable"], "references": e["references"], "v": SUMMARY_VERSION });
                if e["properties"].as_object().is_some_and(|m| !m.is_empty()) {
                    sum["properties"] = e["properties"].clone();
                }
                if e["preview"] == json!(true) {
                    if let Ok(raw) = std::fs::read(self.preview_path(p, e["key"].as_str().unwrap_or(""))) {
                        // 1.x shares a 200 pixels wide JPEG; v2 shares PNG, smaller if needed.
                        if let Some(small) = [200, 150, 100].iter().filter_map(|w| picture::shrink(&raw, *w)).find(|s| s.len() <= MAX_SUMMARY_PREVIEW) {
                            use base64::Engine;
                            sum["preview"] = json!(base64::engine::general_purpose::STANDARD.encode(small));
                        }
                    }
                }
                out.push((blob.clone(), sum));
                if out.len() >= 200 {
                    break; // the rest next time
                }
            }
            self.save_sw_cache(&ls.iter().map(|(_, p)| p.clone()).collect());
            Ok(out)
        })?;
        if items.is_empty() {
            return Ok(0);
        }
        let list: Vec<(String, Value)> = items.into_iter().filter(|(b, _)| blob_ok(b)).collect();
        self.board_write_if(&format!("Add file summaries ({})", list.len()), |_| {
            Ok((list.iter().map(|(b, d)| (format!("summaries/{b}.json"), d.clone())).collect(), vec![]))
        }, |parent| {
            // Ones already on the server are left, except assemblies (see SUMMARY_VERSION).
            if parent.is_none() {
                return true;
            }
            let have = self.summary_blobs(false);
            list.iter().any(|(b, d)| !have.contains(b) || d["kind"] == "assembly")
        })?;
        self.summary_cache.lock().unwrap().extend(list.iter().cloned());
        Ok(list.len())
    }

    // ----- Structure and previews -----

    /// The product structure of all SolidWorks files in the vault (StructureIndex in 1.x).
    pub fn structure(&self) -> Res<Value> {
        self.serial(|| {
            let ls = self.ls_tagged()?;
            let (_, untracked) = self.dirty_files()?;
            let mut all: Vec<(String, bool)> = ls.iter().map(|(t, p)| (p.clone(), *t != 'S')).collect();
            let mut extra: Vec<&String> = untracked.iter().collect();
            extra.sort();
            all.extend(extra.into_iter().map(|p| (p.clone(), true)));
            let sw: Vec<&(String, bool)> = all.iter().filter(|(p, _)| kind_of(p).is_some()).collect();
            let remote: Vec<String> = sw.iter().filter(|(_, l)| !l).map(|(p, _)| p.clone()).collect();
            let remote_blobs = if remote.is_empty() { HashMap::new() } else { self.blobs(self.upstream_or_head(), &remote)? };
            let sums = self.summaries(&remote_blobs.values().cloned().collect::<Vec<_>>());
            let mut input = Vec::new();
            for (p, local) in &sw {
                let read = if *local {
                    self.read_sw(p).map(|e| StructureRead { readable: e["readable"] == json!(true), references: references_of(&e["references"]), properties: properties_of(&e["properties"]) })
                } else {
                    remote_blobs.get(p).and_then(|b| sums.get(b)).map(|s| StructureRead {
                        readable: s["readable"] == json!(true),
                        references: references_of(&s["references"]),
                        properties: properties_of(&s["properties"]),
                    })
                };
                input.push(StructureInput { path: p.clone(), read });
            }
            self.save_sw_cache(&sw.iter().map(|(p, _)| p.clone()).collect());
            // Added files and ignored missing files (from the last download of the board).
            let board = self.board_read(self.board_head().as_deref()).unwrap_or_default();
            let mut index = build_structure(&input, &board.links, &board.ignores);

            // Drawings released before their model changed.
            let revs = self.revisions()?;
            let rref = self.upstream_or_head();
            let drawings: Vec<(String, Vec<String>)> = index["nodes"]
                .as_object()
                .unwrap()
                .values()
                .filter(|n| n["kind"] == "drawing")
                .map(|n| (n["path"].as_str().unwrap_or("").to_string(), n["children"].as_array().unwrap().iter().filter_map(|c| c["path"].as_str().map(str::to_string)).collect()))
                .collect();
            for (d, models) in drawings {
                let Some(list) = revs.get(&d).filter(|l| !l.is_empty()) else { continue };
                if models.is_empty() {
                    continue;
                }
                let letter = latest_letter(list.iter().map(|(l, _)| l.as_str()));
                let commit = list.iter().find(|(l, _)| *l == letter).map(|(_, c)| c.clone()).unwrap_or_default();
                let now = self.blobs(rref, &models)?;
                let mut changed = Vec::new();
                for m in &models {
                    let then_path = self.path_at(m, &commit)?;
                    let then = self.blobs(&commit, &[then_path])?.into_values().next();
                    if let Some(n) = now.get(m) {
                        if Some(n) != then.as_ref() {
                            changed.push(m.clone());
                        }
                    }
                }
                if !changed.is_empty() {
                    index["staleDrawings"][d] = json!(changed);
                }
            }
            Ok(index)
        })
    }

    /// What one version of a file holds (references, properties, preview, size), read from that
    /// version. A copy that only views the vault uses the shared summary and the LFS pointer.
    pub fn version_info(&self, p: &str, commit: &str) -> Res<(Value, Option<Vec<u8>>)> {
        self.serial(|| {
            if self.is_view_only() {
                let at = self.path_at(p, commit)?;
                let blob = self.blobs(commit, &[at])?.into_values().next();
                let sum = blob.as_ref().and_then(|b| self.summaries(std::slice::from_ref(b)).remove(b));
                let pointer = match &blob {
                    Some(b) => self.g_soft(&["cat-file", "-p", b])?.stdout,
                    None => String::new(),
                };
                let size = pointer.lines().find_map(|l| l.strip_prefix("size ").and_then(|n| n.parse::<u64>().ok())).unwrap_or(0);
                let s = sum.unwrap_or(Value::Null);
                use base64::Engine;
                let preview = s["preview"].as_str().and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok());
                let props = if s["properties"].is_object() { s["properties"].clone() } else { json!({}) };
                let refs = if s["references"].is_array() { s["references"].clone() } else { json!([]) };
                return Ok((json!({ "readable": s["readable"] == json!(true), "references": refs, "properties": props, "size": size }), preview));
            }
            let tmp = std::env::temp_dir().join(format!("minivault-v-{}-{}", std::process::id(), crate::now_ms()));
            std::fs::create_dir_all(&tmp)?;
            let r = (|| {
                let file = tmp.join(p.rsplit('/').next().unwrap_or(p));
                self.extract(p, commit, &file, false)?;
                let buf = std::fs::read(&file)?;
                let info = if kind_of(p).is_some() { read_solidworks(&buf, p) } else { Default::default() };
                let props = info.properties.map(Value::Object).unwrap_or_else(|| json!({}));
                Ok((json!({ "readable": info.readable, "references": info.references, "properties": props, "size": buf.len() }), info.preview))
            })();
            let _ = std::fs::remove_dir_all(&tmp);
            r
        })
    }

    /// The preview picture stored in a SolidWorks file (PNG), or None.
    pub fn preview(&self, p: &str) -> Res<Option<Vec<u8>>> {
        if kind_of(p).is_none() {
            return Ok(None);
        }
        if !self.dir.join(p).exists() {
            let blob = self.blobs(self.upstream_or_head(), &[p.to_string()])?.remove(p);
            let sum = blob.and_then(|b| self.summaries(std::slice::from_ref(&b)).remove(&b));
            use base64::Engine;
            return Ok(sum.and_then(|s| s["preview"].as_str().and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok())));
        }
        let Some(e) = self.read_sw(p) else { return Ok(None) };
        if e["preview"] != json!(true) {
            return Ok(None);
        }
        if let Ok(b) = std::fs::read(self.preview_path(p, e["key"].as_str().unwrap_or(""))) {
            return Ok(Some(b));
        }
        // The picture is gone: read the file again.
        if let Some(c) = self.sw_cache.lock().unwrap().as_mut() {
            c.shift_remove(p);
        }
        let Some(again) = self.read_sw(p).filter(|a| a["preview"] == json!(true)) else { return Ok(None) };
        Ok(std::fs::read(self.preview_path(p, again["key"].as_str().unwrap_or(""))).ok())
    }
}
