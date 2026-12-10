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
