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
use crate::vault::{Vault, VaultOptions};
use std::collections::HashMap;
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
    "folderWarning",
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
    "createFolder",
    "moveFiles",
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
    git_token: Arc<Mutex<String>>,
    user: Mutex<Option<GitHubUser>>,
    pending: Mutex<Option<Pending>>,
    host: Box<dyn Host>,
    /// The open vault and where it is ({ dir, owner, repo }).
    vault: Mutex<Option<(Arc<Vault>, Value)>>,
    /// GitHub login -> display name, for lock owners.
    display_names: Mutex<HashMap<String, String>>,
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
            git_token: Arc::new(Mutex::new(String::new())),
            vault: Mutex::new(None),
            display_names: Mutex::new(HashMap::new()),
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
                *self.vault.lock().unwrap() = None;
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
            "folderWarning" => folder_warning(arg(0).as_str().unwrap_or_default()),
            "setupVault" => self.wrap(|| {
                let (owner, repo, parent) = (str_arg(&arg(0)), str_arg(&arg(1)), str_arg(&arg(2)));
                self.setup_vault(&owner, &repo, &parent, arg(3) == Value::Bool(true), arg(4) == Value::Bool(true))
            }),
            "openVault" => self.wrap(|| self.open_vault(&str_arg(&arg(0)))),
            "closeVault" => {
                // Leaving presence comes with phase 3.
                *self.vault.lock().unwrap() = None;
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
            "checkout" => self.wrap(|| Ok(self.require_vault()?.checkout(&strings(&arg(0)), &strings(&arg(1)))?.to_json())),
            "checkin" => self.wrap(|| Ok(self.require_vault()?.checkin(&strings(&arg(0)), &str_arg(&arg(1)))?.to_json())),
            "resumeUpload" => self.wrap(|| Ok(self.require_vault()?.resume_pending()?.to_json())),
            "undoCheckout" => self.wrap(|| self.require_vault()?.undo_checkout(&strings(&arg(0)), arg(1) == Value::Bool(true))),
            "forceUnlock" => self.wrap(|| self.force_unlock(&str_arg(&arg(0)))),
            "addFiles" => self.wrap(|| self.add_files(&arg(0), &arg(1))),
            "createFolder" => self.wrap(|| Ok(self.require_vault()?.create_folder(&str_arg(&arg(0)))?.to_json())),
            "moveFiles" => self.wrap(|| Ok(self.require_vault()?.move_files(&strings(&arg(0)), &str_arg(&arg(1)))?.to_json())),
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
                Ok(json!({ "all": v.all_folders()?, "selected": v.sparse_folders()? }))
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
            // Sharing file summaries before the files go comes with phase 3.
            "setViewOnly" => self.wrap(|| {
                self.require_vault()?.set_view_only(arg(0) == Value::Bool(true))?;
                Ok(Value::Null)
            }),
            "releaseUnchanged" => self.wrap(|| self.release_unchanged()),
            "testConnection" => self.wrap(|| Ok(self.test_connection())),
            "history" => self.wrap(|| Ok(json!(self.require_vault()?.history(&str_arg(&arg(0)))?))),
            // Releasing does not yet share file summaries (phase 3) or write SolidWorks properties.
            "release" => self.wrap(|| {
                let r = self.require_vault()?.release(&strings(&arg(0)), &str_arg(&arg(1)))?;
                Ok(json!({ "released": r.iter().map(|(p, l)| json!({ "path": p, "revision": l })).collect::<Vec<_>>() }))
            }),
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

impl App {
    /// The open vault's options for the signed-in user (vaultOptions() in main.ts).
    fn vault_options(&self, owner: &str, repo: &str) -> Res<VaultOptions> {
        let user = self.user.lock().unwrap().clone();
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
        let dir = PathBuf::from(parent).join(repo);
        let opts = self.vault_options(owner, repo)?;
        let remote = config::fill(&self.endpoints.remote_template, owner, repo);
        let v = if dir.join(".git").exists() {
            // Already cloned here before: just open it again.
            Vault::open(&dir, opts)?
        } else {
            Vault::clone_vault(&remote, &dir, opts, if selective { Some(&[]) } else { None }, view_only)?
        };
        let r = json!({ "dir": dir.to_string_lossy(), "owner": owner, "repo": repo });
        *self.vault.lock().unwrap() = Some((Arc::new(v), r.clone()));
        self.remember_vault(&r);
        // Sharing file summaries and presence come with phase 3.
        Ok(r)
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
        let already = self.vault.lock().unwrap().as_ref().map_or(false, |(v, _)| v.dir == PathBuf::from(dir));
        if !already {
            let owner = r.get("owner").and_then(Value::as_str).unwrap_or_default().to_string();
            let repo = r.get("repo").and_then(Value::as_str).unwrap_or_default().to_string();
            let v = Vault::open(&PathBuf::from(dir), self.vault_options(&owner, &repo)?)?;
            // Restoring Google and following the vault's storage come with phase 4.
            *self.vault.lock().unwrap() = Some((Arc::new(v), r.clone()));
        } else if let Some(open) = self.vault.lock().unwrap().as_mut() {
            open.1 = r.clone();
        }
        self.remember_vault(&r);
        Ok(r)
    }

    fn require_vault(&self) -> Res<Arc<Vault>> {
        self.vault.lock().unwrap().as_ref().map(|(v, _)| v.clone()).ok_or_else(|| Error::app("err.noVaultOpen"))
    }

    fn status(&self, fetch: bool) -> Res<Value> {
        let v = self.require_vault()?;
        let s = v.status(true, fetch)?;
        let mut owners: Vec<String> = s.files.iter().filter_map(|f| f.lock.as_ref().map(|l| l.owner.clone())).collect();
        owners.sort();
        owners.dedup();
        let missing: Vec<String> = {
            let names = self.display_names.lock().unwrap();
            owners.iter().filter(|o| !names.contains_key(*o)).cloned().collect()
        };
        if !missing.is_empty() {
            let token = self.require_token()?;
            for o in missing {
                let name = self.github.get_display_name(&token, &o);
                self.display_names.lock().unwrap().insert(o, name);
            }
        }
        let names = self.display_names.lock().unwrap();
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
        v.force_unlock(p)?;
        Ok(json!({ "requested": false }))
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
        let mut step = |name: &str, run: &dyn Fn() -> Res<()>| {
            let started = std::time::Instant::now();
            let r = run();
            let mut s = json!({ "name": name, "ok": r.is_ok(), "ms": started.elapsed().as_millis() as u64 });
            if let Err(e) = r {
                s["error"] = e.info();
            }
            steps.push(s);
        };
        step("signIn", &|| self.github.get_user(&self.require_token()?).map(|_| ()).map_err(Into::into));
        if self.vault.lock().unwrap().is_some() {
            step("repo", &|| {
                let (o, r) = self.vault_ref()?;
                self.github.team(&self.require_token()?, &o, &r).map(|_| ()).map_err(Into::into)
            });
            step("fetch", &|| self.require_vault()?.fetch());
            step("locks", &|| self.require_vault()?.locks().map(|_| ()));
        }
        json!(steps)
    }

    /// The open vault's owner and repository.
    fn vault_ref(&self) -> Res<(String, String)> {
        let g = self.vault.lock().unwrap();
        let r = g.as_ref().map(|(_, r)| r.clone()).ok_or_else(|| Error::app("err.noVaultOpen"))?;
        Ok((r["owner"].as_str().unwrap_or("").to_string(), r["repo"].as_str().unwrap_or("").to_string()))
    }
}

/// A list of strings from the UI (`paths.map(String)` in 1.x); anything else is an empty list.
fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|a| a.iter().map(|x| x.as_str().map(str::to_string).unwrap_or_else(|| x.to_string())).collect())
        .unwrap_or_default()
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
