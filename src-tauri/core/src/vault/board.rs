//! The team board: comments and to-dos on files, file requests, review requests, change orders,
//! structure links, ignored references, hidden issues and vault-wide settings. Ported from
//! src/core/notes.ts and the board methods of src/core/vault.ts.
//!
//! The board lives on its own branch (minivault-notes) as one small JSON file per item, written
//! with Git plumbing and a temporary index, so the working folder and the vault's own index are
//! never touched. The files are written exactly as 1.x writes them (JSON with two spaces and a
//! newline), so both versions read each other's items.
//!
//! Presence (who is online) lives on one ref per person, replaced each time by a commit without
//! parents, so it never builds up history.

use super::{app_err, Res, Vault, UPSTREAM};
use crate::structure::kind_of;
use crate::error::Error;
use crate::git::{git, retry_ref_race, RunOptions};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::sync::OnceLock;

pub const NOTES_BRANCH: &str = "minivault-notes";
const REMOTE_REF: &str = "refs/remotes/origin/minivault-notes";
const PRESENCE_REFS: &str = "refs/minivault/presence/";
const PRESENCE_LOCAL: &str = "refs/minivault-presence/";
const SETTINGS_FILE: &str = "settings.json";
const STORAGE_FILE: &str = "storage.json";
const MAX_IMAGE_BASE64: usize = 600_000;
const MAX_IMAGES: usize = 6;

/// The board as read from one commit (Board in 1.x, without `offline`).
#[derive(Clone, Debug, Default)]
pub struct BoardData {
    pub notes: Vec<Value>,
    pub reviews: Vec<Value>,
    pub changes: Vec<Value>,
    pub links: Vec<Value>,
    pub ignores: Vec<Value>,
    pub dismissed: Vec<Value>,
    pub requests: Vec<Value>,
    pub settings: Value,
    pub storage: Value,
}

impl BoardData {
    /// The JSON the UI gets, in 1.x's key order.
    pub fn to_json(&self, offline: bool) -> Value {
        json!({
            "notes": self.notes, "reviews": self.reviews, "changes": self.changes, "links": self.links,
            "ignores": self.ignores, "dismissed": self.dismissed, "requests": self.requests,
            "settings": self.settings, "storage": self.storage, "offline": offline,
        })
    }
}

/// What a write puts on the board (file, data) and removes (files).
type Edit = (Vec<(String, Value)>, Vec<String>);

/// A board error with its message key (NotesError in 1.x, mapped as noteError does).
fn notes_err(key: &str) -> Error {
    Error::app(match key {
        "empty" => "err.noteEmpty",
        "notYours" => "err.noteNotYours",
        "notFound" => "err.noteNotFound",
        "conflict" => "err.noteConflict",
        "ownReview" => "err.ownReview",
        "reviewClosed" => "err.reviewClosed",
        _ => "err.notReviewer",
    })
}

/// MiniVault's own errors stay; anything else (Git, the network) is "could not reach GitHub".
fn on_board<T>(r: Res<T>) -> Res<T> {
    r.map_err(|e| match e {
        Error::App { .. } => e,
        Error::Git(g) => {
            let text = if g.stderr.trim().is_empty() { g.stdout.trim().to_string() } else { g.stderr.trim().to_string() };
            app_err("err.notesOffline", json!({ "details": text }))
        }
        other => app_err("err.notesOffline", json!({ "details": other.to_string() })),
    })
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).unwrap())
}

fn id_ok(s: &str) -> bool {
    static ID: OnceLock<Regex> = OnceLock::new();
    re(&ID, r"^[a-z0-9-]+$").is_match(s)
}

/// `${Date.now().toString(36)}-${8 random hex digits}`, as newId in 1.x.
fn new_id() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut ms = crate::now_ms();
    let mut base36 = Vec::new();
    while ms > 0 {
        base36.push(std::char::from_digit((ms % 36) as u32, 36).unwrap());
        ms /= 36;
    }
    let time: String = base36.into_iter().rev().collect();
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u64(COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
    format!("{time}-{:08x}", h.finish() as u32)
}

fn clean_login(s: Option<&str>) -> Option<String> {
    static LOGIN: OnceLock<Regex> = OnceLock::new();
    s.map(str::trim).filter(|t| re(&LOGIN, r"^[A-Za-z0-9-]{1,39}$").is_match(t)).map(str::to_string)
}

/// The people a to-do is for (wish 2): valid logins, each once, at most ten.
fn clean_logins(list: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for l in list.iter().filter_map(|l| clean_login(Some(l))) {
        if !out.iter().any(|o| o.eq_ignore_ascii_case(&l)) && out.len() < 10 {
            out.push(l);
        }
    }
    out
}

/// Puts the people of a to-do in a note: `assignee` is the first (what 1.x reads and shows),
/// `assignees` all of them when there are more than one.
fn set_assignees(m: &mut Map<String, Value>, list: &[String]) {
    match list {
        [] => {
            m.shift_remove("assignee");
            m.shift_remove("assignees");
        }
        [one] => {
            m.insert("assignee".into(), json!(one));
            m.shift_remove("assignees");
        }
        all => {
            m.insert("assignee".into(), json!(all[0]));
            m.insert("assignees".into(), json!(all));
        }
    }
}

fn clean_date(s: Option<&str>) -> Option<String> {
    static DATE: OnceLock<Regex> = OnceLock::new();
    s.filter(|d| re(&DATE, r"^\d{4}-\d{2}-\d{2}$").is_match(d)).map(str::to_string)
}

/// The first `n` UTF-16 units of `s`, as String.prototype.slice(0, n).
fn slice16(s: &str, n: usize) -> String {
    let mut units = 0;
    let mut out = String::new();
    for c in s.chars() {
        units += c.len_utf16();
        if units > n {
            break;
        }
        out.push(c);
    }
    out
}

/// The 1.x item checks (isNote, isReview, …): items that fail them are skipped when reading.
fn has_strs(v: &Value, keys: &[&str]) -> bool {
    keys.iter().all(|k| v[*k].is_string())
}
fn valid_id(v: &Value) -> bool {
    v["id"].as_str().is_some_and(id_ok)
}
fn is_note(v: &Value) -> bool {
    valid_id(v) && has_strs(v, &["path", "author", "createdAt", "text"]) && v["todo"].is_boolean()
}
fn is_review(v: &Value) -> bool {
    valid_id(v) && has_strs(v, &["path", "blob", "requestedBy", "requestedAt", "message"])
        && ["open", "approved", "rejected", "withdrawn"].contains(&v["state"].as_str().unwrap_or(""))
}
fn is_change(v: &Value) -> bool {
    valid_id(v) && v["number"].is_number() && has_strs(v, &["title", "reason", "author", "createdAt"])
        && v["files"].as_array().is_some_and(|a| a.iter().all(Value::is_string))
        && ["open", "done", "cancelled"].contains(&v["status"].as_str().unwrap_or(""))
}
fn is_link(v: &Value) -> bool {
    valid_id(v) && has_strs(v, &["assembly", "path", "author", "createdAt"]) && v["quantity"].as_f64().is_some_and(|q| q > 0.0)
}
fn is_ignore(v: &Value) -> bool {
    valid_id(v) && has_strs(v, &["assembly", "name", "author", "createdAt"])
}
fn is_dismissed(v: &Value) -> bool {
    valid_id(v) && has_strs(v, &["key", "reason", "author", "createdAt"])
}
fn is_request(v: &Value) -> bool {
    valid_id(v) && has_strs(v, &["path", "from", "to", "createdAt"]) && (v.get("release").is_none() || v["release"].is_boolean())
}
fn is_presence(v: &Value) -> bool {
    let opt = |k: &str, f: fn(&Value) -> bool| v.get(k).is_none_or(f);
    v["login"].is_string() && v["at"].is_string() && v["online"].is_boolean()
        && opt("file", Value::is_string) && opt("away", Value::is_boolean) && opt("checkedOut", Value::is_number) && opt("name", Value::is_string)
}
fn is_storage(v: &Value) -> bool {
    static FOLDER: OnceLock<Regex> = OnceLock::new();
    match v["kind"].as_str() {
        Some("github-lfs") => true,
        Some("google-drive") => v["folderId"].as_str().is_some_and(|f| re(&FOLDER, r"^[A-Za-z0-9_-]{1,200}$").is_match(f)),
        _ => false,
    }
}

/// Parses the output of `git cat-file --batch`; missing objects give None.
pub(super) fn parse_batch(out: &str, count: usize) -> Vec<Option<String>> {
    let buf = out.as_bytes();
    let mut result = Vec::new();
    let mut i = 0;
    while i < buf.len() && result.len() < count {
        let Some(nl) = buf[i..].iter().position(|b| *b == b'\n').map(|p| p + i) else { break };
        let header = String::from_utf8_lossy(&buf[i..nl]).into_owned();
        let parts: Vec<&str> = header.split(' ').collect();
        i = nl + 1;
        if parts.get(1) != Some(&"blob") {
            result.push(None); // "missing"
            continue;
        }
        let size: usize = parts.get(2).and_then(|s| s.parse().ok()).unwrap_or(0);
        let end = (i + size).min(buf.len());
        result.push(Some(String::from_utf8_lossy(&buf[i..end]).into_owned()));
        i = end + 1;
    }
    result
}

impl Vault {
    pub(super) fn run_input(&self, args: &[&str], input: &str) -> Res<String> {
        Ok(git(args, &self.dir, &self.ctx(), &RunOptions { input: Some(input.to_string()), ..Default::default() })?.stdout)
    }

    /// Downloads the newest board. False when there is none on the server yet.
    pub(super) fn board_fetch(&self) -> Res<bool> {
        let r = retry_ref_race(|| self.g_soft(&["fetch", "--no-tags", "origin", &format!("+refs/heads/{NOTES_BRANCH}:{REMOTE_REF}")]))?;
        if r.exit_code == 0 {
            return Ok(true);
        }
        let lower = r.stderr.to_lowercase();
        if lower.contains("couldn't find remote ref") || lower.contains("could not find remote ref") {
            self.g_soft(&["update-ref", "-d", REMOTE_REF])?;
            return Ok(false);
        }
        Err(Error::Other(if r.stderr.trim().is_empty() { "git fetch failed".into() } else { r.stderr.trim().to_string() }))
    }

    pub(super) fn board_head(&self) -> Option<String> {
        let r = self.g_soft(&["rev-parse", "--verify", "--quiet", &format!("{REMOTE_REF}^{{commit}}")]).ok()?;
        (r.exit_code == 0).then(|| r.stdout.trim().to_string())
    }

    pub(super) fn board_read(&self, commit: Option<&str>) -> Res<BoardData> {
        let mut b = BoardData { settings: json!({ "requireReview": false }), storage: json!({ "kind": "github-lfs" }), ..Default::default() };
        let Some(commit) = commit else { return Ok(b) };
        static FILE: OnceLock<Regex> = OnceLock::new();
        let file_re = re(&FILE, r"^(notes|reviews|changes|links|ignores|dismissed|requests)/[^/]+\.json$");
        let ls = self.g(&["ls-tree", "-r", "--name-only", commit])?.stdout;
        let files: Vec<&str> = ls.split('\n').filter(|f| *f == SETTINGS_FILE || *f == STORAGE_FILE || file_re.is_match(f)).collect();
        if files.is_empty() {
            return Ok(b);
        }
        let input: String = files.iter().map(|f| format!("{commit}:{f}\n")).collect();
        let texts = parse_batch(&self.run_input(&["cat-file", "--batch"], &input)?, files.len());
        for (f, text) in files.iter().zip(texts) {
            // A damaged item is skipped, the others still show.
            let Some(v) = text.and_then(|t| serde_json::from_str::<Value>(&t).ok()) else { continue };
            let (dir, _) = f.split_once('/').unwrap_or((f, ""));
            match (*f, dir) {
                (SETTINGS_FILE, _) => b.settings = json!({ "requireReview": v["requireReview"] == json!(true) }),
                (STORAGE_FILE, _) => {
                    if is_storage(&v) {
                        b.storage = v;
                    }
                }
                (_, "notes") if is_note(&v) => b.notes.push(v),
                (_, "reviews") if is_review(&v) => b.reviews.push(v),
                (_, "changes") if is_change(&v) => b.changes.push(v),
                (_, "links") if is_link(&v) => b.links.push(v),
                (_, "ignores") if is_ignore(&v) => b.ignores.push(v),
                (_, "requests") if is_request(&v) => b.requests.push(v),
                (_, "dismissed") if is_dismissed(&v) => b.dismissed.push(v),
                _ => {}
            }
        }
        let by = |k: &'static str| move |a: &Value, c: &Value| a[k].as_str().unwrap_or("").cmp(c[k].as_str().unwrap_or(""));
        b.notes.sort_by(by("createdAt"));
        b.reviews.sort_by(by("requestedAt"));
        b.changes.sort_by(|a, c| a["number"].as_f64().unwrap_or(0.0).total_cmp(&c["number"].as_f64().unwrap_or(0.0)));
        Ok(b)
    }

    /// The whole board, newest from the server. When the server cannot be reached, the copy from
    /// the last time comes back with `offline` true.
    pub fn board(&self) -> Res<(BoardData, bool)> {
        let offline = self.board_fetch().is_err();
        Ok((self.board_read(self.board_head().as_deref())?, offline))
    }

    /// Applies a change on top of the newest board and uploads it; retries if someone was faster.
    fn board_write(&self, message: &str, change: impl FnMut(&BoardData) -> Res<Edit>) -> Res<()> {
        self.board_write_if(message, change, |_| true)
    }

    /// As board_write, but skips the upload when `worth(parent)` says there is nothing new.
    pub(super) fn board_write_if(&self, message: &str, mut change: impl FnMut(&BoardData) -> Res<Edit>, worth: impl Fn(Option<&str>) -> bool) -> Res<()> {
        let _queue = self.board_queue.lock().unwrap_or_else(|e| e.into_inner());
        static REJECTED: OnceLock<Regex> = OnceLock::new();
        for _ in 0..5 {
            self.board_fetch()?;
            let parent = self.board_head();
            if !worth(parent.as_deref()) {
                return Ok(());
            }
            let (put, remove) = change(&self.board_read(parent.as_deref())?)?;
            if put.is_empty() && remove.is_empty() {
                return Ok(());
            }
            let commit = self.board_commit(parent.as_deref(), &put, &remove, message)?;
            let r = self.g_soft(&["push", "--no-verify", "origin", &format!("{commit}:refs/heads/{NOTES_BRANCH}")])?;
            if r.exit_code == 0 {
                self.g(&["update-ref", REMOTE_REF, &commit])?;
                return Ok(());
            }
            if !re(&REJECTED, r"(?i)non-fast-forward|fetch first|rejected|stale info").is_match(&r.stderr) {
                return Err(Error::Other(if r.stderr.trim().is_empty() { "git push failed".into() } else { r.stderr.trim().to_string() }));
            }
        }
        Err(notes_err("conflict"))
    }

    fn board_commit(&self, parent: Option<&str>, put: &[(String, Value)], remove: &[String], message: &str) -> Res<String> {
        let index = self.dir.join(".git").join(format!("minivault-notes-index-{}", &new_id()[..8]));
        let env = vec![("GIT_INDEX_FILE".to_string(), index.to_string_lossy().into_owned())];
        let with_env = |args: &[&str]| git(args, &self.dir, &self.ctx(), &RunOptions { env: env.clone(), ..Default::default() });
        let run = || -> Res<String> {
            match parent {
                Some(p) => with_env(&["read-tree", p])?,
                None => with_env(&["read-tree", "--empty"])?,
            };
            for (file, data) in put {
                let text = serde_json::to_string_pretty(data).unwrap() + "\n";
                let sha = self.run_input(&["hash-object", "-w", "--stdin"], &text)?.trim().to_string();
                with_env(&["update-index", "--add", "--cacheinfo", &format!("100644,{sha},{file}")])?;
            }
            for file in remove {
                with_env(&["update-index", "--force-remove", "--", file])?;
            }
            let tree = with_env(&["write-tree"])?.stdout.trim().to_string();
            let mut args = vec!["commit-tree", tree.as_str(), "-m", message];
            if let Some(p) = parent {
                args.extend(["-p", p]);
            }
            Ok(self.g(&args)?.stdout.trim().to_string())
        };
        let r = run();
        let _ = std::fs::remove_file(&index);
        r
    }

    // ----- Comments and to-dos -----

    /// Adds a comment or to-do (with pictures pasted into it).
    pub fn add_note(&self, file_path: &str, text: &str, todo: bool, assignees: &[String], due: Option<&str>, images: &[Value]) -> Res<Value> {
        on_board((|| {
            static B64: OnceLock<Regex> = OnceLock::new();
            let clean = text.trim();
            let pics: Vec<&Value> = images
                .iter()
                .filter(|i| {
                    let d = i["data"].as_str().unwrap_or("");
                    matches!(i["type"].as_str(), Some("image/jpeg" | "image/png")) && !d.is_empty() && d.len() <= MAX_IMAGE_BASE64 && re(&B64, r"^[A-Za-z0-9+/=]+$").is_match(d)
                })
                .take(MAX_IMAGES)
                .collect();
            if clean.is_empty() && pics.is_empty() {
                return Err(notes_err("empty"));
            }
            let mut note = json!({ "id": new_id(), "path": file_path, "author": self.opts.me, "createdAt": crate::iso_now(), "text": slice16(clean, 4000), "todo": todo });
            if todo {
                set_assignees(note.as_object_mut().unwrap(), &clean_logins(assignees));
                if let Some(d) = clean_date(due) {
                    note["due"] = json!(d);
                }
            }
            let imgs: Vec<Value> = pics.iter().map(|i| json!({ "id": new_id(), "type": i["type"], "data": i["data"] })).collect();
            if !imgs.is_empty() {
                note["images"] = json!(imgs.iter().map(|i| i["id"].clone()).collect::<Vec<_>>());
            }
            let note_file = format!("notes/{}.json", note["id"].as_str().unwrap());
            self.board_write(&format!("Comment on {file_path}"), |_| {
                let mut put = vec![(note_file.clone(), note.clone())];
                put.extend(imgs.iter().map(|i| (format!("images/{}.json", i["id"].as_str().unwrap()), i.clone())));
                Ok((put, vec![]))
            })?;
            Ok(note)
        })())
    }

    fn find<'a>(list: &'a [Value], id: &str) -> Option<&'a Value> {
        list.iter().find(|x| x["id"] == id)
    }

    /// Marks a to-do as done or not done. Anyone with the vault may do this.
    pub fn set_note_done(&self, id: &str, done: bool) -> Res<()> {
        on_board(self.board_write(if done { "Mark to-do done" } else { "Reopen to-do" }, |b| {
            let n = Self::find(&b.notes, id).ok_or_else(|| notes_err("notFound"))?;
            let mut next = n.clone();
            next["todo"] = json!(true);
            next["done"] = json!(done);
            let m = next.as_object_mut().unwrap();
            if done {
                m.insert("doneBy".into(), json!(self.opts.me));
                m.insert("doneAt".into(), json!(crate::iso_now()));
            } else {
                m.shift_remove("doneBy");
                m.shift_remove("doneAt");
            }
            Ok((vec![(format!("notes/{id}.json"), next)], vec![]))
        }))
    }

    /// Changes who a to-do is for and when it is due. `Some(empty)` / `Some(None)` clears it;
    /// `None` leaves it.
    pub fn update_todo(&self, id: &str, assignees: Option<Vec<String>>, due: Option<Option<&str>>) -> Res<()> {
        on_board(self.board_write("Update to-do", |b| {
            let n = Self::find(&b.notes, id).ok_or_else(|| notes_err("notFound"))?;
            let mut next = n.clone();
            next["todo"] = json!(true);
            let m = next.as_object_mut().unwrap();
            if let Some(list) = &assignees {
                set_assignees(m, &clean_logins(list));
            }
            if let Some(d) = due {
                match clean_date(d) {
                    Some(d) => {
                        m.insert("due".into(), json!(d));
                    }
                    None => {
                        m.shift_remove("due");
                    }
                }
            }
            Ok((vec![(format!("notes/{id}.json"), next)], vec![]))
        }))
    }

    /// Deletes a comment. Only the person who wrote it can delete it.
    pub fn delete_note(&self, id: &str) -> Res<()> {
        on_board(self.board_write("Delete comment", |b| {
            let Some(n) = Self::find(&b.notes, id) else { return Ok((vec![], vec![])) };
            if n["author"] != self.opts.me.as_str() {
                return Err(notes_err("notYours"));
            }
            let mut remove = vec![format!("notes/{id}.json")];
            for i in n["images"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|i| id_ok(i)) {
                remove.push(format!("images/{i}.json"));
            }
            Ok((vec![], remove))
        }))
    }

    /// A picture of a comment (from the last download of the board).
    pub fn comment_image(&self, id: &str) -> Value {
        let Some(head) = self.board_head().filter(|_| id_ok(id)) else { return Value::Null };
        let Ok(r) = self.g_soft(&["cat-file", "blob", &format!("{head}:images/{id}.json")]) else { return Value::Null };
        match serde_json::from_str::<Value>(&r.stdout) {
            Ok(v) if r.exit_code == 0 && matches!(v["type"].as_str(), Some("image/jpeg" | "image/png")) && v["data"].is_string() => v,
            _ => Value::Null,
        }
    }

    // ----- Asking for a checked-out file -----

    /// Asks the person who has `p` checked out for it. One open request per person and file.
    pub fn request_file(&self, p: &str, message: &str, release: bool) -> Res<Value> {
        on_board((|| {
            let lock = self.locks()?.into_iter().find(|l| l.path == p);
            let to = match lock {
                Some(l) if l.owner != self.opts.me => l.owner,
                _ => return Err(Error::app("err.requestNotLocked")),
            };
            let mut req = json!({ "id": new_id(), "path": p, "from": self.opts.me, "to": to, "createdAt": crate::iso_now() });
            if !message.trim().is_empty() {
                req["message"] = json!(slice16(message.trim(), 1000));
            }
            if release {
                req["release"] = json!(true);
            }
            let title = if release { format!("Ask to release {p}") } else { format!("Ask for {p}") };
            self.board_write(&title, |b| {
                let remove = b.requests.iter().filter(|r| r["path"] == p && r["from"] == self.opts.me.as_str()).map(|r| format!("requests/{}.json", r["id"].as_str().unwrap_or(""))).collect();
                Ok((vec![(format!("requests/{}.json", req["id"].as_str().unwrap()), req.clone())], remove))
            })?;
            Ok(req)
        })())
    }

    /// Closes a request (the file is free again, or it was taken back).
    pub fn close_request(&self, id: &str) -> Res<()> {
        on_board(self.board_write("Close a file request", |b| {
            Ok((vec![], if Self::find(&b.requests, id).is_some() { vec![format!("requests/{id}.json")] } else { vec![] }))
        }))
    }

    /// Does what an admin asked in a release request for one of my check-outs: undoes the
    /// check-out if I have not changed the file, and closes the request. The caller checks that
    /// `from` is an admin.
    pub fn honor_release(&self, req: &Value) -> Res<&'static str> {
        if req["release"] != json!(true) || req["to"] != self.opts.me.as_str() {
            return Ok("gone");
        }
        let p = req["path"].as_str().unwrap_or("");
        let id = req["id"].as_str().unwrap_or("");
        if !self.locks()?.iter().any(|l| l.path == p && l.owner == self.opts.me) {
            self.close_request(id)?;
            return Ok("gone");
        }
        // Changed, or waiting to finish uploading: keep it.
        let released = self.undo_checkout(&[p.to_string()], false).map(|r| r["ok"] == json!(true)).unwrap_or(false);
        if !released {
            return Ok("changed");
        }
        self.close_request(id)?;
        Ok("released")
    }

    // ----- Who is online -----

    /// Shares what this person is up to (`p` holds online, and maybe name, away, file, checkedOut).
    pub fn set_presence(&self, p: &Map<String, Value>) -> Res<()> {
        let mut data = json!({ "login": self.opts.me, "at": crate::iso_now() });
        for (k, v) in p {
            if !v.is_null() {
                data[k] = v.clone();
            }
        }
        let blob = self.run_input(&["hash-object", "-w", "--stdin"], &(serde_json::to_string(&data).unwrap() + "\n"))?.trim().to_string();
        let tree = self.run_input(&["mktree"], &format!("100644 blob {blob}\tpresence.json\n"))?.trim().to_string();
        let commit = self.g(&["commit-tree", &tree, "-m", "Presence"])?.stdout.trim().to_string();
        let r = self.g_soft(&["push", "--no-verify", "--force", "origin", &format!("{commit}:{PRESENCE_REFS}{}", self.opts.me)])?;
        if r.exit_code != 0 {
            return Err(Error::Other(if r.stderr.trim().is_empty() { "git push failed".into() } else { r.stderr.trim().to_string() }));
        }
        Ok(())
    }

    /// What everyone shares, newest from the server.
    pub fn presence(&self) -> Res<Vec<Value>> {
        let f = self.g_soft(&["fetch", "--no-tags", "--prune", "origin", &format!("+{PRESENCE_REFS}*:{PRESENCE_LOCAL}*")])?;
        let lower = f.stderr.to_lowercase();
        if f.exit_code != 0 && !lower.contains("find remote ref") {
            return Err(Error::Other(if f.stderr.trim().is_empty() { "git fetch failed".into() } else { f.stderr.trim().to_string() }));
        }
        let refs: Vec<String> = self.g(&["for-each-ref", "--format=%(refname)", PRESENCE_LOCAL])?.stdout.split('\n').filter(|r| !r.is_empty()).map(str::to_string).collect();
        if refs.is_empty() {
            return Ok(vec![]);
        }
        let input: String = refs.iter().map(|r| format!("{r}:presence.json\n")).collect();
        Ok(parse_batch(&self.run_input(&["cat-file", "--batch"], &input)?, refs.len())
            .into_iter()
            .flatten()
            .filter_map(|t| serde_json::from_str::<Value>(&t).ok())
            .filter(is_presence)
            .collect())
    }

    // ----- Reviews -----

    /// Asks someone to review the version of `p` on the server. It must be checked in and
    /// uploaded. Earlier open requests for the file are withdrawn.
    pub fn request_review(&self, p: &str, message: &str, reviewer: Option<&str>) -> Res<Value> {
        on_board((|| {
            let blob = self.serial(|| {
                let _ = self.fetch();
                let (modified, untracked) = self.dirty_files()?;
                if untracked.contains(p) {
                    return Err(app_err("err.notCheckedIn", json!({ "path": p })));
                }
                if modified.contains(p) {
                    return Err(app_err("err.uncommittedChanges", json!({ "path": p })));
                }
                if self.changed_locally_committed()?.iter().any(|x| x == p) {
                    return Err(app_err("err.waitingForUpload", json!({ "paths": p })));
                }
                // --verify: without it, rev-parse prints the name back for a file that is not there,
                // and 1.x then asks for a review of that name (a 1.x bug, see docs/v2-plan.md).
                let b = self.g_soft(&["rev-parse", "--verify", "--quiet", &format!("{}:{p}", self.upstream_or_head())])?.stdout.trim().to_string();
                if b.is_empty() {
                    return Err(app_err("err.notOnServer", json!({ "path": p })));
                }
                Ok(b)
            })?;
            let mut review = json!({ "id": new_id(), "path": p, "blob": blob, "requestedBy": self.opts.me, "requestedAt": crate::iso_now(), "message": slice16(message.trim(), 4000), "state": "open" });
            if let Some(who) = clean_login(reviewer).filter(|w| *w != self.opts.me) {
                // Last, as 1.x writes it (set after the review is made).
                review["reviewer"] = json!(who);
            }
            self.board_write(&format!("Ask for review of {p}"), |b| {
                let mut put = vec![(format!("reviews/{}.json", review["id"].as_str().unwrap()), review.clone())];
                for r in b.reviews.iter().filter(|r| r["path"] == p && r["state"] == "open") {
                    let mut w = r.clone();
                    w["state"] = json!("withdrawn");
                    put.push((format!("reviews/{}.json", r["id"].as_str().unwrap_or("")), w));
                }
                Ok((put, vec![]))
            })?;
            Ok(review)
        })())
    }

    /// Approves or rejects. Nobody can approve their own request; a named reviewer must decide it.
    pub fn decide_review(&self, id: &str, approve: bool, comment: &str) -> Res<()> {
        on_board(self.board_write(if approve { "Approve" } else { "Reject" }, |b| {
            let r = Self::find(&b.reviews, id).ok_or_else(|| notes_err("notFound"))?;
            if r["state"] != "open" {
                return Err(notes_err("reviewClosed"));
            }
            if r["requestedBy"] == self.opts.me.as_str() {
                return Err(notes_err("ownReview"));
            }
            if let Some(who) = r["reviewer"].as_str().filter(|w| !w.is_empty()) {
                if who.to_lowercase() != self.opts.me.to_lowercase() {
                    return Err(notes_err("notReviewer"));
                }
            }
            let mut next = r.clone();
            next["state"] = json!(if approve { "approved" } else { "rejected" });
            next["decidedBy"] = json!(self.opts.me);
            next["decidedAt"] = json!(crate::iso_now());
            if !comment.trim().is_empty() {
                next["decision"] = json!(slice16(comment.trim(), 4000));
            }
            Ok((vec![(format!("reviews/{id}.json"), next)], vec![]))
        }))
    }

    /// Takes back an open request. Only the person who asked can do this.
    pub fn withdraw_review(&self, id: &str) -> Res<()> {
        on_board(self.board_write("Withdraw review request", |b| {
            let r = Self::find(&b.reviews, id).ok_or_else(|| notes_err("notFound"))?;
            if r["requestedBy"] != self.opts.me.as_str() {
                return Err(notes_err("notYours"));
            }
            if r["state"] != "open" {
                return Err(notes_err("reviewClosed"));
            }
            let mut next = r.clone();
            next["state"] = json!("withdrawn");
            Ok((vec![(format!("reviews/{id}.json"), next)], vec![]))
        }))
    }

    // ----- Change orders -----

    pub fn add_change(&self, title: &str, reason: &str, files: &[String]) -> Res<Value> {
        on_board((|| {
            let t = title.trim();
            if t.is_empty() {
                return Err(notes_err("empty"));
            }
            let mut made = Value::Null;
            self.board_write("New change order", |b| {
                let number = b.changes.iter().filter_map(|c| c["number"].as_f64()).fold(0.0, f64::max) as u64 + 1;
                made = json!({
                    "id": new_id(), "number": number, "title": slice16(t, 200), "reason": slice16(reason.trim(), 4000),
                    "files": unique(files), "author": self.opts.me, "createdAt": crate::iso_now(), "status": "open",
                });
                Ok((vec![(format!("changes/{}.json", made["id"].as_str().unwrap()), made.clone())], vec![]))
            })?;
            Ok(made)
        })())
    }

    /// Edits a change order. Anyone with the vault may do this.
    pub fn update_change(&self, id: &str, title: Option<&str>, reason: Option<&str>, files: Option<&[String]>, status: Option<&str>) -> Res<()> {
        on_board(self.board_write("Update change order", |b| {
            let c = Self::find(&b.changes, id).ok_or_else(|| notes_err("notFound"))?;
            let mut next = c.clone();
            if let Some(t) = title {
                if t.trim().is_empty() {
                    return Err(notes_err("empty"));
                }
                next["title"] = json!(slice16(t.trim(), 200));
            }
            if let Some(r) = reason {
                next["reason"] = json!(slice16(r.trim(), 4000));
            }
            if let Some(f) = files {
                next["files"] = json!(unique(f));
            }
            if let Some(s) = status.filter(|s| c["status"] != *s) {
                next["status"] = json!(s);
                let m = next.as_object_mut().unwrap();
                if s == "open" {
                    m.shift_remove("closedBy");
                    m.shift_remove("closedAt");
                } else {
                    m.insert("closedBy".into(), json!(self.opts.me));
                    m.insert("closedAt".into(), json!(crate::iso_now()));
                }
            }
            Ok((vec![(format!("changes/{id}.json"), next)], vec![]))
        }))
    }

    // ----- Structure: added files and ignored references -----

    /// Shows a file under an assembly in MiniVault only; the assembly file is not changed.
    pub fn add_link(&self, assembly: &str, p: &str, quantity: f64) -> Res<()> {
        on_board((|| {
            if kind_of(assembly) != Some("assembly") {
                return Err(Error::app("err.linkNotAssembly"));
            }
            if matches!(kind_of(p), None | Some("drawing")) || p == assembly {
                return Err(Error::app("err.linkBadFile"));
            }
            let q = if quantity.is_finite() && quantity.round() != 0.0 { quantity.round() } else { 1.0 };
            let link = json!({ "id": new_id(), "assembly": assembly, "path": p, "quantity": q.clamp(1.0, 9999.0) as u64, "author": self.opts.me, "createdAt": crate::iso_now() });
            self.board_write(&format!("Add {p} to {assembly}"), |b| {
                let remove = b.links.iter().filter(|l| l["assembly"] == assembly && l["path"] == p).map(|l| format!("links/{}.json", l["id"].as_str().unwrap_or(""))).collect();
                Ok((vec![(format!("links/{}.json", link["id"].as_str().unwrap()), link.clone())], remove))
            })
        })())
    }

    pub fn remove_link(&self, id: &str) -> Res<()> {
        on_board(self.board_write("Remove an added file", |b| Ok((vec![], if Self::find(&b.links, id).is_some() { vec![format!("links/{id}.json")] } else { vec![] }))))
    }

    /// Stops reporting the missing file `name` in `assembly`.
    pub fn ignore_reference(&self, assembly: &str, name: &str) -> Res<()> {
        let item = json!({ "id": new_id(), "assembly": assembly, "name": name, "author": self.opts.me, "createdAt": crate::iso_now() });
        on_board(self.board_write(&format!("Ignore missing {name} in {assembly}"), |b| {
            if b.ignores.iter().any(|g| g["assembly"] == assembly && g["name"].as_str().unwrap_or("").to_lowercase() == name.to_lowercase()) {
                return Ok((vec![], vec![]));
            }
            Ok((vec![(format!("ignores/{}.json", item["id"].as_str().unwrap()), item.clone())], vec![]))
        }))
    }

    pub fn unignore_reference(&self, id: &str) -> Res<()> {
        on_board(self.board_write("Report a missing file again", |b| Ok((vec![], if Self::find(&b.ignores, id).is_some() { vec![format!("ignores/{id}.json")] } else { vec![] }))))
    }

    // ----- Vault check: hidden issues -----

    /// Hides an issue of the vault check for everyone, with a reason.
    pub fn dismiss_issue(&self, key: &str, reason: &str) -> Res<()> {
        on_board((|| {
            let (k, why) = (key.trim(), reason.trim());
            if k.is_empty() || why.is_empty() {
                return Err(notes_err("empty"));
            }
            let item = json!({ "id": new_id(), "key": slice16(k, 1000), "reason": slice16(why, 1000), "author": self.opts.me, "createdAt": crate::iso_now() });
            self.board_write("Hide an issue of the vault check", |b| {
                let remove = b.dismissed.iter().filter(|d| d["key"] == item["key"]).map(|d| format!("dismissed/{}.json", d["id"].as_str().unwrap_or(""))).collect();
                Ok((vec![(format!("dismissed/{}.json", item["id"].as_str().unwrap()), item.clone())], remove))
            })
        })())
    }

    pub fn undismiss_issue(&self, id: &str) -> Res<()> {
        on_board(self.board_write("Show an issue of the vault check again", |b| {
            Ok((vec![], if Self::find(&b.dismissed, id).is_some() { vec![format!("dismissed/{id}.json")] } else { vec![] }))
        }))
    }

    // ----- Settings -----

    /// Chooses where the vault's file contents live, for the whole team (storage.json).
    pub fn set_storage(&self, storage: &Value) -> Res<()> {
        on_board((|| {
            if !crate::drive::is_storage_setting(storage) {
                return Err(notes_err("empty"));
            }
            let mut data = storage.clone();
            data["setBy"] = json!(self.opts.me);
            data["setAt"] = json!(crate::iso_now());
            let title = if storage["kind"] == "google-drive" { "Store files in Google Drive" } else { "Store files with GitHub LFS" };
            self.board_write(title, |_| Ok((vec![(STORAGE_FILE.to_string(), data.clone())], vec![])))
        })())
    }

    pub fn set_board_settings(&self, require_review: bool) -> Res<()> {
        on_board(self.board_write("Change vault settings", |b| {
            let mut s = b.settings.clone();
            s["requireReview"] = json!(require_review);
            Ok((vec![(SETTINGS_FILE.to_string(), s)], vec![]))
        }))
    }

    /// Whether the vault requires approval, and whether `p`'s current server version is approved
    /// (reviewState in workflow.ts), for release().
    pub(super) fn approved_on_server(&self, board: &BoardData, p: &str) -> Res<bool> {
        let blob = self.g_soft(&["rev-parse", &format!("{UPSTREAM}:{p}")])?.stdout.trim().to_string();
        let latest = board.reviews.iter().filter(|r| r["path"] == p).fold(None::<&Value>, |best, r| match best {
            Some(b) if r["requestedAt"].as_str() <= b["requestedAt"].as_str() => Some(b),
            _ => Some(r),
        });
        Ok(matches!(latest, Some(r) if !blob.is_empty() && r["blob"] == blob.as_str() && r["state"] == "approved"))
    }
}

fn unique(files: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for f in files {
        if !out.contains(f) {
            out.push(f.clone());
        }
    }
    out
}
