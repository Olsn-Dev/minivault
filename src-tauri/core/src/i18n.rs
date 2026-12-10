//! The language helpers of src/i18n/index.ts that the core needs. The messages themselves stay
//! in the UI (src/i18n), unchanged.

pub fn detect_language(locale: Option<&str>) -> &'static str {
    if locale.map_or(false, |l| l.to_lowercase().starts_with("sv")) {
        "sv"
    } else {
        "en"
    }
}

pub fn is_lang(v: &str) -> bool {
    v == "en" || v == "sv"
}

/// The system's preferred language, for the first start (Electron's
/// `app.getPreferredSystemLanguages()[0]`). macOS: the first of AppleLanguages; Windows: the
/// user's locale name; otherwise LANG.
pub fn system_locale() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let out = std::process::Command::new("defaults").args(["read", "-g", "AppleLanguages"]).output().ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        if let Some(first) = text.split(['"', '\n', '(', ',']).map(str::trim).find(|s| !s.is_empty() && *s != ")") {
            return Some(first.to_string());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let out = std::process::Command::new("reg")
            .args(["query", r"HKCU\Control Panel\International", "/v", "LocaleName"])
            .creation_flags(0x0800_0000)
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        if let Some(v) = text.lines().find(|l| l.contains("LocaleName")).and_then(|l| l.split_whitespace().last()) {
            return Some(v.to_string());
        }
    }
    std::env::var("LANG").ok().filter(|v| !v.is_empty())
}

// ----- Messages -----
//
// The UI's own dictionaries (src/i18n/en.ts and sv.ts) are the only source: they are read as
// they are, so the texts live in one place (and Swedish stays in sv.ts only). A test checks
// that this gives exactly the dictionaries 1.x loads.

static EN_TS: &str = include_str!("../../../src/i18n/en.ts");
static SV_TS: &str = include_str!("../../../src/i18n/sv.ts");

/// One JavaScript string literal (the part after `'key': `), unescaped.
fn js_string(s: &str) -> Option<String> {
    let mut chars = s.chars();
    let q = chars.next().filter(|c| matches!(c, '\'' | '"' | '`'))?;
    let mut out = String::new();
    while let Some(c) = chars.next() {
        match c {
            c if c == q => return Some(out),
            '\\' => match chars.next()? {
                'n' => out.push('\n'),
                't' => out.push('\t'),
                'r' => out.push('\r'),
                'u' => {
                    let rest: String = chars.clone().collect();
                    let (hex, used) = if let Some(r) = rest.strip_prefix('{') {
                        let end = r.find('}')?;
                        (r[..end].to_string(), end + 2)
                    } else {
                        (rest.get(..4)?.to_string(), 4)
                    };
                    out.push(char::from_u32(u32::from_str_radix(&hex, 16).ok()?)?);
                    for _ in 0..used {
                        chars.next();
                    }
                }
                other => out.push(other),
            },
            c => out.push(c),
        }
    }
    None
}

/// The key/value lines of a dictionary file.
pub fn parse_dictionary(ts: &str) -> Vec<(String, String)> {
    ts.lines()
        .filter_map(|l| {
            let l = l.trim();
            let rest = l.strip_prefix('\'')?;
            let end = rest.find('\'')?;
            let key = &rest[..end];
            let value = rest[end + 1..].trim_start().strip_prefix(':')?.trim_start();
            Some((key.to_string(), js_string(value)?))
        })
        .collect()
}

fn dictionary(lang: &str) -> &'static std::collections::HashMap<String, String> {
    use std::collections::HashMap;
    use std::sync::OnceLock;
    static EN: OnceLock<HashMap<String, String>> = OnceLock::new();
    static SV: OnceLock<HashMap<String, String>> = OnceLock::new();
    if lang == "sv" {
        SV.get_or_init(|| parse_dictionary(SV_TS).into_iter().collect())
    } else {
        EN.get_or_init(|| parse_dictionary(EN_TS).into_iter().collect())
    }
}

/// The message for `key` in `lang` (English, then the key itself, when missing), with
/// `{name}` filled from `params` (t() in src/i18n/index.ts).
pub fn t(lang: &str, key: &str, params: &serde_json::Map<String, serde_json::Value>) -> String {
    let template = dictionary(lang).get(key).or_else(|| dictionary("en").get(key)).cloned().unwrap_or_else(|| key.to_string());
    let re = regex::Regex::new(r"\{(\w+)\}").unwrap();
    re.replace_all(&template, |c: &regex::Captures| match params.get(&c[1]) {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(v) => v.to_string(),
        None => c[0].to_string(),
    })
    .into_owned()
}
