// Read-only port of Vault.status() from src/core/vault.ts: the same Git calls and the same
// FileEntry fields, so the UI's file list is filled exactly as in 1.x. Nothing in the vault is
// changed (no `lfs install`, no `git config`, no chmod, no merge); a fetch only updates
// remote-tracking refs, as 1.x does on every refresh.

use crate::git::{git, git_ok, split_z};
use base64::Engine;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;

const UPSTREAM: &str = "origin/main";
const LOCKABLE: [&str; 6] = ["sldprt", "sldasm", "slddrw", "step", "stp", "pdf"];
const REV_LETTERS: &str = "ABCDEFGHJKLMNPRTUVWY";

pub struct Lock {
    id: String,
    path: String,
    owner: String,
    locked_at: String,
}

fn is_lockable(p: &str) -> bool {
    let ext = Path::new(p).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    LOCKABLE.contains(&ext.as_str())
}

fn rev_index(r: &str) -> usize {
    r.chars().fold(0, |acc, c| acc * REV_LETTERS.len() + REV_LETTERS.find(c).map_or(0, |i| i + 1))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub struct Vault<'a> {
    pub dir: &'a Path,
    pub token: Option<&'a str>,
    pub me: Option<&'a str>,
}

impl Vault<'_> {
    fn g(&self, args: &[&str]) -> Result<String, String> {
        git_ok(args, self.dir, self.token)
    }
    fn g_soft(&self, args: &[&str]) -> (i32, String) {
        match git(args, self.dir, self.token) {
            Ok(r) => (r.code, r.stdout),
            Err(_) => (-1, String::new()),
        }
    }

    fn has_upstream(&self) -> bool {
        self.g_soft(&["rev-parse", "--verify", "--quiet", UPSTREAM]).0 == 0
    }

    fn is_view_only(&self) -> bool {
        self.g_soft(&["config", "--bool", "minivault.viewOnly"]).1.trim() == "true"
    }

    pub fn fetch(&self) -> Result<(), String> {
        self.g(&["fetch", "origin", "--tags", "--force"]).map(|_| ())
    }

    fn lfs_endpoint(&self) -> Result<String, String> {
        let url = self.g(&["remote", "get-url", "origin"])?.trim().trim_end_matches('/').to_string();
        Ok(format!("{}/info/lfs", if url.ends_with(".git") { url } else { url + ".git" }))
    }

    /// All locks on the server, straight from the LFS locks API (as Vault.locks does).
    pub fn locks(&self) -> Result<Vec<Lock>, String> {
        let endpoint = self.lfs_endpoint()?;
        let mut out = vec![];
        let mut cursor = String::new();
        for _ in 0..100 {
            let mut url = format!("{endpoint}/locks?limit=100");
            if !cursor.is_empty() {
                url += &format!("&cursor={cursor}");
            }
            let mut req = crate::http().get(&url).header("Accept", "application/vnd.git-lfs+json");
            if let Some(t) = self.token {
                let basic = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{t}"));
                req = req.header("Authorization", &format!("Basic {basic}"));
            }
            let body: Value = req.call().map_err(|e| format!("locks: {e}"))?.body_mut().read_json().map_err(|e| format!("locks: {e}"))?;
            for l in body["locks"].as_array().into_iter().flatten() {
                out.push(Lock {
                    id: l["id"].as_str().unwrap_or("").into(),
                    path: l["path"].as_str().unwrap_or("").into(),
                    owner: l["owner"]["name"].as_str().unwrap_or("?").into(),
                    locked_at: l["locked_at"].as_str().unwrap_or("").into(),
                });
            }
            match body["next_cursor"].as_str() {
                Some(c) if !c.is_empty() => cursor = c.into(),
                _ => break,
            }
        }
        Ok(out)
    }

    fn fetched_ahead(&self) -> Result<HashSet<String>, String> {
        if !self.has_upstream() {
            return Ok(HashSet::new());
        }
        let staged = split_z(&self.g(&["diff", "--cached", "--name-only", "-z", "HEAD"])?);
        if staged.is_empty() {
            return Ok(HashSet::new());
        }
        let mut a = vec!["diff", "--cached", "--name-only", "-z", UPSTREAM, "--"];
        a.extend(staged.iter().map(String::as_str));
        let not_server: HashSet<String> = split_z(&self.g(&a)?).into_iter().collect();
        let mut b = vec!["diff", "--name-only", "-z", "--"];
        b.extend(staged.iter().map(String::as_str));
        let on_disk: HashSet<String> = split_z(&self.g(&b)?).into_iter().collect();
        Ok(staged.into_iter().filter(|p| !not_server.contains(p) && !on_disk.contains(p)).collect())
    }

    fn dirty_files(&self) -> Result<(HashSet<String>, HashSet<String>), String> {
        let out = self.g(&["status", "--porcelain=v1", "-z", "--untracked-files=all"])?;
        let (mut modified, mut untracked) = (HashSet::new(), HashSet::new());
        let parts: Vec<&str> = out.split('\0').collect();
        let mut staged = false;
        let mut i = 0;
        while i < parts.len() {
            let e = parts[i];
            if e.len() >= 4 {
                let code = &e[..2];
                let p = e[3..].to_string();
                if code == "??" {
                    untracked.insert(p);
                } else {
                    modified.insert(p);
                }
                let c0 = code.as_bytes()[0];
                if c0 != b' ' && c0 != b'?' {
                    staged = true;
                }
                if c0 == b'R' || c0 == b'C' {
                    i += 1;
                }
            }
            i += 1;
        }
        if staged {
            for p in self.fetched_ahead()? {
                modified.remove(&p);
            }
        }
        Ok((modified, untracked))
    }

    fn revisions(&self) -> Result<HashMap<String, Vec<(String, String)>>, String> {
        let out = self.g(&["for-each-ref", "--format=%(refname)%00%(*objectname)%00%(objectname)", "refs/tags/rev/"])?;
        let mut map: HashMap<String, Vec<(String, String)>> = HashMap::new();
        for line in out.lines().filter(|l| !l.is_empty()) {
            let f: Vec<&str> = line.split('\0').collect();
            let rest = f[0].trim_start_matches("refs/tags/").strip_prefix("rev/");
            let Some(rest) = rest else { continue };
            let Some((p, letter)) = rest.rsplit_once('/') else { continue };
            if p.contains('/') || letter.is_empty() || !letter.chars().all(|c| c.is_ascii_uppercase()) {
                continue;
            }
            let commit = if f.get(1).is_some_and(|s| !s.is_empty()) { f[1] } else { f.get(2).copied().unwrap_or("") };
            map.entry(percent_decode(p)).or_default().push((letter.into(), commit.into()));
        }
        Ok(map)
    }

    fn blobs(&self, rf: &str, paths: &[&str], recursive: bool) -> HashMap<String, String> {
        let mut a = vec!["ls-tree", "-z"];
        if recursive {
            a.push("-r");
        }
        a.push(rf);
        if !recursive {
            a.push("--");
            a.extend(paths);
        }
        let mut out = HashMap::new();
        for e in split_z(&self.g_soft(&a).1) {
            // "<mode> blob <id>\t<path>"
            let Some((meta, p)) = e.split_once('\t') else { continue };
            let m: Vec<&str> = meta.split(' ').collect();
            if m.len() == 3 && m[1] == "blob" {
                out.insert(p.to_string(), m[2].to_string());
            }
        }
        out
    }

    /// Check-ins per file since its latest revision, read from the whole history in one go (as versionCounts).
    fn version_counts(&self, rf: &str, stop: &HashMap<String, String>) -> HashMap<String, u32> {
        let mut counts = HashMap::new();
        let (code, out) = self.g_soft(&["-c", "core.quotepath=off", "log", rf, "--name-status", "-M", "--format=%x1e%H"]);
        if code != 0 {
            return counts;
        }
        let mut alias: HashMap<String, String> = HashMap::new();
        let mut done: HashSet<String> = HashSet::new();
        for rec in out.split('\x1e') {
            let mut lines = rec.split('\n');
            let commit = lines.next().unwrap_or("").trim();
            if commit.is_empty() {
                continue;
            }
            for line in lines {
                let parts: Vec<&str> = line.split('\t').collect();
                if parts.len() < 2 || parts[0].starts_with('D') {
                    continue;
                }
                let p = parts[parts.len() - 1];
                let cur = alias.get(p).cloned().unwrap_or_else(|| p.to_string());
                if parts[0].starts_with('R') {
                    alias.insert(parts[1].to_string(), cur.clone());
                }
                if done.contains(&cur) {
                    continue;
                }
                if stop.get(&cur).map(String::as_str) == Some(commit) {
                    done.insert(cur);
                    continue;
                }
                if parts[0] == "R100" {
                    continue;
                }
                *counts.entry(cur).or_insert(0) += 1;
            }
        }
        counts
    }

    fn journal(&self) -> Value {
        std::fs::read_to_string(self.dir.join(".git/minivault/pending.json"))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(Value::Null)
    }

    fn sparse_folders(&self, view_only: bool) -> Value {
        if view_only {
            return json!([]);
        }
        if self.g_soft(&["config", "--bool", "core.sparseCheckout"]).1.trim() != "true" {
            return Value::Null;
        }
        json!(self.g_soft(&["sparse-checkout", "list"]).1.lines().filter(|l| !l.is_empty()).collect::<Vec<_>>())
    }

    /// VaultStatus as in vault.ts. `remote`: fetch (if `fetch`) and read the locks.
    pub fn status(&self, remote: bool, fetch: bool) -> Result<(Value, Vec<String>), String> {
        let mut locks = vec![];
        if remote {
            if fetch {
                self.fetch()?;
            }
            locks = self.locks()?;
        }
        let lock_by: HashMap<&str, &Lock> = locks.iter().map(|l| (l.path.as_str(), l)).collect();
        let tracked: Vec<(char, String)> = split_z(&self.g(&["ls-files", "-z", "-t"])?)
            .into_iter()
            .map(|e| (e.chars().next().unwrap_or(' '), e[2..].to_string()))
            .collect();
        let (modified, untracked) = self.dirty_files()?;
        let has_up = self.has_upstream();
        let fetched = self.fetched_ahead()?;
        let (upstream, pending, ahead, behind, server_only) = if has_up {
            let up: HashSet<String> = split_z(&self.g(&["diff", "--name-only", "-z", &format!("HEAD...{UPSTREAM}")])?)
                .into_iter()
                .filter(|p| !fetched.contains(p))
                .collect();
            let pend: HashSet<String> = split_z(&self.g(&["diff", "--name-only", "-z", &format!("{UPSTREAM}...HEAD")])?).into_iter().collect();
            let ab = self.g(&["rev-list", "--left-right", "--count", &format!("HEAD...{UPSTREAM}")])?;
            let n: Vec<u64> = ab.split_whitespace().filter_map(|x| x.parse().ok()).collect();
            let only: Vec<String> = split_z(&self.g(&["diff", "--name-only", "--diff-filter=A", "-z", &format!("HEAD...{UPSTREAM}")])?)
                .into_iter()
                .filter(|p| !fetched.contains(p))
                .collect();
            (up, pend, n.first().copied().unwrap_or(0), n.get(1).copied().unwrap_or(0), only)
        } else {
            (HashSet::new(), HashSet::new(), 0, 0, vec![])
        };
        let revs = self.revisions()?;

        let mut files: Vec<Map<String, Value>> = vec![];
        let mut seen: HashSet<String> = HashSet::new();
        let mut add = |p: &str, is_tracked: bool, in_ws: bool| {
            if p == ".gitattributes" || p == ".gitignore" || !seen.insert(p.to_string()) {
                return;
            }
            let mut f = Map::new();
            f.insert("path".into(), json!(p));
            f.insert("lockable".into(), json!(is_lockable(p)));
            f.insert("tracked".into(), json!(is_tracked));
            f.insert("inWorkspace".into(), json!(in_ws));
            let state = match lock_by.get(p) {
                None => "available",
                Some(l) if Some(l.owner.as_str()) == self.me => "locked-by-me",
                Some(_) => "locked-by-other",
            };
            if let Some(l) = lock_by.get(p) {
                f.insert("lock".into(), json!({ "id": l.id, "path": l.path, "owner": l.owner, "lockedAt": l.locked_at }));
            }
            f.insert("lockState".into(), json!(state));
            f.insert("modified".into(), json!(modified.contains(p) || untracked.contains(p)));
            f.insert("newerOnServer".into(), json!(upstream.contains(p)));
            f.insert("pendingUpload".into(), json!(pending.contains(p)));
            if let Some(list) = revs.get(p) {
                let best = list.iter().max_by_key(|(l, _)| rev_index(l)).unwrap();
                f.insert("revision".into(), json!(best.0));
            }
            files.push(f);
        };
        for (tag, p) in &tracked {
            add(p, true, *tag != 'S');
        }
        for u in &untracked {
            add(u, false, true);
        }
        for s in &server_only {
            add(s, true, false);
        }
        for l in &locks {
            add(&l.path, true, false);
        }

        let rf = if has_up { UPSTREAM } else { "HEAD" };
        let now = self.blobs(rf, &[], true);
        // Changed since its latest revision: compare the content now with the content then.
        let mut stop: HashMap<String, String> = HashMap::new();
        for (p, list) in &revs {
            let best = list.iter().max_by_key(|(l, _)| rev_index(l)).unwrap();
            stop.insert(p.clone(), best.1.clone());
        }
        let mut by_commit: HashMap<&str, Vec<&str>> = HashMap::new();
        for f in &files {
            let p = f["path"].as_str().unwrap();
            if f.contains_key("revision") && f["tracked"] == json!(true) {
                by_commit.entry(stop[p].as_str()).or_default().push(p);
            }
        }
        let mut changed_since: HashMap<String, bool> = HashMap::new();
        for (commit, list) in &by_commit {
            let then = self.blobs(commit, list, false);
            for p in list {
                let m = modified.contains(*p);
                changed_since.insert(p.to_string(), m || (now.get(*p).is_some() && now.get(*p) != then.get(*p)));
            }
        }
        let counts = self.version_counts(rf, &stop);
        for f in files.iter_mut() {
            let p = f["path"].as_str().unwrap().to_string();
            if let Some(c) = changed_since.get(&p) {
                f.insert("changedSinceRevision".into(), json!(c));
            }
            if f["tracked"] == json!(true) {
                if let Some(b) = now.get(&p) {
                    f.insert("blob".into(), json!(b));
                    f.insert("version".into(), json!(counts.get(&p).copied().unwrap_or(0)));
                }
            }
            if f["inWorkspace"] == json!(true) {
                if let Ok(md) = std::fs::metadata(self.dir.join(&p)) {
                    f.insert("size".into(), json!(md.len()));
                }
            }
        }
        // localeCompare in the UI's order is close enough to a case-insensitive sort for the spike.
        files.sort_by(|a, b| {
            let (x, y) = (a["path"].as_str().unwrap(), b["path"].as_str().unwrap());
            x.to_lowercase().cmp(&y.to_lowercase()).then(x.cmp(y))
        });
        let owners: Vec<String> = {
            let mut o: Vec<String> = locks.iter().map(|l| l.owner.clone()).collect();
            o.sort();
            o.dedup();
            o
        };
        let view_only = self.is_view_only();
        let interrupted = self.dir.join(".git/rebase-merge").exists() || self.dir.join(".git/rebase-apply").exists();
        Ok((
            json!({
                "files": files, "ahead": ahead, "behind": behind, "pending": self.journal(),
                "folders": self.sparse_folders(view_only), "viewOnly": view_only, "interrupted": interrupted,
            }),
            owners,
        ))
    }
}
