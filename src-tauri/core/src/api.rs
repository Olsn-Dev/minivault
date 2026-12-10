//! The API methods of src/shared/api.ts that are ported so far, with the state behind them.
//! Ported from the matching parts of src/main/main.ts. No window code here: the Tauri shell
//! (src-tauri/src/main.rs) passes calls in and gives the few things that need the operating
//! system (opening a URL, the clipboard, the window theme) as `Host`.

use crate::config::{self, Endpoints};
use crate::error::Error;
use crate::github::{is_valid_repo_name, DeviceCode, GitHubClient, GitHubError, GitHubErrorCode, GitHubUser, TokenSet};
use crate::settings::{self, Settings};
use crate::token_keeper::{Freshness, TokenKeeper};
use crate::token_store::{self, StoredSession};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The methods answered here; the bridge sends only these to Rust.
pub const PORTED: &[&str] = &[
    "appInfo",
    "setLanguage",
    "setTheme",
    "setTutorialSeen",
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
];

/// What the core asks of the window side.
pub trait Host: Send + Sync {
    fn open_url(&self, url: &str);
    fn copy_text(&self, text: &str);
    /// "system", "light" or "dark" (nativeTheme.themeSource in 1.x).
    fn set_theme(&self, theme: &str);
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
    git_token: Mutex<String>,
    user: Mutex<Option<GitHubUser>>,
    pending: Mutex<Option<Pending>>,
    host: Box<dyn Host>,
}

type Res<T> = Result<T, Error>;

impl App {
    pub fn new(endpoints: Endpoints, user_data: PathBuf, version: &str, host: Box<dyn Host>) -> Self {
        let github = GitHubClient::new(crate::github::GitHubEndpoints {
            web_url: endpoints.web_url.clone(),
            api_url: endpoints.api_url.clone(),
            client_id: endpoints.client_id.clone(),
        });
        let settings = settings::load(&user_data, crate::i18n::system_locale);
        host.set_theme(&settings.theme);
        Self {
            keeper: TokenKeeper::new(github.clone()),
            github,
            settings: Mutex::new(settings),
            remember: AtomicBool::new(true),
            git_token: Mutex::new(String::new()),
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
        match method {
            "appInfo" => self.app_info(),
            "setLanguage" => {
                if let Some(l) = arg(0).as_str().filter(|l| crate::i18n::is_lang(l)) {
                    self.update_settings(|s| s.language = l.to_string());
                }
                unit
            }
            "setTheme" => {
                if let Some(t) = arg(0).as_str().filter(|t| ["system", "light", "dark"].contains(t)) {
                    self.host.set_theme(t);
                    self.update_settings(|s| s.theme = t.to_string());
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
                // Sharing presence with the team comes with the board (Fas 3).
                unit
            }
            "currentUser" => self.wrap(|| self.current_user()),
            "startSignIn" => self.wrap(|| self.start_sign_in()),
            "waitSignIn" => self.wrap(|| self.wait_sign_in(arg(0) != Value::Bool(false))),
            "cancelSignIn" => {
                if let Some(p) = self.pending.lock().unwrap().take() {
                    p.cancelled.store(true, Ordering::SeqCst);
                }
                unit
            }
            "openSignInPage" => {
                if let Some(p) = self.pending.lock().unwrap().as_ref() {
                    self.host.open_url(&p.code.verification_uri);
                }
                unit
            }
            "openInstallPage" => {
                self.host.open_url(&self.github.install_url(&self.endpoints.app_slug));
                unit
            }
            "signOut" => {
                self.forget_sign_in();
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
                let s = self.settings.lock().unwrap();
                Value::Array(
                    s.vaults
                        .iter()
                        .filter(|v| v.get("dir").and_then(Value::as_str).map_or(false, |d| PathBuf::from(d).join(".git").exists()))
                        .cloned()
                        .collect(),
                )
            }
            _ => json!({ "ok": false, "error": { "key": "err.unexpected", "params": { "details": format!("{method} is not in v2 yet") } } }),
        }
    }

    pub fn settings(&self) -> Settings {
        self.settings.lock().unwrap().clone()
    }

    /// The token Git and Git LFS send (empty when signed out).
    pub fn git_token(&self) -> String {
        self.git_token.lock().unwrap().clone()
    }

    fn update_settings(&self, change: impl FnOnce(&mut Settings)) {
        let mut s = self.settings.lock().unwrap();
        change(&mut s);
        if let Err(e) = settings::save(&self.user_data, &s) {
            eprintln!("could not save settings: {e}");
        }
    }

    fn app_info(&self) -> Value {
        let s = self.settings.lock().unwrap();
        let mut v = json!({
            "platform": self.platform,
            "version": self.version,
            "language": s.language,
            "theme": s.theme,
            "tutorialSeen": s.tutorial_seen,
            // SolidWorks comes with Fas 4.
            "solidWorks": false,
            "writeProperties": s.write_properties,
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
                json!({ "ok": false, "error": e.info() })
            }
        }
    }

    /// Renews the token shortly before it expires; called before every request and every
    /// 5 minutes by the shell.
    pub fn ensure_fresh_token(&self) {
        match self.keeper.ensure_fresh() {
            Freshness::Renewed(t) => {
                *self.git_token.lock().unwrap() = t.token.clone();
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
        *self.git_token.lock().unwrap() = t.token.clone();
        self.keeper.set(Some(t));
    }

    fn forget_sign_in(&self) {
        token_store::delete_token(&self.user_data);
        self.keeper.set(None);
        self.git_token.lock().unwrap().clear();
        *self.user.lock().unwrap() = None;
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
                *self.user.lock().unwrap() = Some(u.clone());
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
        if let Some(p) = self.pending.lock().unwrap().take() {
            p.cancelled.store(true, Ordering::SeqCst); // restarted
        }
        let code = self.github.request_device_code()?;
        self.host.copy_text(&code.user_code);
        let v = json!({ "userCode": code.user_code, "verificationUri": code.verification_uri, "expiresIn": code.expires_in });
        *self.pending.lock().unwrap() = Some(Pending { code, cancelled: Arc::new(AtomicBool::new(false)) });
        Ok(v)
    }

    fn wait_sign_in(&self, remember: bool) -> Res<Value> {
        let (code, cancelled) = match self.pending.lock().unwrap().as_ref() {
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
        *self.user.lock().unwrap() = Some(u.clone());
        self.remember.store(remember, Ordering::SeqCst);
        token_store::save_session(&self.user_data, &got, remember)?;
        *self.pending.lock().unwrap() = None;
        Ok(json!(u))
    }
}

/// The endpoints and userData folder the app uses, from the environment.
pub fn endpoints_from_env() -> Endpoints {
    config::from_process_env()
}
