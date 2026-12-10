//! Links to files, error reports and redacting secrets. Ported from src/shared/link.ts,
//! src/core/report.ts and src/core/redact.ts.

use regex::Regex;
use std::sync::OnceLock;

pub const ISSUES_URL: &str = "https://github.com/Olsn-Dev/minivault/issues/new";
/// Kept well below what browsers and GitHub accept in a link.
const MAX_LOG: usize = 3000;

/// encodeURIComponent.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// URLSearchParams' encoding (application/x-www-form-urlencoded).
fn form_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b' ' => out.push('+'),
            b if b.is_ascii_alphanumeric() || b"*-._".contains(&b) => out.push(b as char),
            b => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// URLSearchParams' decoding: '+' is a space, %XX a byte (bad escapes stay as they are).
fn form_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < b.len() => {
                match std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                    Some(x) => {
                        out.push(x);
                        i += 2;
                    }
                    None => out.push(b'%'),
                }
            }
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ----- Links: minivault://open?vault=owner/repo&file=path -----

pub fn make_link(owner: &str, repo: &str, file: &str) -> String {
    format!("minivault://open?vault={owner}/{repo}&file={}", encode_uri_component(file))
}

/// (owner, repo, file) from a link, or None.
pub fn parse_link(url: &str) -> Option<(String, String, String)> {
    let (scheme, rest) = url.trim().split_once(':')?;
    if !scheme.eq_ignore_ascii_case("minivault") {
        return None;
    }
    let query = rest.split_once('?').map(|(_, q)| q).unwrap_or("");
    let query = query.split('#').next().unwrap_or("");
    let get = |name: &str| query.split('&').filter_map(|kv| kv.split_once('=').or(Some((kv, "")))).find(|(k, _)| form_decode(k) == name).map(|(_, v)| form_decode(v));
    let vault = get("vault").unwrap_or_default();
    let mut parts = vault.split('/');
    let (owner, repo) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    let file = get("file").unwrap_or_default();
    static NAME: OnceLock<Regex> = OnceLock::new();
    let name = NAME.get_or_init(|| Regex::new(r"^[A-Za-z0-9._-]+$").unwrap());
    if owner.is_empty() || repo.is_empty() || file.is_empty() || !name.is_match(owner) || !name.is_match(repo) {
        return None;
    }
    Some((owner.into(), repo.into(), file))
}

// ----- Redacting -----

/// Removes tokens, secrets and passwords from text that may be shown or shared.
pub fn redact(text: &str) -> String {
    static R: OnceLock<[Regex; 4]> = OnceLock::new();
    let [userinfo, tokens, scheme, named] = R.get_or_init(|| {
        [
            Regex::new(r"(?i)(https?://)[^\s/@]+@").unwrap(),
            Regex::new(r"\b(gh[opsur]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|ya29\.[A-Za-z0-9._-]+|1//[A-Za-z0-9._-]{20,}|GOCSPX-[A-Za-z0-9_-]+|tok-[A-Za-z0-9-]+)").unwrap(),
            Regex::new(r#"(?i)\b(bearer|basic|token)(\s+)([^\s"'&,]+)"#).unwrap(),
            Regex::new(r#"(?i)(token|authorization|client_secret|refresh_token|access_token|password)(["'\s:=]+)"#).unwrap(),
        ]
    });
    let s = userinfo.replace_all(text, "${1}[hidden]@");
    // 1.x: \b(...) — the "1//" form starts with a digit, so \b applies there too.
    let s = tokens.replace_all(&s, "[hidden]");
    // 1.x uses look-aheads (not in Rust's regex): a value that is already hidden stays as it is.
    let s = scheme.replace_all(&s, |c: &regex::Captures| if c[3].starts_with("[hidden]") { c[0].to_string() } else { format!("{}{}[hidden]", &c[1], &c[2]) });
    hide_named(&s, named)
}

/// 1.x's last rule, `(names)(["'\s:=]+)(?!(?:bearer|basic|token)\s|\[hidden\])[^\s"'&,]+`,
/// with the look-ahead and the backtracking it causes done by hand: when the value right after
/// the longest separator may not be hidden, shorter separators are tried, as JavaScript does.
fn hide_named(s: &str, named: &Regex) -> String {
    let is_value = |c: char| !c.is_whitespace() && !matches!(c, '"' | '\'' | '&' | ',');
    let blocked = |rest: &str| {
        if rest.starts_with("[hidden]") {
            return true;
        }
        ["bearer", "basic", "token"].iter().any(|w| {
            rest.get(..w.len()).is_some_and(|x| x.eq_ignore_ascii_case(w)) && rest[w.len()..].chars().next().is_some_and(char::is_whitespace)
        })
    };
    let mut out = String::new();
    let mut done = 0; // copied up to here
    let mut from = 0; // search from here
    while let Some(c) = named.captures_at(s, from) {
        let (name, sep) = (c.get(1).unwrap(), c.get(2).unwrap());
        let sep_text = sep.as_str();
        // Separator lengths from the longest down (the separator characters are all ASCII).
        let found = (1..=sep_text.len()).rev().find_map(|k| {
            let at = sep.start() + k;
            let rest = &s[at..];
            let len: usize = rest.chars().take_while(|&ch| is_value(ch)).map(char::len_utf8).sum();
            (len > 0 && !blocked(rest)).then_some((at, at + len))
        });
        match found {
            Some((at, end)) => {
                out.push_str(&s[done..name.start()]);
                out.push_str(&s[name.start()..at]);
                out.push_str("[hidden]");
                done = end;
                from = end;
            }
            None => from = name.start() + s[name.start()..].chars().next().map_or(1, char::len_utf8),
        }
        if from > s.len() {
            break;
        }
    }
    out.push_str(&s[done..]);
    out
}

/// Removes secrets, home folders (with the user name) and the given words.
pub fn scrub(text: &str, hide: &[String]) -> String {
    static R: OnceLock<[Regex; 2]> = OnceLock::new();
    let [win, unix] = R.get_or_init(|| [Regex::new(r#"(?i)[A-Za-z]:\\Users\\[^\\\s"']+"#).unwrap(), Regex::new(r#"/(Users|home)/[^/\s"']+"#).unwrap()]);
    let mut s = unix.replace_all(&win.replace_all(&redact(text), "~"), "~").into_owned();
    for w in hide.iter().filter(|w| w.chars().count() >= 2) {
        let re = Regex::new(&format!("(?i){}", regex::escape(w))).unwrap();
        s = re.replace_all(&s, "[vault]").into_owned();
    }
    s
}

/// The option of the issue template's "Operating system" field.
pub fn os_label(platform: &str, release: &str) -> String {
    match platform {
        "darwin" => "macOS (Apple silicon)".into(),
        "win32" => {
            // Windows 11 reports itself as 10.0 with build 22000 or later.
            let build: f64 = release.split('.').nth(2).and_then(|b| b.parse().ok()).unwrap_or(f64::NAN);
            if build >= 22000.0 { "Windows 11" } else { "Windows 10" }.into()
        }
        p => p.into(),
    }
}

/// A link to a new GitHub issue with the template filled in.
pub fn issue_url(kind: &str, version: &str, platform: &str, release: &str, error: Option<&str>, hide: &[String]) -> String {
    let mut q: Vec<(String, String)> = Vec::new();
    if kind == "idea" {
        q.push(("template".into(), "feature_request.yml".into()));
    } else {
        q.push(("template".into(), "bug_report.yml".into()));
        q.push(("version".into(), version.into()));
        q.push(("os".into(), os_label(platform, release)));
        if let Some(e) = error {
            // .slice() in 1.x counts UTF-16 units.
            let log = utf16_prefix(&scrub(e, hide), MAX_LOG);
            let first = utf16_prefix(log.split('\n').next().unwrap_or(""), 80);
            q.push(("log".into(), log));
            q.push(("title".into(), format!("Error: {first}")));
        }
    }
    let qs: Vec<String> = q.iter().map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v))).collect();
    format!("{ISSUES_URL}?{}", qs.join("&"))
}

/// The first `n` UTF-16 units, like String.prototype.slice(0, n) (a split pair is dropped).
pub fn utf16_prefix(s: &str, n: usize) -> String {
    let mut used = 0;
    let mut out = String::new();
    for c in s.chars() {
        used += c.len_utf16();
        if used > n {
            break;
        }
        out.push(c);
    }
    out
}
