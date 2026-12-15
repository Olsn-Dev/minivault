//! The API methods of src/shared/api.ts that are ported so far, with the state behind them.
//! Ported from the matching parts of src/main/main.ts. No window code here: the Tauri shell
//! (src-tauri/src/main.rs) passes calls in and gives the few things that need the operating
//! system (opening a URL, the clipboard, the window theme) as `Host`.

use crate::Lk;
use crate::config::{self, Endpoints};
use crate::error::Error;
use crate::github::{is_valid_repo_name, DeviceCode, GitHubClient, GitHubError, GitHubErrorCode, GitHubUser, TokenSet};
use crate::settings::{self, Settings};
use crate::token_keeper::{Freshness, TokenKeeper};
use crate::token_store::{self, StoredSession};
use crate::drive::DriveClient;
use crate::google::GoogleAuth;
use crate::google_store;
use crate::vault::{StorageFor, Vault, VaultOptions};
use std::collections::HashMap;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The methods answered here; the bridge sends only these to Rust.
/// The only methods the Beta build answers (crate::read_only): reading, signing in, the
/// window's own settings, and exporting lists to files on this computer. Everything else is
/// refused with err.betaReadOnly, so nothing in the vault or on GitHub can change.
pub const READ_ONLY_METHODS: &[&str] = &[
    "appInfo", "setLanguage", "setTheme", "setTutorialSeen", "setSharing", "myStatus", "diagnostics", "focusWindow",
    "takeLink", "copyLink", "currentUser", "startSignIn", "waitSignIn", "cancelSignIn", "openSignInPage",
    "openInstallPage", "signOut", "listRepos", "listOrgs", "knownVaults", "chooseFolder", "folderWarning", "vaultTarget",
    "setupVault", "openVault", "closeVault", "forgetVault", "status", "getLatest", "setMenuState", "newerOf",
    "outsideReferences", "pdfData", "history", "versionInfo", "exportRevisions", "exportList", "exportBom", "structure", "preview", "activity",
    "storage", "snapshots", "notes", "presence", "board", "googleStatus", "cancelGoogleSignIn", "driveProgress", "names", "team",
    "folders", "openFile", "showInFolder", "openBackup", "updateProgress", "openUpdatePage",
];

pub const PORTED: &[&str] = &[
    "appInfo",
    "setLanguage",
    "setTheme",
    "setTutorialSeen",
    "setBetaUpdates",
    "keepLocalData",
    "setWriteProperties",
    "setSharing",
    "currentUser",
    "startSignIn",
    "waitSignIn",
    "cancelSignIn",
    "openSignInPage",
    "openInstallPage",
    "signOut",
    "listRepos",
    "listOrgs",
    "createRepo",
    "knownVaults",
    "folderWarning",
    "vaultTarget",
    "setupVault",
    "openVault",
    "closeVault",
    "forgetVault",
    "status",
    "getLatest",
    "newerOf",
    "updateFiles",
    "repairVault",
    "checkout",
    "checkin",
    "resumeUpload",
    "undoCheckout",
    "forceUnlock",
    "addFiles",
    "history",
    "release",
    "undoRelease",
    "createFolder",
    "moveFiles",
    "copyFiles",
    "writeFileProperties",
    "setPropertyNames",
    "outsideReferences",
    "pdfData",
    "deleteFiles",
    "folders",
    "setFolders",
    "activity",
    "storage",
    "cleanLocal",
    "saveSnapshot",
    "snapshots",
    "restoreSnapshot",
    "deleteSnapshots",
    "setViewOnly",
    "releaseUnchanged",
    "testConnection",
    "notes",
    "board",
    "addNote",
    "commentImage",
    "requestFile",
    "closeRequest",
    "presence",
    "setNoteDone",
    "updateTodo",
    "deleteNote",
    "requestReview",
    "decideReview",
    "withdrawReview",
    "addChange",
    "updateChange",
    "setBoardSettings",
    "addLink",
    "removeLink",
    "ignoreReference",
    "unignoreReference",
    "dismissIssue",
    "undismissIssue",
    "honorRelease",
    "names",
    "team",
    "invite",
    "removeMember",
    "cancelInvitation",
    "protectRevisions",
    "myStatus",
    "setMyStatus",
    "structure",
    "preview",
    "versionInfo",
    "googleStatus",
    "startGoogleSignIn",
    "waitGoogleSignIn",
    "cancelGoogleSignIn",
    "openGoogleSignInPage",
    "googleSignOut",
    "switchToDrive",
    "switchToGitHub",
    "driveProgress",
    "shareDriveFolder",
    "fixDriveObjects",
    "openDriveFolder",
    "openGithubBilling",
    "setMenuState",
    "diagnostics",
    "reportIssue",
    "focusWindow",
    "takeLink",
    "copyLink",
    "chooseFolder",
    "chooseFiles",
    "saveVersion",
    "exportRevisions",
    "exportList",
    "exportBom",
    "openFile",
    "showInFolder",
    "openBackup",
    "checkUpdate",
    "installUpdate",
    "updateProgress",
    "openUpdatePage",
];

/// What the core asks of the window side.
pub trait Host: Send + Sync {
    fn open_url(&self, url: &str);
    fn copy_text(&self, text: &str);
    /// "system", "light" or "dark" (nativeTheme.themeSource in 1.x).
    fn set_theme(&self, theme: &str);
    /// Quits the app (after installing an update).
    fn quit(&self) {}
    /// Brings the window to the front (restoring it when minimised).
    fn focus_window(&self) {}
    /// Builds the menu bar (macOS) in `lang`; commands are usable when a vault is open and the
    /// UI has not turned them off in `enabled`.
    fn set_menu(&self, _lang: &str, _vault: bool, _enabled: &serde_json::Map<String, Value>) {}
    /// A folder picked by the user (may be created in the dialog); None when cancelled.
    fn choose_folder(&self, _default: Option<&Path>) -> Option<PathBuf> {
        None
    }
    /// Files picked by the user; empty when cancelled.
    fn choose_files(&self) -> Vec<PathBuf> {
        vec![]
    }
    /// Where to save a file; `csv` = offer CSV files only. None when cancelled.
    fn save_file(&self, _default: &Path, _csv: bool) -> Option<PathBuf> {
        None
    }
    /// Opens a file or folder with its program (shell.openPath); the error text if it failed.
    fn open_path(&self, _p: &Path) -> Result<(), String> {
        Ok(())
    }
    /// Shows a file selected in Finder or Explorer.
    fn show_in_folder(&self, _p: &Path) {}
    /// The system's regional format, e.g. "sv-SE" (app.getSystemLocale()).
    fn system_locale(&self) -> String {
        crate::i18n::system_locale().unwrap_or_else(|| "en-US".into())
    }
}

/// Methods and the argument positions that hold paths inside the vault (a string or a list).
const VAULT_PATH_ARGS: &[(&str, &[usize])] = &[
    ("copyLink", &[0]),
    ("getLatest", &[0]),
    ("newerOf", &[0]),
    ("updateFiles", &[0]),
    ("checkout", &[0, 1]),
    ("checkin", &[0]),
    ("undoCheckout", &[0]),
    ("forceUnlock", &[0]),
    ("addFiles", &[1]),
    ("createFolder", &[0]),
    ("moveFiles", &[0, 1]),
    ("copyFiles", &[0, 1]),
    ("writeFileProperties", &[0]),
    ("pdfData", &[0]),
    ("outsideReferences", &[0]),
    ("deleteFiles", &[0]),
    ("history", &[0]),
    ("saveVersion", &[0]),
    ("release", &[0]),
    ("undoRelease", &[0]),
    ("exportRevisions", &[0]),
    ("versionInfo", &[0]),
    ("exportBom", &[0]),
    ("preview", &[0]),
    ("saveSnapshot", &[0]),
    ("restoreSnapshot", &[1]),
    ("addNote", &[0]),
    ("requestFile", &[0]),
    ("addLink", &[0, 1]),
    ("setFolders", &[0]),
    ("openFile", &[0]),
    ("showInFolder", &[0]),
];

/// Files the system runs as programs or scripts when they are opened.
pub fn is_program(p: &str) -> bool {
    const KINDS: &[&str] = &[
        "exe", "com", "bat", "cmd", "ps1", "psm1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "msi", "msp", "scr", "pif", "lnk", "url", "hta", "cpl", "jar",
        "reg", "app", "command", "sh", "tool", "pkg", "dmg", "workflow", "scpt", "applescript",
    ];
    let name = p.rsplit(['/', '\\']).next().unwrap_or(p).trim_end_matches(['.', ' ']);
    name.rsplit_once('.').is_some_and(|(_, ext)| KINDS.iter().any(|k| ext.eq_ignore_ascii_case(k)))
}

fn path_strings(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::String(s)) => vec![s.clone()],
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(String::from).collect(),
        _ => vec![],
    }
}

/// A path inside the vault as Git writes it: relative, with `/`, no `..`, no drive letter.
/// An empty path (the vault's top folder) is fine.
pub fn is_vault_relative(p: &str) -> bool {
    let b = p.as_bytes();
    !(p.starts_with('/') || p.starts_with('\\') || p.contains('\0') || (b.len() >= 2 && b[1] == b':' && b[0].is_ascii_alphabetic()))
        && p.split(['/', '\\']).all(|c| c != ".." && !c.trim_end_matches(['.', ' ']).eq_ignore_ascii_case(".git"))
}

/// Clears the "copy to Drive running" flag when it goes out of scope, also after a panic.
struct DriveBusy<'a>(&'a Mutex<(bool, usize, usize)>);
impl Drop for DriveBusy<'_> {
    fn drop(&mut self) {
        self.0.lk().0 = false;
    }
}

/// `p` is inside `dir` (path.resolve(p).startsWith(path.resolve(dir) + sep) in 1.x); with
/// `or_same`, `dir` itself counts too.
fn inside(p: &Path, dir: &Path, or_same: bool) -> bool {
    let abs = |x: &Path| {
        let x = if x.is_absolute() { x.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(x) };
        let mut out = PathBuf::new();
        for c in x.components() {
            match c {
                std::path::Component::ParentDir => {
                    out.pop();
                }
                std::path::Component::CurDir => {}
                other => out.push(other),
            }
        }
        out
    };
    let (p, d) = (abs(p), abs(dir));
    (or_same && p == d) || (p != d && p.starts_with(&d))
}

/// The 20 latest errors, newest first, for "Copy diagnostics": (time, text).
static RECENT_ERRORS: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

/// An ErrorInfo as one line ("key name=value …") or a plain text.
fn remember_error(e: &Value) {
    let text = match e {
        Value::String(s) => s.clone(),
        e => {
            let mut parts = vec![e["key"].as_str().unwrap_or("").to_string()];
            for (k, v) in e["params"].as_object().into_iter().flatten() {
                parts.push(format!("{k}={}", to_str(v)));
            }
            parts.join(" ")
        }
    };
    let text = crate::report::utf16_prefix(&crate::report::redact(&text), 500);
    let mut list = RECENT_ERRORS.lk();
    list.insert(0, (crate::iso_now(), text));
    list.truncate(20);
}

/// SolidWorks' answers that are errors go into "Copy diagnostics", so they can be found later.
fn remember_solidworks(what: &str, results: Vec<crate::sw_bridge::BridgeResult>) -> Vec<crate::sw_bridge::BridgeResult> {
    for r in &results {
        if let Some(e) = &r.error {
            let name = r.file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            remember_error(&json!(format!("SolidWorks ({what}) {name}: {e}")));
        }
    }
    results
}

/// os.release(): the kernel version on macOS ("25.1.0"), "10.0.<build>" on Windows.
pub fn os_release() -> String {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let out = std::process::Command::new("cmd").args(["/c", "ver"]).creation_flags(0x0800_0000).output().ok();
        let text = out.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
        let v = text.split("Version ").nth(1).unwrap_or("").trim().trim_end_matches(']');
        return v.splitn(4, '.').take(3).collect::<Vec<_>>().join(".");
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("uname").arg("-r").output().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default()
    }
}

/// A host that does nothing, for tests and automation.
pub struct NoHost;
impl Host for NoHost {
    fn open_url(&self, _: &str) {}
    fn copy_text(&self, _: &str) {}
    fn set_theme(&self, _: &str) {}
}

/// A sign-in that waits for the user to approve the code on GitHub.
struct Pending {
    code: DeviceCode,
    cancelled: Arc<AtomicBool>,
}

pub struct App {
    pub endpoints: Endpoints,
    pub user_data: PathBuf,
    /// "darwin" or "win32", as `process.platform`.
    pub platform: &'static str,
    pub version: String,
    github: GitHubClient,
    keeper: TokenKeeper<GitHubClient>,
    settings: Mutex<Settings>,
    /// "Remember me": keep the tokens on disk, so a renewed token must be saved too.
    remember: AtomicBool,
    /// Shared with every vault (Fas 2), so Git and Git LFS use a renewed token at once.
    git_token: Arc<Mutex<String>>,
    user: Mutex<Option<GitHubUser>>,
    pending: Mutex<Option<Pending>>,
    host: Box<dyn Host>,
    /// The open vault and where it is ({ dir, owner, repo }).
    vault: Mutex<Option<(Arc<Vault>, Value)>>,
    /// GitHub login -> display name, for lock owners.
    display_names: Mutex<HashMap<String, String>>,
    presence: Mutex<PresenceState>,
    /// When to share file summaries next (ms since 1970; 0 = not planned), and whether it runs.
    summaries_due: Mutex<i64>,
    summaries_running: AtomicBool,
    google_keeper: TokenKeeper<GoogleAuth>,
    /// The signed-in Google account (email, name), read once.
    google_account: Mutex<Option<(String, String)>>,
    pending_google: Mutex<Option<Pending>>,
    /// Progress of copying a vault's files to Drive or back: (running, done, total).
    drive_copy: Mutex<(bool, usize, usize)>,
    updater: crate::updater::Updater,
    /// A minivault:// link the UI has not taken yet: (owner, repo, file).
    pending_link: Mutex<Option<(String, String, String)>>,
    /// The menu bar's state from the UI, and what was last built (refreshMenu in main.ts).
    menu_state: Mutex<(bool, serde_json::Map<String, Value>)>,
    last_menu: Mutex<String>,
}

/// What this computer last told the team about this person (see share_presence).
#[derive(Default)]
struct PresenceState {
    shared: bool,
    shared_at: Option<String>,
    error: Option<Value>,
    /// Away without having chosen it: locked, asleep, or not used for a while (set by the shell).
    auto_away: bool,
    /// The file last opened through MiniVault (set when opening files comes, phase 5).
    last_opened: Option<String>,
    my_checkouts: usize,
    /// When to share next (ms since 1970); 0 = not scheduled.
    due_at: i64,
}

/// How often the team is told this person is still online.
const PRESENCE_EVERY_MS: i64 = 2 * 60_000;

type Res<T> = Result<T, Error>;

impl App {
    pub fn new(endpoints: Endpoints, user_data: PathBuf, version: &str, host: Box<dyn Host>) -> Self {
        let github = GitHubClient::new(crate::github::GitHubEndpoints {
            web_url: endpoints.web_url.clone(),
            api_url: endpoints.api_url.clone(),
            client_id: endpoints.client_id.clone(),
        });
        let settings = settings::load(&user_data, crate::i18n::system_locale);
        // The Google client secret: from the environment in development, else the one built into
        // release builds (only for the built-in client), else the developer's own client file.
        // Put together only when a request needs it.
        let (env_secret, ud, gid) = (endpoints.google_client_secret.clone(), user_data.clone(), endpoints.google_client_id.clone());
        let builtin_client = gid == crate::config::DEFAULT_GOOGLE_CLIENT_ID;
        let google = GoogleAuth::new(
            &endpoints.google_oauth_url,
            &endpoints.google_client_id,
            Box::new(move || {
                env_secret
                    .clone()
                    .or_else(|| if builtin_client { crate::google::embedded_client_secret() } else { None })
                    .or_else(|| crate::google::load_client_secret(&ud, &gid))
            }),
        );
        host.set_theme(&settings.theme);
        Self {
            keeper: TokenKeeper::new(github.clone()),
            github,
            settings: Mutex::new(settings),
            remember: AtomicBool::new(true),
            git_token: Arc::new(Mutex::new(String::new())),
            vault: Mutex::new(None),
            display_names: Mutex::new(HashMap::new()),
            presence: Mutex::new(PresenceState::default()),
            summaries_due: Mutex::new(0),
            summaries_running: AtomicBool::new(false),
            google_keeper: TokenKeeper::new(google),
            google_account: Mutex::new(None),
            pending_google: Mutex::new(None),
            drive_copy: Mutex::new((false, 0, 0)),
            pending_link: Mutex::new(None),
            menu_state: Mutex::new((false, serde_json::Map::new())),
            last_menu: Mutex::new(String::new()),
            updater: crate::updater::Updater::new(std::env::var("MINIVAULT_UPDATE_API").ok().filter(|_| !crate::REAL_ID), user_data.clone()),
            user: Mutex::new(None),
            pending: Mutex::new(None),
            platform: if cfg!(windows) { "win32" } else { "darwin" },
            version: version.to_string(),
            endpoints,
            user_data,
            host,
        }
    }

    pub fn is_ported(method: &str) -> bool {
        PORTED.contains(&method)
    }

    /// One API call from the UI. `args` as the UI passed them.
    pub fn call(&self, method: &str, args: &[Value]) -> Value {
        let arg = |i: usize| args.get(i).cloned().unwrap_or(Value::Null);
        let unit = Value::Null;
        // Paths inside the vault, checked once here for every method that takes them: never
        // absolute, never "..", so nothing outside the vault folder can be reached through them.
        if let Some((_, idx)) = VAULT_PATH_ARGS.iter().find(|(m, _)| *m == method) {
            if let Some(bad) = idx.iter().flat_map(|&i| path_strings(args.get(i))).find(|p| !is_vault_relative(p)) {
                eprintln!("{method}: refused path {bad:?}");
                return json!({ "ok": false, "error": { "key": "err.badPath", "params": { "path": bad } } });
            }
        }
        if crate::read_only() {
            // No updates in the Beta: an update for 1.x must never be installed over it.
            if method == "checkUpdate" {
                return json!({ "ok": true, "value": null });
            }
            if !READ_ONLY_METHODS.contains(&method) {
                return json!({ "ok": false, "error": { "key": "err.betaReadOnly", "params": {} } });
            }
        }
        match method {
            "appInfo" => self.app_info(),
            "setLanguage" => {
                if let Some(l) = arg(0).as_str().filter(|l| crate::i18n::is_lang(l)) {
                    self.update_settings(|s| s.language = l.to_string());
                }
                self.refresh_menu();
                unit
            }
            "setTheme" => {
                if let Some(t) = arg(0).as_str().filter(|t| ["system", "light", "dark"].contains(t)) {
                    self.host.set_theme(t);
                    self.update_settings(|s| s.theme = t.to_string());
                }
                unit
            }
            "setBetaUpdates" => {
                let on = arg(0) == Value::Bool(true);
                self.update_settings(|s| s.beta_updates = on);
                unit
            }
            // 1.2.8 keeps a copy of the window's saved choices for the next major version; v2 does
            // the same, so going back to 1.x and forward again keeps them.
            "keepLocalData" => {
                if let Err(e) = crate::local_data::keep(&self.user_data, &arg(0), &self.version) {
                    eprintln!("could not keep the local data: {e}");
                }
                unit
            }
            "setTutorialSeen" => {
                self.update_settings(|s| s.tutorial_seen = true);
                unit
            }
            "setWriteProperties" => {
                let on = arg(0) == Value::Bool(true);
                self.update_settings(|s| s.write_properties = on);
                if let Some((v, _)) = self.vault.lk().as_ref() {
                    v.set_property_writer(self.property_writer());
                }
                unit
            }
            "setPropertyNames" => {
                let names = crate::settings::clean_property_names(Some(&arg(0)));
                self.update_settings(|s| s.property_names = names.clone());
                if let Some((v, _)) = self.vault.lk().as_ref() {
                    v.set_property_names(crate::vault::PropertyNames::from_json(&names));
                }
                unit
            }
            "setSharing" => {
                let c = arg(0);
                self.update_settings(|s| {
                    if let Some(n) = c.get("notifications").and_then(Value::as_bool) {
                        s.notifications = Some(n);
                    }
                    if let Some(p) = c.get("presence").and_then(Value::as_str).filter(|p| settings::is_presence_mode(p)) {
                        s.presence = Some(p.to_string());
                    }
                });
                self.share_presence();
                unit
            }
            "currentUser" => self.wrap(|| self.current_user()),
            "startSignIn" => self.wrap(|| self.start_sign_in()),
            "waitSignIn" => self.wrap(|| self.wait_sign_in(arg(0) != Value::Bool(false))),
            "cancelSignIn" => {
                if let Some(p) = self.pending.lk().take() {
                    p.cancelled.store(true, Ordering::SeqCst);
                }
                unit
            }
            "openSignInPage" => {
                if let Some(p) = self.pending.lk().as_ref() {
                    self.host.open_url(&p.code.verification_uri);
                }
                unit
            }
            "openInstallPage" => {
                self.host.open_url(&self.github.install_url(&self.endpoints.app_slug));
                unit
            }
            "signOut" => {
                self.leave_presence();
                self.forget_sign_in();
                *self.vault.lk() = None;
                unit
            }
            "listRepos" => self.wrap(|| Ok(json!(self.github.list_repos(&self.require_token()?)?))),
            "listOrgs" => self.wrap(|| Ok(json!(self.github.list_orgs(&self.require_token()?)?))),
            "createRepo" => self.wrap(|| {
                let name = arg(1).as_str().unwrap_or_default().to_string();
                if !is_valid_repo_name(&name) {
                    return Err(Error::app("err.invalidRepoName"));
                }
                let org = arg(0).as_str().map(str::to_string);
                Ok(json!(self.github.create_repo(&self.require_token()?, org.as_deref(), &name, "MiniVault: SolidWorks files")?))
            }),
            "knownVaults" => {
                let s = self.settings.lk();
                Value::Array(
                    s.vaults
                        .iter()
                        .filter(|v| v.get("dir").and_then(Value::as_str).map_or(false, |d| PathBuf::from(d).join(".git").exists()))
                        .cloned()
                        .collect(),
                )
            }
            "folderWarning" => folder_warning(arg(0).as_str().unwrap_or_default()),
            "vaultTarget" => self.vault_target_view(&str_arg(&arg(0)), &str_arg(&arg(1)), &str_arg(&arg(2))),
            "setupVault" => self.wrap(|| {
                let (owner, repo, parent) = (str_arg(&arg(0)), str_arg(&arg(1)), str_arg(&arg(2)));
                self.setup_vault(&owner, &repo, &parent, arg(3) == Value::Bool(true), arg(4) == Value::Bool(true))
            }),
            "openVault" => self.wrap(|| self.open_vault(&str_arg(&arg(0)))),
            "closeVault" => {
                self.leave_presence();
                *self.vault.lk() = None;
                self.update_settings(|s| s.last_vault = None);
                unit
            }
            "forgetVault" => {
                let dir = str_arg(&arg(0));
                self.update_settings(|s| s.vaults.retain(|v| v.get("dir").and_then(Value::as_str) != Some(dir.as_str())));
                unit
            }
            "status" => self.wrap(|| self.status(arg(0) != Value::Bool(false))),
            "getLatest" => self.wrap(|| Ok(self.require_vault()?.get_latest(&strings(&arg(0)))?.to_json())),
            "newerOf" => self.wrap(|| Ok(json!(self.require_vault()?.newer_of(&strings(&arg(0)))?))),
            "updateFiles" => self.wrap(|| Ok(self.require_vault()?.update_files(&strings(&arg(0)))?.to_json())),
            "repairVault" => self.wrap(|| Ok(self.require_vault()?.repair()?.to_json())),
            // Making checked-out files writable in an open SolidWorks comes with the SolidWorks bridge.
            "checkout" => self.wrap(|| {
                let v = self.require_vault()?;
                let r = v.checkout(&strings(&arg(0)), &strings(&arg(1)))?;
                let mut view = r.to_json();
                // Files already open in SolidWorks are read-only there: make them writable at once.
                let sw: Vec<&String> = r.locked.iter().filter(|p| crate::vault::kind_of(p).is_some()).collect();
                if !sw.is_empty() && crate::sw_bridge::available() {
                    let results = remember_solidworks("make writable", crate::sw_bridge::make_writable(&sw.iter().map(|p| v.dir.join(p)).collect::<Vec<_>>()));
                    view["solidWorksTried"] = json!(results.iter().all(|x| x.error.is_none()));
                    view["writableInSolidWorks"] = json!(sw.iter().zip(&results).filter(|(_, x)| x.changed).map(|(p, _)| p.as_str()).collect::<Vec<_>>());
                }
                Ok(view)
            }),
            "checkin" => self.wrap(|| {
                let r = self.require_vault()?.checkin(&strings(&arg(0)), &str_arg(&arg(1)))?.to_json();
                self.share_summaries_soon(5_000);
                Ok(r)
            }),
            "resumeUpload" => self.wrap(|| {
                let r = self.require_vault()?.resume_pending()?.to_json();
                self.share_summaries_soon(5_000);
                Ok(r)
            }),
            "undoCheckout" => self.wrap(|| self.require_vault()?.undo_checkout(&strings(&arg(0)), arg(1) == Value::Bool(true))),
            "forceUnlock" => self.wrap(|| self.force_unlock(&str_arg(&arg(0)))),
            "addFiles" => self.wrap(|| self.add_files(&arg(0), &arg(1))),
            "createFolder" => self.wrap(|| Ok(self.require_vault()?.create_folder(&str_arg(&arg(0)))?.to_json())),
            "moveFiles" => self.wrap(|| Ok(self.require_vault()?.move_files(&strings(&arg(0)), &str_arg(&arg(1)))?.to_json())),
            "outsideReferences" => self.wrap(|| Ok(json!(self.require_vault()?.outside_references(&strings(&arg(0)))?))),
            "copyFiles" => self.wrap(|| Ok(json!(self.require_vault()?.copy_files(&strings(&arg(0)), &str_arg(&arg(1)))?))),
            "writeFileProperties" => self.wrap(|| {
                let props = arg(1).as_object().cloned().unwrap_or_default();
                let problems = self.require_vault()?.write_file_properties(&str_arg(&arg(0)), props)?;
                Ok(json!({ "problems": problems.into_iter().map(|(path, error)| json!({ "path": path, "error": error })).collect::<Vec<_>>() }))
            }),
            "deleteFiles" => self.wrap(|| {
                let (r, backup) = self.require_vault()?.delete_files(&strings(&arg(0)), &str_arg(&arg(1)))?;
                let mut v = r.to_json();
                if let Some(b) = backup {
                    v["backupDir"] = json!(b);
                }
                Ok(v)
            }),
            "folders" => self.wrap(|| {
                let v = self.require_vault()?;
                Ok(json!({ "all": v.all_folders()?, "selected": v.sparse_folders()?, "newBig": v.new_big_folders() }))
            }),
            "setFolders" => self.wrap(|| {
                let list = arg(0).as_array().map(|_| strings(&arg(0)));
                self.require_vault()?.set_folders(list.as_deref())?;
                Ok(Value::Null)
            }),
            "activity" => self.wrap(|| Ok(json!(self.require_vault()?.activity(60)?))),
            "storage" => self.wrap(|| self.require_vault()?.storage()),
            "cleanLocal" => self.wrap(|| Ok(json!(self.require_vault()?.clean_local()?))),
            "saveSnapshot" => self.wrap(|| self.require_vault()?.save_snapshot(&strings(&arg(0)), &str_arg(&arg(1)))),
            "snapshots" => self.wrap(|| Ok(json!(self.require_vault()?.snapshots()))),
            "restoreSnapshot" => self.wrap(|| Ok(json!({ "backupDir": self.require_vault()?.restore_snapshot(&str_arg(&arg(0)), &str_arg(&arg(1)))? }))),
            "deleteSnapshots" => self.wrap(|| {
                let ids = arg(0).as_array().map(|_| strings(&arg(0)));
                self.require_vault()?.delete_snapshots(ids.as_deref());
                Ok(Value::Null)
            }),
            "setViewOnly" => self.wrap(|| {
                let v = self.require_vault()?;
                let on = arg(0) == Value::Bool(true);
                if on {
                    // Share what this computer knows about its files before they are removed from it.
                    loop {
                        match v.publish_summaries() {
                            Ok(n) if n >= 200 => continue,
                            Ok(_) => break,
                            Err(e) => {
                                eprintln!("sharing file summaries failed: {e}");
                                break;
                            }
                        }
                    }
                }
                v.set_view_only(on)?;
                if !on {
                    self.share_summaries_soon(5_000);
                }
                Ok(Value::Null)
            }),
            "structure" => self.wrap(|| self.require_vault()?.structure()),
            "versionInfo" => self.wrap(|| {
                let (mut info, png) = self.require_vault()?.version_info(&to_str(&arg(0)), &to_str(&arg(1)))?;
                // As the window shows it: at most 480 pixels wide.
                let m = info.as_object_mut().unwrap();
                let size = m.shift_remove("size").unwrap_or(json!(0));
                m.insert("preview".into(), png.and_then(|b| crate::picture::data_url(&b, 480)).map_or(Value::Null, Value::String));
                m.insert("size".into(), size);
                Ok(info)
            }),
            "pdfData" => self.wrap(|| Ok(self.require_vault()?.pdf_data(&str_arg(&arg(0)))?.map_or(Value::Null, |b| {
                use base64::Engine;
                Value::String(base64::engine::general_purpose::STANDARD.encode(b))
            }))),
            "preview" => self.wrap(|| {
                let png = self.require_vault()?.preview(&str_arg(&arg(0)))?;
                let size = arg(1).as_f64().filter(|s| s.is_finite() && *s >= 1.0).unwrap_or(1.0) as u32;
                Ok(png.and_then(|b| crate::picture::data_url(&b, size)).map_or(Value::Null, Value::String))
            }),
            "releaseUnchanged" => self.wrap(|| self.release_unchanged()),
            "testConnection" => self.wrap(|| Ok(self.test_connection())),
            "setMenuState" => {
                let st = arg(0);
                *self.menu_state.lk() = (st["vault"] == Value::Bool(true), st["enabled"].as_object().cloned().unwrap_or_default());
                self.refresh_menu();
                unit
            }
            // ----- Help, links and the window -----
            "diagnostics" => {
                let text = self.diagnostics_text();
                self.host.copy_text(&text);
                json!(text)
            }
            "reportIssue" => {
                let kind = if arg(0) == json!("idea") { "idea" } else { "bug" };
                let errors: Vec<String> = arg(1).as_array().into_iter().flatten().map(|e| crate::i18n::t("en", e["key"].as_str().unwrap_or(""), e["params"].as_object().unwrap_or(&serde_json::Map::new()))).collect();
                let error = errors.join("\n");
                let hide: Vec<String> = self.vault_ref().map(|(o, r)| vec![o, r]).unwrap_or_default();
                let (platform, _) = crate::update::this_system();
                let url = crate::report::issue_url(kind, &self.version, platform, &os_release(), (!error.is_empty()).then_some(error.as_str()), &hide);
                self.host.open_url(&url);
                unit
            }
            "focusWindow" => {
                self.host.focus_window();
                unit
            }
            "takeLink" => self.pending_link.lk().take().map_or(Value::Null, |(owner, repo, file)| json!({ "owner": owner, "repo": repo, "file": file })),
            "copyLink" => self.wrap(|| {
                let (owner, repo) = self.vault_ref()?;
                let link = crate::report::make_link(&owner, &repo, &to_str(&arg(0)));
                self.host.copy_text(&link);
                Ok(json!(link))
            }),
            // ----- Files and dialogs -----
            "chooseFolder" => self.host.choose_folder(None).map_or(Value::Null, |p| json!(p.to_string_lossy())),
            "chooseFiles" => self.wrap(|| Ok(json!(self.host.choose_files().iter().map(|p| p.to_string_lossy()).collect::<Vec<_>>()))),
            "saveVersion" => self.wrap(|| self.save_version(&to_str(&arg(0)), &to_str(&arg(1)), &to_str(&arg(2)))),
            "exportRevisions" => self.wrap(|| self.export_revisions(&strings(&arg(0)), arg(1) == Value::Bool(true))),
            "exportList" => self.wrap(|| self.export_list()),
            "exportBom" => self.wrap(|| self.export_bom(&to_str(&arg(0)), arg(1) == Value::Bool(true))),
            "openFile" => self.wrap(|| {
                let v = self.require_vault()?;
                let p = to_str(&arg(0));
                // A program (checked in by anyone, or by a stolen account) would start: only after
                // the person said yes to that file (second argument).
                if is_program(&p) && arg(1) != Value::Bool(true) {
                    return Err(crate::vault::app_err("err.isProgram", json!({ "file": p.rsplit('/').next().unwrap_or(&p) })));
                }
                self.presence.lk().last_opened = Some(p.clone());
                self.host.open_path(&v.dir.join(&p)).map_err(|e| crate::vault::app_err("err.openFailed", json!({ "details": e })))?;
                Ok(Value::Null)
            }),
            "showInFolder" => {
                if let Ok(v) = self.require_vault() {
                    self.host.show_in_folder(&v.dir.join(to_str(&arg(0))));
                }
                unit
            }
            "openBackup" => {
                if let Ok(v) = self.require_vault() {
                    let dir = PathBuf::from(to_str(&arg(0)));
                    if inside(&dir, &v.dir, true) {
                        let _ = self.host.open_path(&dir);
                    }
                }
                unit
            }
            // ----- Updates -----
            "checkUpdate" => self.wrap(|| {
                let token = self.keeper.tokens().map(|t| t.token);
                let beta = self.settings.lk().beta_updates;
                self.updater.check(&self.version, token.as_deref(), beta)
            }),
            "installUpdate" => self.wrap(|| {
                if self.updater.install()? {
                    self.host.quit();
                }
                Ok(Value::Null)
            }),
            "updateProgress" => self.updater.progress(),
            "openUpdatePage" => {
                let url = to_str(&arg(0));
                if url.starts_with("https://github.com/") {
                    self.host.open_url(&url);
                }
                unit
            }
            // ----- Google Drive storage -----
            "googleStatus" => self.wrap(|| self.google_status()),
            "startGoogleSignIn" => self.wrap(|| {
                if let Some(p) = self.pending_google.lk().take() {
                    p.cancelled.store(true, Ordering::SeqCst);
                }
                let code = self.google_keeper.client().request_device_code()?;
                self.host.copy_text(&code.user_code);
                let v = json!({ "userCode": code.user_code, "verificationUri": code.verification_uri, "expiresIn": code.expires_in });
                *self.pending_google.lk() = Some(Pending { code, cancelled: Arc::new(AtomicBool::new(false)) });
                Ok(v)
            }),
            "waitGoogleSignIn" => self.wrap(|| self.wait_google_sign_in()),
            "cancelGoogleSignIn" => {
                if let Some(p) = self.pending_google.lk().take() {
                    p.cancelled.store(true, Ordering::SeqCst);
                }
                unit
            }
            "openGoogleSignInPage" => {
                if let Some(p) = self.pending_google.lk().as_ref() {
                    self.host.open_url(&p.code.verification_uri);
                }
                unit
            }
            "googleSignOut" => {
                self.forget_google();
                unit
            }
            "switchToDrive" => self.wrap(|| self.switch_to_drive()),
            "switchToGitHub" => self.wrap(|| self.switch_to_github()),
            "driveProgress" => {
                let (running, done, total) = *self.drive_copy.lk();
                json!({ "running": running, "done": done, "total": total })
            }
            "shareDriveFolder" => self.wrap(|| {
                let v = self.require_vault()?;
                let address = if arg(0).is_null() { String::new() } else { to_str(&arg(0)) }.trim().to_string();
                static EMAIL: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
                if !EMAIL.get_or_init(|| regex::Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").unwrap()).is_match(&address) {
                    return Err(Error::app("err.invalidEmail"));
                }
                let s = v.board()?.0.storage;
                let Some(folder) = s["folderId"].as_str().filter(|_| s["kind"] == "google-drive") else { return Err(Error::app("err.driveNotUsed")) };
                self.drive_client()?.share(folder, &address, "writer")?;
                Ok(Value::Null)
            }),
            "fixDriveObjects" => self.wrap(|| self.fix_drive_objects()),
            "openGithubBilling" => self.wrap(|| {
                // The owner's billing page is where GitHub shows its own Git LFS figure.
                let (owner, repo) = self.vault_ref()?;
                let is_org = self.github.owner_is_org(&self.require_token()?, &owner, &repo)?;
                let url = if is_org {
                    format!("https://github.com/organizations/{}/settings/billing", crate::github::encode_uri_component(&owner))
                } else {
                    "https://github.com/settings/billing".to_string()
                };
                self.host.open_url(&url);
                Ok(Value::Null)
            }),
            "openDriveFolder" => self.wrap(|| {
                let s = self.require_vault()?.board()?.0.storage;
                let Some(folder) = s["folderId"].as_str().filter(|_| s["kind"] == "google-drive") else { return Err(Error::app("err.driveNotUsed")) };
                self.host.open_url(&crate::drive::folder_url(folder));
                Ok(Value::Null)
            }),
            // ----- The board -----
            "notes" => self.wrap(|| {
                let (b, offline) = self.require_vault()?.board()?;
                Ok(json!({ "notes": b.notes, "offline": offline }))
            }),
            "board" => self.wrap(|| {
                let v = self.require_vault()?;
                let (b, offline) = v.board()?;
                // The admin may have switched the vault's storage: follow it on this computer too.
                if let Err(e) = v.follow_storage(Some(&b.storage)) {
                    eprintln!("following the vault storage failed: {e}");
                }
                Ok(b.to_json(offline))
            }),
            "addNote" => self.wrap(|| {
                let images = arg(5).as_array().cloned().unwrap_or_default();
                self.require_vault()?.add_note(&to_str(&arg(0)), &to_str(&arg(1)), arg(2) == Value::Bool(true), &logins(&arg(3)), arg(4).as_str(), &images)
            }),
            "commentImage" => self.wrap(|| Ok(self.require_vault()?.comment_image(&to_str(&arg(0))))),
            "requestFile" => self.wrap(|| self.require_vault()?.request_file(&to_str(&arg(0)), arg(1).as_str().unwrap_or(""), false)),
            "closeRequest" => self.wrap(|| self.require_vault()?.close_request(&to_str(&arg(0))).map(|_| Value::Null)),
            "presence" => self.wrap(|| Ok(json!(self.require_vault()?.presence()?))),
            "setNoteDone" => self.wrap(|| self.require_vault()?.set_note_done(&to_str(&arg(0)), arg(1) == Value::Bool(true)).map(|_| Value::Null)),
            "updateTodo" => self.wrap(|| {
                // null clears a field; a missing or other value leaves it.
                let patch = arg(1);
                let field = |k: &str| match patch.get(k) {
                    Some(Value::Null) => Some(None),
                    Some(Value::String(s)) => Some(Some(s.as_str())),
                    _ => None,
                };
                // `assignees` (a list, wish 2) or `assignee` (one person, as 1.x sends it).
                let who = match (patch.get("assignees"), patch.get("assignee")) {
                    (Some(v), _) | (None, Some(v)) => Some(logins(v)),
                    _ => None,
                };
                self.require_vault()?.update_todo(&to_str(&arg(0)), who, field("due")).map(|_| Value::Null)
            }),
            "deleteNote" => self.wrap(|| self.require_vault()?.delete_note(&to_str(&arg(0))).map(|_| Value::Null)),
            "requestReview" => self.wrap(|| {
                let message = if arg(1).is_null() { String::new() } else { to_str(&arg(1)) };
                self.require_vault()?.request_review(&to_str(&arg(0)), &message, arg(2).as_str())
            }),
            "decideReview" => self.wrap(|| {
                let comment = if arg(2).is_null() { String::new() } else { to_str(&arg(2)) };
                self.require_vault()?.decide_review(&to_str(&arg(0)), arg(1) == Value::Bool(true), &comment).map(|_| Value::Null)
            }),
            "withdrawReview" => self.wrap(|| self.require_vault()?.withdraw_review(&to_str(&arg(0))).map(|_| Value::Null)),
            "addChange" => self.wrap(|| {
                let reason = if arg(1).is_null() { String::new() } else { to_str(&arg(1)) };
                let files: Vec<String> = arg(2).as_array().map(|a| a.iter().map(to_str).collect()).unwrap_or_default();
                self.require_vault()?.add_change(&to_str(&arg(0)), &reason, &files)
            }),
            "updateChange" => self.wrap(|| {
                let patch = arg(1);
                let files: Option<Vec<String>> = patch.get("files").and_then(Value::as_array).map(|a| a.iter().map(to_str).collect());
                let status = patch.get("status").and_then(Value::as_str).filter(|s| ["open", "done", "cancelled"].contains(s));
                self.require_vault()?
                    .update_change(&to_str(&arg(0)), patch.get("title").and_then(Value::as_str), patch.get("reason").and_then(Value::as_str), files.as_deref(), status)
                    .map(|_| Value::Null)
            }),
            "setBoardSettings" => self.wrap(|| self.require_vault()?.set_board_settings(arg(0).get("requireReview") == Some(&Value::Bool(true))).map(|_| Value::Null)),
            "addLink" => self.wrap(|| {
                let q = js_number(&arg(2));
                self.require_vault()?.add_link(&to_str(&arg(0)), &to_str(&arg(1)), if q.is_nan() || q == 0.0 { 1.0 } else { q }).map(|_| Value::Null)
            }),
            "removeLink" => self.wrap(|| self.require_vault()?.remove_link(&to_str(&arg(0))).map(|_| Value::Null)),
            "ignoreReference" => self.wrap(|| self.require_vault()?.ignore_reference(&to_str(&arg(0)), &to_str(&arg(1))).map(|_| Value::Null)),
            "unignoreReference" => self.wrap(|| self.require_vault()?.unignore_reference(&to_str(&arg(0))).map(|_| Value::Null)),
            "dismissIssue" => self.wrap(|| self.require_vault()?.dismiss_issue(&to_str(&arg(0)), &to_str(&arg(1))).map(|_| Value::Null)),
            "undismissIssue" => self.wrap(|| self.require_vault()?.undismiss_issue(&to_str(&arg(0))).map(|_| Value::Null)),
            "honorRelease" => self.wrap(|| self.honor_release(&arg(0))),
            "names" => self.wrap(|| Ok(self.names(&arg(0)))),
            "team" => self.wrap(|| {
                let (o, r) = self.vault_ref()?;
                Ok(json!(self.github.team(&self.require_token()?, &o, &r)?))
            }),
            "invite" => self.wrap(|| self.invite(&to_str(&arg(0)), arg(1).as_str() != Some("read"))),
            "removeMember" => self.wrap(|| {
                let (o, r) = self.vault_ref()?;
                self.github.remove_member(&self.require_token()?, &o, &r, &to_str(&arg(0)))?;
                Ok(Value::Null)
            }),
            "cancelInvitation" => self.wrap(|| {
                let (o, r) = self.vault_ref()?;
                self.github.cancel_invitation(&self.require_token()?, &o, &r, arg(0).as_u64().unwrap_or(0))?;
                Ok(Value::Null)
            }),
            "protectRevisions" => self.wrap(|| {
                self.github.protect_revisions(&self.require_token()?, &to_str(&arg(0)), &to_str(&arg(1)))?;
                Ok(Value::Null)
            }),
            "myStatus" => self.my_status(),
            "setMyStatus" => {
                let choice = arg(0);
                self.update_settings(|s| match choice.as_str() {
                    Some("hidden") => {
                        if s.presence.as_deref().is_some_and(|p| p != "off") {
                            s.presence_before = s.presence.clone();
                        }
                        s.presence = Some("off".into());
                        s.away = false;
                    }
                    Some(c @ ("online" | "away")) => {
                        if s.presence.as_deref().is_none_or(|p| p == "off") {
                            s.presence = Some(s.presence_before.clone().unwrap_or_else(|| "online".into()));
                        }
                        s.away = c == "away";
                    }
                    _ => {}
                });
                self.share_presence();
                self.my_status()
            }
            "history" => self.wrap(|| Ok(json!(self.require_vault()?.history(&str_arg(&arg(0)))?))),
            "undoRelease" => self.wrap(|| {
                let letter = self.require_vault()?.undo_release(&str_arg(&arg(0)))?;
                self.share_summaries_soon(5_000);
                Ok(json!({ "revision": letter }))
            }),
            "release" => self.wrap(|| {
                let (r, problems) = self.require_vault()?.release(&strings(&arg(0)), &str_arg(&arg(1)))?;
                self.share_summaries_soon(5_000);
                let mut out = json!({ "released": r.iter().map(|(p, l)| json!({ "path": p, "revision": l })).collect::<Vec<_>>() });
                if !problems.is_empty() {
                    out["propertyProblems"] = crate::vault::problems_json(&problems);
                }
                Ok(out)
            }),
            _ => json!({ "ok": false, "error": { "key": "err.unexpected", "params": { "details": format!("{method} is not in v2 yet") } } }),
        }
    }

    pub fn settings(&self) -> Settings {
        self.settings.lk().clone()
    }

    /// The token Git and Git LFS send (empty when signed out).
    pub fn git_token(&self) -> String {
        self.git_token.lk().clone()
    }

    fn update_settings(&self, change: impl FnOnce(&mut Settings)) {
        let mut s = self.settings.lk();
        change(&mut s);
        if let Err(e) = settings::save(&self.user_data, &s) {
            eprintln!("could not save settings: {e}");
        }
    }

    fn app_info(&self) -> Value {
        let s = self.settings.lk();
        let mut v = json!({
            "platform": self.platform,
            "version": self.version,
            "language": s.language,
            "theme": s.theme,
            "tutorialSeen": s.tutorial_seen,
            // The Beta build: view only, changes nothing (the UI says so and hides what writes).
            "betaReadOnly": crate::read_only(),
            // SolidWorks is installed here (Windows only; looked up once).
            "solidWorks": crate::sw_bridge::available(),
            "writeProperties": s.write_properties,
            "propertyNames": Value::Object(s.property_names.clone()),
            "betaUpdates": s.beta_updates,
        });
        if let Some(n) = s.notifications {
            v["notifications"] = n.into();
        }
        if let Some(p) = &s.presence {
            v["presence"] = p.clone().into();
        }
        v
    }

    /// `wrap()` in main.ts: renews the token if needed, then gives `{ ok, value }` or `{ ok, error }`.
    fn wrap(&self, f: impl FnOnce() -> Res<Value>) -> Value {
        self.ensure_fresh_token();
        match f() {
            Ok(value) => json!({ "ok": true, "value": value }),
            Err(e) => {
                eprintln!("{e}");
                let info = e.info();
                remember_error(&info);
                json!({ "ok": false, "error": info })
            }
        }
    }

    /// Renews the token shortly before it expires; called before every request and every
    /// 5 minutes by the shell.
    pub fn ensure_fresh_token(&self) {
        match self.google_keeper.ensure_fresh() {
            Freshness::Renewed(t) => {
                if let Err(e) = google_store::save_google_session(&self.user_data, &t, self.remember.load(Ordering::SeqCst)) {
                    eprintln!("could not save the Google sign-in: {e}");
                }
            }
            // The refresh token no longer works: sign in to Google again.
            Freshness::SignedOut => self.forget_google(),
            Freshness::Unchanged => {}
        }
        match self.keeper.ensure_fresh() {
            Freshness::Renewed(t) => {
                *self.git_token.lk() = t.token.clone();
                if let Err(e) = token_store::save_session(&self.user_data, &t, self.remember.load(Ordering::SeqCst)) {
                    eprintln!("could not save the sign-in: {e}");
                }
            }
            // The refresh token is no longer valid: sign in again.
            Freshness::SignedOut => self.forget_sign_in(),
            Freshness::Unchanged => {}
        }
    }

    fn set_tokens(&self, t: TokenSet) {
        *self.git_token.lk() = t.token.clone();
        self.keeper.set(Some(t));
    }

    fn forget_sign_in(&self) {
        token_store::delete_token(&self.user_data);
        self.keeper.set(None);
        self.git_token.lk().clear();
        *self.user.lk() = None;
    }

    fn require_token(&self) -> Res<String> {
        self.keeper.tokens().map(|t| t.token).ok_or_else(|| Error::app("err.notSignedIn"))
    }

    fn current_user(&self) -> Res<Value> {
        let configured = !self.endpoints.client_id.is_empty();
        if self.keeper.tokens().is_none() {
            match token_store::load_session(&self.user_data) {
                StoredSession::OldSignIn => return Ok(json!({ "user": null, "configured": configured, "oldSignIn": true })),
                StoredSession::None => return Ok(json!({ "user": null, "configured": configured })),
                StoredSession::Session(t) => {
                    self.set_tokens(t);
                    self.remember.store(true, Ordering::SeqCst);
                    self.ensure_fresh_token();
                    if self.keeper.tokens().is_none() {
                        return Ok(json!({ "user": null, "configured": configured }));
                    }
                }
            }
        }
        let token = self.require_token()?;
        match self.github.get_user(&token) {
            Ok(u) => {
                *self.user.lk() = Some(u.clone());
                Ok(json!({ "user": u, "configured": configured }))
            }
            Err(e) if e.code == GitHubErrorCode::Unauthorized => {
                self.forget_sign_in();
                Ok(json!({ "user": null, "configured": configured }))
            }
            Err(e) => Err(e.into()),
        }
    }

    fn start_sign_in(&self) -> Res<Value> {
        if let Some(p) = self.pending.lk().take() {
            p.cancelled.store(true, Ordering::SeqCst); // restarted
        }
        let code = self.github.request_device_code()?;
        self.host.copy_text(&code.user_code);
        let v = json!({ "userCode": code.user_code, "verificationUri": code.verification_uri, "expiresIn": code.expires_in });
        *self.pending.lk() = Some(Pending { code, cancelled: Arc::new(AtomicBool::new(false)) });
        Ok(v)
    }

    fn wait_sign_in(&self, remember: bool) -> Res<Value> {
        let (code, cancelled) = match self.pending.lk().as_ref() {
            Some(p) => (p.code.clone(), p.cancelled.clone()),
            None => return Err(Error::app("err.notSignedIn")),
        };
        let mut sleep = |d: Duration| -> Result<(), GitHubError> {
            let until = Instant::now() + d;
            while Instant::now() < until {
                if cancelled.load(Ordering::SeqCst) {
                    return Err(GitHubError::new(GitHubErrorCode::Aborted, "cancelled"));
                }
                std::thread::sleep(Duration::from_millis(100).min(until - Instant::now()));
            }
            if cancelled.load(Ordering::SeqCst) {
                return Err(GitHubError::new(GitHubErrorCode::Aborted, "cancelled"));
            }
            Ok(())
        };
        let got = self.github.poll_for_token(&code, &mut sleep)?;
        let u = self.github.get_user(&got.token)?;
        self.set_tokens(got.clone());
        *self.user.lk() = Some(u.clone());
        self.remember.store(remember, Ordering::SeqCst);
        token_store::save_session(&self.user_data, &got, remember)?;
        *self.pending.lk() = None;
        Ok(json!(u))
    }
}

impl App {
    /// The open vault's options for the signed-in user (vaultOptions() in main.ts).
    fn vault_options(&self, owner: &str, repo: &str) -> Res<VaultOptions> {
        let user = self.user.lk().clone();
        let (Some(user), Some(_)) = (user, self.keeper.tokens()) else { return Err(Error::app("err.notSignedIn")) };
        Ok(VaultOptions {
            me: user.login.clone(),
            token: self.git_token.clone(),
            auth_prefix: self.endpoints.auth_prefix.clone(),
            identity: Some(crate::git::GitIdentity {
                name: user.name.clone().filter(|n| !n.is_empty()).unwrap_or_else(|| user.login.clone()),
                email: crate::github::noreply_email(user.id, &user.login),
            }),
            global_config_path: Some(self.global_git_config()?),
            lfs_url: self.endpoints.lfs_template.as_ref().map(|t| config::fill(t, owner, repo)),
            retry_delay: Duration::from_millis(500),
        })
    }

    /// The app's own (empty) global gitconfig, so a user's ~/.gitconfig cannot interfere.
    fn global_git_config(&self) -> Res<PathBuf> {
        let p = self.user_data.join("gitconfig");
        if !p.exists() {
            std::fs::create_dir_all(&self.user_data)?;
            std::fs::write(&p, "")?;
        }
        Ok(p)
    }

    fn remember_vault(&self, r: &Value) {
        let dir = r.get("dir").and_then(Value::as_str).unwrap_or_default().to_string();
        self.update_settings(|s| {
            s.vaults.retain(|v| v.get("dir").and_then(Value::as_str) != Some(dir.as_str()));
            s.vaults.insert(0, r.clone());
            s.last_vault = Some(dir.clone());
        });
    }

    fn setup_vault(&self, owner: &str, repo: &str, parent: &str, selective: bool, view_only: bool) -> Res<Value> {
        // The Beta clones into a folder of its own, always view only, and opens only its own clones.
        let beta = crate::read_only();
        let (parent, selective, view_only) = if beta {
            (crate::paths::beta_vaults_dir().to_string_lossy().into_owned(), false, true)
        } else {
            (parent.to_string(), selective, view_only)
        };
        let dir = match self.vault_target(&parent, owner, repo) {
            crate::paths::VaultTarget::New(d) | crate::paths::VaultTarget::Reuse(d) => d,
            crate::paths::VaultTarget::InsideVault { outer, .. } => {
                return Err(Error::App { key: "err.insideOtherVault".into(), params: json!({ "dir": outer.to_string_lossy() }).as_object().cloned().unwrap_or_default() })
            }
            crate::paths::VaultTarget::OtherRepo(d) => {
                return Err(Error::App { key: "err.folderIsOtherRepo".into(), params: json!({ "dir": d.to_string_lossy() }).as_object().cloned().unwrap_or_default() })
            }
        };
        if beta && dir.exists() && !crate::paths::is_beta_clone(&dir) {
            return Err(Error::App { key: "err.betaNotOwnClone".into(), params: json!({ "dir": dir.to_string_lossy() }).as_object().cloned().unwrap_or_default() });
        }
        let opts = self.vault_options(owner, repo)?;
        let remote = config::fill(&self.endpoints.remote_template, owner, repo);
        let v = if dir.join(".git").exists() {
            // Already cloned here before: just open it again.
            self.restore_google();
            let v = Vault::open(&dir, opts)?;
            v.set_storage_for(Some(self.storage_for()));
            if let Err(e) = v.follow_storage(None) {
                eprintln!("following the vault storage failed: {e}");
            }
            v
        } else {
            self.restore_google();
            let v = Vault::clone_with_storage(&remote, &dir, opts, if selective { Some(&[]) } else { None }, view_only, Some(self.storage_for()))?;
            if beta {
                v.mark_beta_clone()?;
            }
            v
        };
        v.set_property_writer(self.property_writer());
        v.set_property_names(crate::vault::PropertyNames::from_json(&self.settings.lk().property_names));
        let r = json!({ "dir": dir.to_string_lossy(), "owner": owner, "repo": repo });
        *self.vault.lk() = Some((Arc::new(v), r.clone()));
        self.remember_vault(&r);
        self.presence.lk().due_at = crate::now_ms() + 3_000;
        self.share_summaries_soon(15_000);
        Ok(r)
    }

    /// Where connecting `owner/repo` with the chosen folder puts the vault (wish 1).
    fn vault_target(&self, chosen: &str, owner: &str, repo: &str) -> crate::paths::VaultTarget {
        let known: Vec<PathBuf> = self.settings.lk().vaults.iter().filter_map(|v| v.get("dir").and_then(Value::as_str)).map(PathBuf::from).collect();
        let remote = config::fill(&self.endpoints.remote_template, owner, repo);
        crate::paths::vault_target(&PathBuf::from(chosen), owner, repo, Some(&remote), &known)
    }

    /// The view of [`Self::vault_target`] for the vault picker: the final folder, whether an
    /// existing copy is reused, and why it is refused.
    fn vault_target_view(&self, chosen: &str, owner: &str, repo: &str) -> Value {
        use crate::paths::VaultTarget::*;
        let chosen = if crate::read_only() { crate::paths::beta_vaults_dir().to_string_lossy().into_owned() } else { chosen.to_string() };
        let t = self.vault_target(&chosen, owner, repo);
        let dir = t.dir().to_string_lossy().into_owned();
        match t {
            New(_) => json!({ "dir": dir, "reuse": false, "problem": null }),
            Reuse(_) => json!({ "dir": dir, "reuse": true, "problem": null }),
            InsideVault { outer, .. } => json!({ "dir": dir, "reuse": false, "problem": "insideVault", "outer": outer.to_string_lossy() }),
            OtherRepo(_) => json!({ "dir": dir, "reuse": false, "problem": "otherRepo" }),
        }
    }

    fn open_vault(&self, dir: &str) -> Res<Value> {
        let r = self
            .settings
            .lock()
            .unwrap()
            .vaults
            .iter()
            .find(|v| v.get("dir").and_then(Value::as_str) == Some(dir))
            .cloned()
            .ok_or_else(|| Error::App { key: "err.notAVault".into(), params: json!({ "dir": dir }).as_object().cloned().unwrap_or_default() })?;
        // Already open (e.g. the window was reloaded): keep it. Opening it again would rewrite the
        // Git settings while the earlier window's last refresh may still be running.
        let already = self.vault.lk().as_ref().map_or(false, |(v, _)| v.dir == PathBuf::from(dir));
        if crate::read_only() && !crate::paths::is_beta_clone(&PathBuf::from(dir)) {
            return Err(Error::App { key: "err.betaNotOwnClone".into(), params: json!({ "dir": dir }).as_object().cloned().unwrap_or_default() });
        }
        if !already {
            let owner = r.get("owner").and_then(Value::as_str).unwrap_or_default().to_string();
            let repo = r.get("repo").and_then(Value::as_str).unwrap_or_default().to_string();
            let v = Vault::open(&PathBuf::from(dir), self.vault_options(&owner, &repo)?)?;
            self.restore_google();
            v.set_storage_for(Some(self.storage_for()));
            v.set_property_writer(self.property_writer());
            v.set_property_names(crate::vault::PropertyNames::from_json(&self.settings.lk().property_names));
            if let Err(e) = v.follow_storage(None) {
                eprintln!("following the vault storage failed: {e}");
            }
            *self.vault.lk() = Some((Arc::new(v), r.clone()));
        } else if let Some(open) = self.vault.lk().as_mut() {
            open.1 = r.clone();
        }
        self.remember_vault(&r);
        self.presence.lk().due_at = crate::now_ms() + 3_000;
        self.share_summaries_soon(15_000);
        Ok(r)
    }

    /// A PDF of the open vault for the window's `mvfile:` protocol (PDF preview), as bytes instead
    /// of base64 text through `pdfData`. None for anything that is not a PDF inside the vault.
    pub fn pdf_bytes(&self, p: &str) -> Option<Vec<u8>> {
        if !is_vault_relative(p) {
            return None;
        }
        self.require_vault().ok()?.pdf_data(p).ok().flatten()
    }

    fn require_vault(&self) -> Res<Arc<Vault>> {
        self.vault.lk().as_ref().map(|(v, _)| v.clone()).ok_or_else(|| Error::app("err.noVaultOpen"))
    }

    fn status(&self, fetch: bool) -> Res<Value> {
        let v = self.require_vault()?;
        let s = v.status(true, fetch)?;
        let mut owners: Vec<String> = s.files.iter().filter_map(|f| f.lock.as_ref().map(|l| l.owner.clone())).collect();
        owners.sort();
        owners.dedup();
        let missing: Vec<String> = {
            let names = self.display_names.lk();
            owners.iter().filter(|o| !names.contains_key(*o)).cloned().collect()
        };
        if !missing.is_empty() {
            let token = self.require_token()?;
            for o in missing {
                let name = self.github.get_display_name(&token, &o);
                self.display_names.lk().insert(o, name);
            }
        }
        let names = self.display_names.lk();
        self.presence.lk().my_checkouts = s.files.iter().filter(|f| f.lock_state == "locked-by-me").count();
        let mut out = crate::vault::status_json(&s);
        out.insert("names".into(), Value::Object(owners.iter().map(|o| (o.clone(), json!(names.get(o).unwrap_or(o)))).collect()));
        out.insert("checkedAt".into(), json!(crate::iso_now()));
        Ok(Value::Object(out))
    }
}

impl App {
    /// Only admins may release someone else's file. GitHub refuses it for apps even then (#5);
    /// asking the owner's MiniVault to release it instead comes with the shared board (phase 3).
    fn force_unlock(&self, p: &str) -> Res<Value> {
        let v = self.require_vault()?;
        let (owner, repo) = self.vault_ref()?;
        let team = self.github.team(&self.require_token()?, &owner, &repo)?;
        if !team.is_admin {
            return Err(Error::app("err.forceAdminOnly"));
        }
        match v.force_unlock(p) {
            Ok(_) => Ok(json!({ "requested": false })),
            // GitHub only lets its own admin tools force-unlock, not apps (#5): ask the owner's
            // MiniVault to release the file instead (it does so when the file is unchanged).
            Err(Error::Git(g)) if g.stderr.to_lowercase().contains("admin access") => {
                v.request_file(p, "", true)?;
                Ok(json!({ "requested": true }))
            }
            Err(e) => Err(e),
        }
    }

    /// Only files (a dropped folder is skipped), given as full paths outside the vault.
    fn add_files(&self, paths: &Value, dest: &Value) -> Res<Value> {
        let v = self.require_vault()?;
        let files: Vec<PathBuf> = paths
            .as_array()
            .map(|a| a.iter().filter_map(Value::as_str).map(PathBuf::from).filter(|p| p.is_absolute() && p.is_file()).collect())
            .unwrap_or_default();
        if files.is_empty() {
            return Ok(json!([]));
        }
        let dest = if dest.is_null() { String::new() } else { str_arg(dest) };
        Ok(json!(v.add_files(&files, &dest)?))
    }

    /// Undoes the check-out of my files that I have not changed (nothing is lost).
    fn release_unchanged(&self) -> Res<Value> {
        let v = self.require_vault()?;
        let s = v.status(true, true)?;
        let list: Vec<String> = s.files.iter().filter(|f| f.lock_state == "locked-by-me" && f.tracked && !f.modified && !f.pending_upload).map(|f| f.path.clone()).collect();
        if !list.is_empty() {
            let r = v.undo_checkout(&list, false)?;
            // Changed in the meantime: those keep their check-out.
            if r["ok"] == json!(false) {
                let changed: Vec<String> = serde_json::from_value(r["modified"].clone()).unwrap_or_default();
                let rest: Vec<String> = list.into_iter().filter(|p| !changed.contains(p)).collect();
                if !rest.is_empty() {
                    v.undo_checkout(&rest, false)?;
                }
                return Ok(json!({ "released": rest }));
            }
        }
        Ok(json!({ "released": list }))
    }

    /// Sign-in, the repository, downloading and the lock list, each timed (for troubleshooting).
    fn test_connection(&self) -> Value {
        let mut steps = Vec::new();
        let mut step = |name: &str, run: &dyn Fn() -> Res<Value>| -> bool {
            let started = std::time::Instant::now();
            let r = run();
            let ok = r.is_ok();
            let mut s = json!({ "name": name, "ok": ok, "ms": started.elapsed().as_millis() as u64 });
            match r {
                Ok(d) if !d.is_null() => s["detail"] = d,
                Ok(_) => {}
                Err(e) => s["error"] = e.info(),
            }
            steps.push(s);
            ok
        };
        step("signIn", &|| self.github.get_user(&self.require_token()?).map(|_| Value::Null).map_err(Into::into));
        if self.vault.lk().is_some() {
            step("repo", &|| {
                let (o, r) = self.vault_ref()?;
                self.github.team(&self.require_token()?, &o, &r).map(|_| Value::Null).map_err(Into::into)
            });
            step("fetch", &|| self.require_vault()?.fetch().map(|_| Value::Null));
            step("locks", &|| self.require_vault()?.locks().map(|_| Value::Null));
            // Only where the vault keeps its files in Google Drive: signed in, the folder, and every
            // version of the history in it. Reads only; fixing is a separate click (fixDriveObjects).
            let folder = self.vault.lk().as_ref().and_then(|(v, _)| v.board().ok()).and_then(|(b, _)| {
                (b.storage["kind"] == "google-drive").then(|| b.storage["folderId"].as_str().map(str::to_string)).flatten()
            });
            if let Some(folder) = folder {
                let signed_in = step("google", &|| {
                    self.drive_client()?.me()?;
                    Ok(Value::Null)
                });
                let folder_ok = signed_in
                    && step("driveFolder", &|| {
                        self.drive_client()?.folder_ok(&folder)?;
                        Ok(Value::Null)
                    });
                if folder_ok {
                    let started = std::time::Instant::now();
                    let found = (|| -> Res<crate::vault::DriveCheck> { self.require_vault()?.check_drive(&self.drive_client()?, &folder) })();
                    let mut s = json!({ "name": "driveObjects", "ms": started.elapsed().as_millis() as u64 });
                    match found {
                        Ok(c) => {
                            s["ok"] = json!(c.missing.is_empty());
                            s["detail"] = c.to_json();
                            if !c.missing.is_empty() {
                                let params = json!({ "count": c.missing.len(), "total": c.total });
                                s["error"] = Error::App { key: "err.driveObjectsMissing".into(), params: params.as_object().cloned().unwrap_or_default() }.info();
                            }
                        }
                        Err(e) => {
                            s["ok"] = json!(false);
                            s["error"] = e.info();
                        }
                    }
                    steps.push(s);
                }
            }
        }
        json!(steps)
    }

    /// Sends the versions the Drive folder is missing, that this computer still has, to the folder.
    fn fix_drive_objects(&self) -> Res<Value> {
        let v = self.require_vault()?;
        let s = v.board()?.0.storage;
        let Some(folder) = s["folderId"].as_str().filter(|_| s["kind"] == "google-drive") else { return Err(Error::app("err.driveNotUsed")) };
        if self.drive_copy.lk().0 {
            return Err(Error::app("err.driveBusy"));
        }
        let client = self.drive_client()?;
        *self.drive_copy.lk() = (true, 0, 0);
        let _busy = DriveBusy(&self.drive_copy);
        let r = v.resend_to_drive(&client, folder, &mut |done, total| *self.drive_copy.lk() = (true, done, total));
        let (sent, still_missing) = r?;
        Ok(json!({ "sent": sent, "stillMissing": still_missing }))
    }

    /// Carries out an admin's release request for one of my check-outs.
    fn honor_release(&self, id: &Value) -> Res<Value> {
        let v = self.require_vault()?;
        let (owner, repo) = self.vault_ref()?;
        let (board, _) = v.board()?;
        let Some(req) = board.requests.iter().find(|r| r["id"] == to_str(id).as_str() && r["release"] == json!(true)).cloned() else {
            return Ok(json!({ "result": "gone" }));
        };
        // Only an admin may ask for this; anyone else's request is left as an ordinary one.
        let team = self.github.team(&self.require_token()?, &owner, &repo)?;
        let from = req["from"].as_str().unwrap_or("");
        if from != owner && !team.members.iter().any(|m| m.login == from && m.role == crate::github::TeamRole::Admin) {
            return Ok(json!({ "result": "notAdmin" }));
        }
        Ok(json!({ "result": v.honor_release(&req)?, "path": req["path"], "from": req["from"] }))
    }

    /// Display names of GitHub logins (at most 100), remembered while the app runs.
    fn names(&self, logins: &Value) -> Value {
        static LOGIN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        let re = LOGIN.get_or_init(|| regex::Regex::new(r"^[A-Za-z0-9-]{1,39}$").unwrap());
        let list: Vec<String> = logins.as_array().map(|a| a.iter().map(to_str).filter(|l| re.is_match(l)).take(100).collect()).unwrap_or_default();
        let token = self.require_token().ok();
        for l in &list {
            if self.display_names.lk().contains_key(l) {
                continue;
            }
            let name = token.as_deref().map(|t| self.github.get_display_name(t, l)).unwrap_or_else(|| l.clone());
            self.display_names.lk().insert(l.clone(), name);
        }
        let names = self.display_names.lk();
        Value::Object(list.iter().map(|l| (l.clone(), json!(names.get(l).unwrap_or(l)))).collect())
    }

    fn invite(&self, login: &str, write: bool) -> Res<Value> {
        let (owner, repo) = self.vault_ref()?;
        let name = login.trim().trim_start_matches('@').to_string();
        static LOGIN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        if !LOGIN.get_or_init(|| regex::Regex::new(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$").unwrap()).is_match(&name) {
            return Err(Error::app("err.invalidLogin"));
        }
        match self.github.invite(&self.require_token()?, &owner, &repo, &name, write) {
            Ok(r) => Ok(json!(r)),
            Err(e) if e.code == crate::github::GitHubErrorCode::NotFound => Err(Error::App { key: "err.userNotFound".into(), params: json!({ "login": name }).as_object().cloned().unwrap_or_default() }),
            Err(e) => Err(e.into()),
        }
    }

    // ----- Exports -----

    fn documents(&self) -> PathBuf {
        dirs::document_dir().or_else(dirs::home_dir).unwrap_or_default()
    }

    fn csv_sep(&self) -> char {
        crate::export::csv_separator(&self.host.system_locale())
    }

    fn save_version(&self, p: &str, commit: &str, label: &str) -> Res<Value> {
        let v = self.require_vault()?;
        let name = Path::new(p).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let (base, ext) = match name.rfind('.').filter(|&i| i > 0) {
            Some(i) => (&name[..i], &name[i..]),
            None => (name.as_str(), ""),
        };
        let Some(target) = self.host.save_file(&self.documents().join(format!("{base}_{label}{ext}")), false) else { return Ok(Value::Null) };
        // Never save the copy inside the vault folder: it would show up as a new file.
        if inside(&target, &v.dir, false) {
            return Err(Error::app("err.copyInsideVault"));
        }
        v.save_version(p, commit, &target)?;
        self.host.show_in_folder(&target);
        Ok(json!(target.to_string_lossy()))
    }

    fn export_revisions(&self, paths: &[String], convert: bool) -> Res<Value> {
        let v = self.require_vault()?;
        let Some(parent) = self.host.choose_folder(Some(&self.documents())) else { return Ok(Value::Null) };
        let vault_name = v.dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let stem = parent.join(format!("{vault_name} export {}", &crate::iso_now()[..10]));
        let mut dir = stem.clone();
        let mut n = 2;
        while dir.exists() {
            dir = PathBuf::from(format!("{} ({n})", stem.to_string_lossy()));
            n += 1;
        }
        // Never inside the vault folder: the copies would show up as new files.
        if inside(&dir, &v.dir, false) {
            return Err(Error::app("err.copyInsideVault"));
        }
        let rows = v.export_revisions(paths, &dir)?;
        let csv = crate::export::to_csv(
            &["File", "Revision", "Released", "Released by", "Comment", "Commit"],
            &rows.iter().map(|r| vec![r.path.clone(), r.revision.clone(), r.released_at.clone(), r.released_by.clone(), r.comment.clone(), r.commit.clone()]).collect::<Vec<_>>(),
            self.csv_sep(),
        );
        std::fs::write(dir.join("manifest.csv"), csv)?;
        let mut converted = 0;
        let mut failed: Vec<Value> = vec![];
        if convert && cfg!(windows) {
            let jobs: Vec<(String, PathBuf, PathBuf)> = rows
                .iter()
                .filter_map(|r| {
                    let file = r.path.split('/').fold(dir.clone(), |d, part| d.join(part));
                    crate::sw_bridge::export_target(&file).map(|t| (r.path.clone(), file, t))
                })
                .collect();
            let res = remember_solidworks("export", crate::sw_bridge::export_files(&jobs.iter().map(|(_, f, t)| (f.clone(), t.clone())).collect::<Vec<_>>()));
            for (r, (p, _, _)) in res.iter().zip(&jobs) {
                match &r.error {
                    Some(e) => failed.push(json!({ "path": p, "error": e })),
                    None => converted += 1,
                }
            }
        }
        let _ = self.host.open_path(&dir);
        Ok(json!({ "dir": dir.to_string_lossy(), "count": rows.len(), "converted": converted, "failed": failed }))
    }

    fn export_list(&self) -> Res<Value> {
        let v = self.require_vault()?;
        let vault_name = v.dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let Some(target) = self.host.save_file(&self.documents().join(format!("{vault_name} files {}.csv", &crate::iso_now()[..10])), true) else { return Ok(Value::Null) };
        // status({ fetch: false }) in 1.x: locks from the server, no download.
        let s = v.status(true, false)?;
        let names = self.display_names.lk().clone();
        let rows: Vec<Vec<String>> = s
            .files
            .iter()
            .filter(|f| f.path.rsplit('/').next() != Some(".keep"))
            .map(|f| {
                let rev = f.revision.clone().unwrap_or_default();
                vec![
                    f.path.clone(),
                    rev.clone(),
                    if f.tracked { crate::vault::version_label(f.revision.as_deref(), f.version) } else { String::new() },
                    if rev.is_empty() { "In work".into() } else if f.changed_since_revision == Some(true) { format!("Changed since {rev}") } else { "Released".into() },
                    f.lock.as_ref().map_or(String::new(), |l| names.get(&l.owner).cloned().unwrap_or(l.owner.clone())),
                    f.lock.as_ref().map_or(String::new(), |l| l.locked_at.clone()),
                ]
            })
            .collect();
        std::fs::write(&target, crate::export::to_csv(&["File", "Revision", "Version", "Status", "Checked out by", "Checked out at"], &rows, self.csv_sep()))?;
        Ok(json!(target.to_string_lossy()))
    }

    fn export_bom(&self, root: &str, summed: bool) -> Res<Value> {
        let v = self.require_vault()?;
        let file = root.rsplit('/').next().unwrap_or(root);
        let name = match file.rfind('.') {
            Some(i) => &file[..i],
            None => file,
        };
        let Some(target) = self.host.save_file(&self.documents().join(format!("{name} BOM {}.csv", &crate::iso_now()[..10])), true) else { return Ok(Value::Null) };
        let index = v.structure()?;
        let s = v.status(false, false)?;
        let revs: HashMap<String, String> = s.files.iter().filter_map(|f| f.revision.clone().map(|r| (f.path.clone(), r))).collect();
        let csv = crate::export::bom_csv(&index, root, summed, &|p| revs.get(p).cloned().unwrap_or_default(), self.csv_sep());
        std::fs::write(&target, csv)?;
        Ok(json!(target.to_string_lossy()))
    }

    /// Builds the menu again when the language or the state changed.
    pub fn refresh_menu(&self) {
        let lang = self.settings.lk().language.clone();
        let (vault, enabled) = self.menu_state.lk().clone();
        let key = json!([lang, vault, enabled]).to_string();
        {
            let mut last = self.last_menu.lk();
            if *last == key {
                return;
            }
            *last = key;
        }
        self.host.set_menu(&lang, vault, &enabled);
    }

    /// A minivault:// link MiniVault was started with or that was clicked while it runs.
    /// Answers whether it was a link to a file.
    pub fn handle_link(&self, url: &str) -> bool {
        match crate::report::parse_link(url) {
            Some(l) => {
                *self.pending_link.lk() = Some(l);
                true
            }
            None => false,
        }
    }

    /// "Copy diagnostics": what helps finding a problem, without secrets.
    pub fn diagnostics_text(&self) -> String {
        let yes = |b: bool| if b { "yes" } else { "no" };
        let s = self.settings.lk().clone();
        let (platform, arch) = crate::update::this_system();
        let mut lines = vec![
            format!("MiniVault {}", self.version),
            format!("System: {platform} {arch}, {} (Tauri {})", os_release(), "2"),
            format!("Language: {}, theme: {}", s.language, s.theme),
            format!("Signed in to GitHub: {}", yes(self.keeper.tokens().is_some())),
        ];
        let open = self.vault.lk().clone();
        match open {
            Some((v, r)) => {
                let storage = if v.storage_kind() == "google-drive" { "Google Drive (beta)" } else { "GitHub LFS" };
                lines.push(format!("Vault: {}/{}, storage: {storage}, view only: {}", r["owner"].as_str().unwrap_or(""), r["repo"].as_str().unwrap_or(""), yes(v.is_view_only())));
                lines.push(format!("Files checked out by me: {}", self.presence.lk().my_checkouts));
            }
            None => lines.push("Vault: none open".into()),
        }
        lines.push(format!("Signed in to Google: {}", yes(self.google_keeper.tokens().is_some())));
        lines.push(format!("Notifications: {}", match s.notifications {
            None => "not chosen",
            Some(true) => "on",
            Some(false) => "off",
        }));
        let p = self.presence.lk();
        let away = if s.away { ", away (by choice)" } else if p.auto_away { ", away (idle)" } else { "" };
        lines.push(format!("Presence: {}{away}, last shared: {}", s.presence.clone().unwrap_or("not chosen".into()), p.shared_at.clone().unwrap_or("never".into())));
        drop(p);
        let errors = RECENT_ERRORS.lk().clone();
        lines.push(String::new());
        lines.push(if errors.is_empty() { "No errors since MiniVault started." } else { "Recent errors (newest first):" }.into());
        for (at, text) in errors {
            lines.push(format!("  {at}  {text}"));
        }
        crate::report::redact(&lines.join("\n"))
    }

    /// Removes installers and logs left by an earlier update (a minute after starting).
    pub fn clean_updates(&self) {
        self.updater.clean();
    }

    // ----- SolidWorks -----

    /// The property writer for vaults, when the user turned it on and SolidWorks can be used.
    fn property_writer(&self) -> Option<crate::vault::PropertyWriter> {
        if !cfg!(windows) || !self.settings.lk().write_properties {
            return None;
        }
        Some(Arc::new(|files| remember_solidworks("write properties", crate::sw_bridge::write_properties(files))))
    }

    // ----- Google Drive storage -----

    /// Talks to Drive with the signed-in Google account (the same token file the agent reads).
    fn drive_client(&self) -> Res<DriveClient> {
        if self.google_keeper.tokens().is_none() {
            return Err(Error::app("err.driveNotSignedIn"));
        }
        Ok(DriveClient::new(Some(&self.endpoints.google_api_url), &google_store::access_token_file(&self.user_data), None))
    }

    /// How this computer reaches a vault's Drive folder (storageFor in main.ts).
    fn storage_for(&self) -> StorageFor {
        let api = self.endpoints.google_api_url.trim_end_matches('/').to_string();
        let token_file = google_store::access_token_file(&self.user_data).to_string_lossy().into_owned();
        Box::new(move |s: &Value| {
            let folder = s["folderId"].as_str().filter(|f| !f.is_empty() && s["kind"] == "google-drive")?;
            let mut cfg = json!({ "folderId": folder, "tokenFile": token_file });
            if api != "https://www.googleapis.com" {
                cfg["apiBase"] = json!(api);
            }
            Some(cfg)
        })
    }

    fn forget_google(&self) {
        google_store::delete_google_session(&self.user_data, false);
        self.google_keeper.set(None);
        *self.google_account.lk() = None;
    }

    /// Picks up a remembered Google sign-in (renewed at once: the stored access token may be old).
    fn restore_google(&self) {
        if self.google_keeper.tokens().is_some() || !self.google_keeper.client().configured() {
            return;
        }
        let Some(mut stored) = google_store::load_google_session(&self.user_data) else { return };
        stored.expires_at = Some(0);
        self.google_keeper.set(Some(stored));
        self.ensure_fresh_token();
    }

    fn google_status(&self) -> Res<Value> {
        self.restore_google();
        let mut quota = None;
        let signed_in = self.google_keeper.tokens().is_some();
        if signed_in {
            let c = self.drive_client()?;
            if self.google_account.lk().is_none() {
                *self.google_account.lk() = c.me().ok();
            }
            // The quota matters only where uploads go to Drive.
            let on_drive = self.vault.lk().as_ref().is_some_and(|(v, _)| v.storage_kind() == "google-drive");
            if on_drive {
                quota = c.quota().ok();
            }
        }
        let account = self.google_account.lk().clone().unwrap_or_default();
        let mut v = json!({
            "configured": self.google_keeper.client().configured(),
            "clientFolder": crate::google::client_file_hint(),
            "account": if signed_in { json!({ "email": account.0, "name": account.1 }) } else { Value::Null },
        });
        if let Some(q) = quota {
            v["quota"] = q;
        }
        v["storage"] = self.vault.lk().as_ref().map_or(Value::Null, |(v, _)| json!(v.storage_kind()));
        Ok(v)
    }

    fn wait_google_sign_in(&self) -> Res<Value> {
        let (code, cancelled) = match self.pending_google.lk().as_ref() {
            Some(p) => (p.code.clone(), p.cancelled.clone()),
            None => return Err(Error::app("err.driveNotSignedIn")),
        };
        let mut sleep = |d: Duration| -> bool {
            let until = Instant::now() + d;
            while Instant::now() < until {
                if cancelled.load(Ordering::SeqCst) {
                    return false;
                }
                std::thread::sleep(Duration::from_millis(100).min(until - Instant::now()));
            }
            !cancelled.load(Ordering::SeqCst)
        };
        let got = self.google_keeper.client().poll_for_token(&code, &mut sleep)?;
        *self.pending_google.lk() = None;
        self.google_keeper.set(Some(got.clone()));
        google_store::save_google_session(&self.user_data, &got, self.remember.load(Ordering::SeqCst))?;
        let me = self.drive_client()?.me().unwrap_or_default();
        *self.google_account.lk() = Some(me.clone());
        Ok(json!({ "email": me.0, "name": me.1 }))
    }

    fn require_admin(&self) -> Res<()> {
        let (o, r) = self.vault_ref()?;
        if !self.github.team(&self.require_token()?, &o, &r)?.is_admin {
            return Err(Error::app("err.driveAdminOnly"));
        }
        Ok(())
    }

    fn switch_to_drive(&self) -> Res<Value> {
        let v = self.require_vault()?;
        let (owner, repo) = self.vault_ref()?;
        self.require_admin()?;
        let (board, offline) = v.board()?;
        if offline {
            return Err(Error::app("err.driveOffline"));
        }
        if board.storage["kind"] == "google-drive" {
            return Err(Error::app("err.driveAlready"));
        }
        if self.drive_copy.lk().0 {
            return Err(Error::app("err.driveBusy"));
        }
        let client = self.drive_client()?;
        *self.drive_copy.lk() = (true, 0, 0);
        let _busy = DriveBusy(&self.drive_copy);
        let r = (|| {
            let folder = client.create_folder(&format!("MiniVault – {owner}/{repo}"), None)?;
            let (uploaded, skipped) = v.copy_to_drive(&client, &folder.id, &mut |done, total| *self.drive_copy.lk() = (true, done, total))?;
            v.set_storage(&json!({ "kind": "google-drive", "folderId": folder.id }))?;
            v.follow_storage(None)?;
            Ok(json!({ "folderId": folder.id, "uploaded": uploaded, "skipped": skipped }))
        })();
        r
    }

    fn switch_to_github(&self) -> Res<Value> {
        let v = self.require_vault()?;
        self.require_admin()?;
        let (board, offline) = v.board()?;
        if offline {
            return Err(Error::app("err.driveOffline"));
        }
        if board.storage["kind"] != "google-drive" {
            return Err(Error::app("err.driveNotUsed"));
        }
        if self.drive_copy.lk().0 {
            return Err(Error::app("err.driveBusy"));
        }
        v.follow_storage(Some(&board.storage))?; // make sure this computer reads from Drive
        *self.drive_copy.lk() = (true, 0, 0);
        let _busy = DriveBusy(&self.drive_copy);
        let r = (|| {
            let objects = v.copy_to_github()?;
            let gh = json!({ "kind": "github-lfs" });
            v.set_storage(&gh)?;
            v.follow_storage(Some(&gh))?;
            Ok(json!({ "objects": objects }))
        })();
        r
    }

    // ----- Presence: who in the team is online -----

    fn my_status(&self) -> Value {
        let s = self.settings.lk();
        let p = self.presence.lk();
        let mut v = json!({});
        if let Some(m) = &s.presence {
            v["mode"] = json!(m);
        }
        v["manualAway"] = json!(s.away);
        v["autoAway"] = json!(p.auto_away);
        if let Some(a) = &p.shared_at {
            v["sharedAt"] = json!(a);
        }
        if let Some(e) = &p.error {
            v["error"] = e.clone();
        }
        v
    }

    /// Tells the team this person is online (and maybe what they work on), as they chose.
    /// The push runs without holding the presence lock, so a slow network never holds up the
    /// status or own-status calls.
    pub fn share_presence(&self) {
        if crate::read_only() {
            return;
        }
        let Some((v, _)) = self.vault.lk().clone() else { return };
        let (mode, away) = {
            let s = self.settings.lk();
            (s.presence.clone(), s.away)
        };
        let Some(mode) = mode else { return };
        let name = self.user.lk().as_ref().and_then(|u| u.name.clone()).filter(|n| !n.is_empty());
        let data = {
            let mut p = self.presence.lk();
            p.due_at = crate::now_ms() + PRESENCE_EVERY_MS;
            if mode == "off" {
                // Turned off: say once that they are gone, then nothing more.
                let was = std::mem::replace(&mut p.shared, false);
                p.error = None;
                drop(p);
                if was {
                    let _ = v.set_presence(json!({ "online": false }).as_object().unwrap());
                }
                return;
            }
            let mut data = json!({ "online": true });
            if let Some(n) = name {
                data["name"] = json!(n);
            }
            if mode == "activity" {
                if let Some(f) = &p.last_opened {
                    data["file"] = json!(f);
                }
                data["checkedOut"] = json!(p.my_checkouts);
            }
            if away || p.auto_away {
                data["away"] = json!(true);
            }
            data
        };
        let r = v.set_presence(data.as_object().unwrap());
        let mut p = self.presence.lk();
        match r {
            Ok(()) => {
                p.shared = true;
                p.shared_at = Some(crate::iso_now());
                p.error = None;
            }
            Err(e) => {
                remember_error(&e.info());
                p.error = Some(e.info());
            }
        }
    }

    /// Called by the shell every few seconds: shares presence and file summaries when due.
    pub fn tick(&self) {
        let due = self.presence.lk().due_at;
        if due != 0 && crate::now_ms() >= due {
            self.share_presence();
        }
        let due = *self.summaries_due.lk();
        if due != 0 && crate::now_ms() >= due {
            *self.summaries_due.lk() = 0;
            self.share_summaries();
        }
    }

    /// Shares summaries of the files on this computer a little later, so that computers that
    /// only view the vault can show the structure (shareSummariesSoon in main.ts).
    fn share_summaries_soon(&self, delay_ms: i64) {
        *self.summaries_due.lk() = crate::now_ms() + delay_ms;
    }

    /// Up to 200 per round; keeps going while there are more. Errors are only logged: it is
    /// tried again after the next check-in or the next time the vault is opened.
    pub fn share_summaries(&self) {
        if crate::read_only() {
            return;
        }
        let Some((v, _)) = self.vault.lk().clone() else { return };
        if self.summaries_running.swap(true, Ordering::SeqCst) {
            return;
        }
        loop {
            let still_open = self.vault.lk().as_ref().is_some_and(|(o, _)| Arc::ptr_eq(o, &v));
            if !still_open {
                break;
            }
            match v.publish_summaries() {
                Ok(n) if n >= 200 => continue,
                Ok(_) => break,
                Err(e) => {
                    eprintln!("sharing file summaries failed: {e}");
                    break;
                }
            }
        }
        self.summaries_running.store(false, Ordering::SeqCst);
    }

    /// Checks whether the computer is idle (10 minutes) or locked; the shell calls this every
    /// 30 seconds (checkAway in main.ts).
    pub fn check_away(&self) {
        const IDLE_AWAY_SECONDS: f64 = 600.0;
        let idle = crate::idle::idle_seconds().is_some_and(|s| s >= IDLE_AWAY_SECONDS);
        self.set_auto_away(idle || crate::idle::screen_locked());
    }

    /// Away because the computer is locked, asleep or idle (the shell knows); tells the team on a change.
    pub fn set_auto_away(&self, on: bool) {
        let changed = {
            let mut p = self.presence.lk();
            std::mem::replace(&mut p.auto_away, on) != on
        };
        if changed {
            self.share_presence();
        }
    }

    /// When MiniVault closes or the vault is left: say so (one quick try).
    pub fn leave_presence(&self) {
        if crate::read_only() {
            return;
        }
        let Some((v, _)) = self.vault.lk().clone() else { return };
        let was = {
            let mut p = self.presence.lk();
            p.due_at = 0;
            std::mem::replace(&mut p.shared, false)
        };
        if was {
            let _ = v.set_presence(json!({ "online": false }).as_object().unwrap());
        }
    }

    /// The open vault's owner and repository.
    fn vault_ref(&self) -> Res<(String, String)> {
        let g = self.vault.lk();
        let r = g.as_ref().map(|(_, r)| r.clone()).ok_or_else(|| Error::app("err.noVaultOpen"))?;
        Ok((r["owner"].as_str().unwrap_or("").to_string(), r["repo"].as_str().unwrap_or("").to_string()))
    }
}

/// String(v) for a value from the UI, as 1.x's handlers do.
fn to_str(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        other => other.to_string(),
    }
}

/// Number(v) for a value from the UI.
fn js_number(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) if s.trim().is_empty() => 0.0,
        Value::String(s) => s.trim().parse().unwrap_or(f64::NAN),
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Null => 0.0,
        _ => f64::NAN,
    }
}

/// A list of strings from the UI (`paths.map(String)` in 1.x); anything else is an empty list.
fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|a| a.iter().map(|x| x.as_str().map(str::to_string).unwrap_or_else(|| x.to_string())).collect())
        .unwrap_or_default()
}

/// One login or a list of them (null: nobody).
fn logins(v: &Value) -> Vec<String> {
    match v {
        Value::String(s) => vec![s.clone()],
        Value::Array(a) => a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect(),
        _ => vec![],
    }
}

fn str_arg(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

/// Folders synced by a cloud service, where Git and Git LFS go wrong.
fn folder_warning(dir: &str) -> Value {
    static CLOUD: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let cloud = CLOUD.get_or_init(|| regex::Regex::new(r"(?i)onedrive|dropbox|google ?drive|icloud|mobile documents|box sync|/box/").unwrap());
    if cloud.is_match(dir) {
        return json!("cloud");
    }
    let p = PathBuf::from(dir);
    // An earlier clone of the same vault may be reopened.
    if p.join(".git").exists() {
        return Value::Null;
    }
    // A folder that does not exist yet is fine.
    if std::fs::read_dir(&p).map_or(false, |mut d| d.next().is_some()) {
        json!("notEmpty")
    } else {
        Value::Null
    }
}

/// The endpoints and userData folder the app uses, from the environment.
pub fn endpoints_from_env() -> Endpoints {
    config::from_process_env()
}
