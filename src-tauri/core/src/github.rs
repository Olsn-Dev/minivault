//! Minimal GitHub client: device-flow sign-in, user info, repositories and the team.
//! Ported from src/core/github.ts.
//!
//! MiniVault signs in as a GitHub App (not an OAuth app): each person chooses on GitHub which
//! repositories MiniVault may use, and the token only reaches those. Tokens expire after
//! 8 hours and are renewed with a refresh token; neither step needs a client secret, because
//! the token comes from the device flow.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
pub struct GitHubEndpoints {
    /// e.g. https://github.com
    pub web_url: String,
    /// e.g. https://api.github.com
    pub api_url: String,
    pub client_id: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DeviceCode {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    /// Seconds between polls.
    pub interval: u64,
    /// Seconds until the code expires.
    pub expires_in: u64,
}

/// What a sign-in or a refresh gives back. Stored in session.json in this exact shape.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenSet {
    pub token: String,
    /// Missing when the app does not use expiring tokens.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub refresh_token: Option<String>,
    /// Milliseconds since 1970 when `token` stops working.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub expires_at: Option<i64>,
    /// Milliseconds since 1970 when `refresh_token` stops working.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub refresh_expires_at: Option<i64>,
}

/// An account (personal or organization) where MiniVault is installed.
#[derive(Clone, Debug, PartialEq)]
pub struct GitHubInstallation {
    pub id: u64,
    pub account: String,
    pub is_org: bool,
    /// True when the account chose "All repositories".
    pub all_repos: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubUser {
    pub id: u64,
    pub login: String,
    pub name: Option<String>,
    pub avatar_url: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubRepo {
    pub owner: String,
    /// True when the owner is an organization (not a personal account).
    pub owner_is_org: bool,
    pub name: String,
    pub full_name: String,
    pub private: bool,
    pub description: Option<String>,
    pub updated_at: String,
    pub can_push: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubOrg {
    pub login: String,
    pub avatar_url: String,
}

/// What a person may do in a vault.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TeamRole {
    Admin,
    Write,
    Read,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TeamMember {
    pub login: String,
    pub role: TeamRole,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TeamInvitation {
    pub id: u64,
    pub login: String,
    pub role: TeamRole,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamInfo {
    /// The signed-in user may invite people and change settings.
    pub is_admin: bool,
    pub members: Vec<TeamMember>,
    pub invitations: Vec<TeamInvitation>,
    /// Released revisions are protected by a tag ruleset. None = could not be checked (no admin
    /// rights, or rulesets are not available for this repository on its GitHub plan).
    pub revisions_protected: Option<bool>,
    /// Rulesets are not available: a private repository on GitHub Free.
    pub plan_required: bool,
}

/// Name of the tag ruleset MiniVault creates.
pub const RULESET_NAME: &str = "Released revisions (MiniVault)";
const REV_TAGS: &str = "refs/tags/rev/**";

fn role_of(name: Option<&str>, perms: Option<&Value>) -> TeamRole {
    let p = |k: &str| perms.and_then(|p| p.get(k)).and_then(Value::as_bool).unwrap_or(false);
    if name == Some("admin") || name == Some("maintain") || p("admin") || p("maintain") {
        TeamRole::Admin
    } else if name == Some("write") || p("push") {
        TeamRole::Write
    } else {
        TeamRole::Read
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GitHubErrorCode {
    Expired,
    Denied,
    Unauthorized,
    Network,
    NotConfigured,
    NameTaken,
    Forbidden,
    NotFound,
    PlanRequired,
    Unknown,
    /// Not a GitHub answer: the wait was cancelled (an aborted promise in 1.x).
    Aborted,
}

impl GitHubErrorCode {
    /// The name 1.x uses; the UI shows the message `gh.<name>`.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Expired => "expired",
            Self::Denied => "denied",
            Self::Unauthorized => "unauthorized",
            Self::Network => "network",
            Self::NotConfigured => "notConfigured",
            Self::NameTaken => "nameTaken",
            Self::Forbidden => "forbidden",
            Self::NotFound => "notFound",
            Self::PlanRequired => "planRequired",
            Self::Unknown => "unknown",
            Self::Aborted => "aborted",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct GitHubError {
    pub code: GitHubErrorCode,
    pub message: String,
    pub status: Option<u16>,
}

impl GitHubError {
    pub fn new(code: GitHubErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), status: None }
    }
    fn with_status(code: GitHubErrorCode, message: impl Into<String>, status: u16) -> Self {
        Self { code, message: message.into(), status: Some(status) }
    }
}

impl std::fmt::Display for GitHubError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for GitHubError {}

/// `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// What [`GitHubClient::poll_for_token`] waits with between polls: returns Err to stop
/// (a cancelled sign-in). Tests pass one that does not sleep.
pub type Sleeper<'a> = &'a mut dyn FnMut(Duration) -> Result<(), GitHubError>;

#[derive(Clone)]
pub struct GitHubClient {
    pub endpoints: GitHubEndpoints,
    agent: ureq::Agent,
}

impl GitHubClient {
    pub fn new(endpoints: GitHubEndpoints) -> Self {
        // 20 s like AbortSignal.timeout(20_000); HTTP errors are answers to read, not failures.
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(20)))
            .http_status_as_error(false)
            .build()
            .into();
        Self { endpoints, agent }
    }

    // ----- Device flow -----

    pub fn request_device_code(&self) -> Result<DeviceCode, GitHubError> {
        if self.endpoints.client_id.is_empty() {
            return Err(GitHubError::new(GitHubErrorCode::NotConfigured, "No GitHub App client ID configured."));
        }
        let body = self.form(&format!("{}/login/device/code", self.endpoints.web_url), &[("client_id", &self.endpoints.client_id)])?;
        let Some(device_code) = body.get("device_code").and_then(Value::as_str) else {
            return Err(GitHubError::new(GitHubErrorCode::Unknown, format!("Unexpected response: {}", Value::Object(body))));
        };
        Ok(DeviceCode {
            device_code: device_code.to_string(),
            user_code: js_string(body.get("user_code")),
            verification_uri: js_string(body.get("verification_uri")),
            interval: body.get("interval").and_then(Value::as_u64).unwrap_or(5),
            expires_in: body.get("expires_in").and_then(Value::as_u64).unwrap_or(900),
        })
    }

    /// Polls until the user has approved the code in the browser. Gives back the tokens.
    /// Honors `slow_down`, and fails with 'expired' / 'denied', or with what `sleep` fails with.
    pub fn poll_for_token(&self, code: &DeviceCode, sleep: Sleeper) -> Result<TokenSet, GitHubError> {
        let mut interval = code.interval;
        let deadline = Instant::now() + Duration::from_secs(code.expires_in);
        while Instant::now() < deadline {
            sleep(Duration::from_secs(interval))?;
            let body = self.form(
                &format!("{}/login/oauth/access_token", self.endpoints.web_url),
                &[
                    ("client_id", &self.endpoints.client_id),
                    ("device_code", &code.device_code),
                    ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                ],
            )?;
            if body.get("access_token").map_or(false, Value::is_string) {
                return Ok(token_set(&body));
            }
            match body.get("error").and_then(Value::as_str) {
                Some("authorization_pending") => continue,
                Some("slow_down") => {
                    interval = body.get("interval").and_then(Value::as_u64).unwrap_or(interval + 5);
                    continue;
                }
                Some("expired_token") => return Err(GitHubError::new(GitHubErrorCode::Expired, "The code expired.")),
                Some("access_denied") => return Err(GitHubError::new(GitHubErrorCode::Denied, "Sign-in was cancelled.")),
                _ => return Err(GitHubError::new(GitHubErrorCode::Unknown, error_text(&body))),
            }
        }
        Err(GitHubError::new(GitHubErrorCode::Expired, "The code expired."))
    }

    /// Gets a new token with the refresh token. The old token and refresh token stop working.
    /// Fails with 'unauthorized' when the refresh token is no longer valid (sign in again).
    pub fn refresh(&self, refresh_token: &str) -> Result<TokenSet, GitHubError> {
        let body = self.form(
            &format!("{}/login/oauth/access_token", self.endpoints.web_url),
            &[("client_id", &self.endpoints.client_id), ("grant_type", "refresh_token"), ("refresh_token", refresh_token)],
        )?;
        if body.get("access_token").map_or(false, Value::is_string) {
            return Ok(token_set(&body));
        }
        let e = body.get("error").and_then(Value::as_str);
        if matches!(e, Some("bad_refresh_token" | "unauthorized_client" | "incorrect_client_credentials")) {
            let msg = body.get("error_description").and_then(Value::as_str).or(e).unwrap_or_default();
            return Err(GitHubError::new(GitHubErrorCode::Unauthorized, msg));
        }
        Err(GitHubError::new(GitHubErrorCode::Unknown, error_text(&body)))
    }

    /// Page on GitHub where people install MiniVault and choose its repositories.
    pub fn install_url(&self, slug: &str) -> String {
        format!("{}/apps/{}/installations/new", self.endpoints.web_url, encode_uri_component(slug))
    }

    // ----- REST API -----

    pub fn get_user(&self, token: &str) -> Result<GitHubUser, GitHubError> {
        let u = self.api(token, "GET", "/user", None)?.unwrap_or(Value::Null);
        Ok(GitHubUser {
            id: u.get("id").and_then(Value::as_u64).unwrap_or(0),
            login: js_string(u.get("login")),
            name: u.get("name").and_then(Value::as_str).map(str::to_string),
            avatar_url: u.get("avatar_url").and_then(Value::as_str).unwrap_or_default().to_string(),
        })
    }

    /// Display name for a login (falls back to the login).
    pub fn get_display_name(&self, token: &str, login: &str) -> String {
        match self.api(token, "GET", &format!("/users/{}", encode_uri_component(login)), None) {
            Ok(Some(u)) => u.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).unwrap_or(login).to_string(),
            _ => login.to_string(),
        }
    }

    /// Accounts where MiniVault is installed and the user has access.
    pub fn installations(&self, token: &str) -> Result<Vec<GitHubInstallation>, GitHubError> {
        let mut out = Vec::new();
        for page in 1..=10 {
            let body = self.api(token, "GET", &format!("/user/installations?per_page=100&page={page}"), None)?.unwrap_or(Value::Null);
            let list = array(&body, "installations");
            for i in &list {
                let account = i.get("account");
                out.push(GitHubInstallation {
                    id: i.get("id").and_then(Value::as_u64).unwrap_or(0),
                    account: js_string(account.and_then(|a| a.get("login"))),
                    is_org: account.and_then(|a| a.get("type")).and_then(Value::as_str) == Some("Organization"),
                    all_repos: i.get("repository_selection").and_then(Value::as_str) == Some("all"),
                });
            }
            if list.len() < 100 {
                break;
            }
        }
        Ok(out)
    }

    /// Repositories MiniVault may use, most recently updated first: those of its installations,
    /// not every repository the user can see (public repositories elsewhere are left out).
    pub fn list_repos(&self, token: &str) -> Result<Vec<GitHubRepo>, GitHubError> {
        // Keyed by lower-case full name, in first-seen order (a JS Map), later ones replacing.
        let mut seen: Vec<(String, GitHubRepo)> = Vec::new();
        for inst in self.installations(token)? {
            for page in 1..=20 {
                let body = self
                    .api(token, "GET", &format!("/user/installations/{}/repositories?per_page=100&page={page}", inst.id), None)?
                    .unwrap_or(Value::Null);
                let list = array(&body, "repositories");
                for r in &list {
                    let repo = map_repo(r);
                    let key = repo.full_name.to_lowercase();
                    match seen.iter_mut().find(|(k, _)| *k == key) {
                        Some(entry) => entry.1 = repo,
                        None => seen.push((key, repo)),
                    }
                }
                if list.len() < 100 {
                    break;
                }
            }
        }
        let mut repos: Vec<GitHubRepo> = seen.into_iter().map(|(_, r)| r).collect();
        repos.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(repos)
    }

    /// Organizations where MiniVault is installed, so a vault can be created there.
    pub fn list_orgs(&self, token: &str) -> Result<Vec<GitHubOrg>, GitHubError> {
        let mut orgs: Vec<GitHubOrg> = self
            .installations(token)?
            .into_iter()
            .filter(|i| i.is_org)
            .map(|i| GitHubOrg { login: i.account, avatar_url: String::new() })
            .collect();
        orgs.sort_by(|a, b| locale_compare(&a.login, &b.login));
        Ok(orgs)
    }

    /// Creates a private repository for the user (org = None) or in an organization.
    pub fn create_repo(&self, token: &str, org: Option<&str>, name: &str, description: &str) -> Result<GitHubRepo, GitHubError> {
        let path = match org {
            Some(o) => format!("/orgs/{}/repos", encode_uri_component(o)),
            None => "/user/repos".to_string(),
        };
        let body = json!({ "name": name, "description": description, "private": true, "auto_init": false, "has_wiki": false });
        let repo = self.api(token, "POST", &path, Some(body))?.unwrap_or(Value::Null);
        Ok(map_repo(&repo))
    }

    // ----- Team -----

    fn repo_base(owner: &str, repo: &str) -> String {
        format!("/repos/{}/{}", encode_uri_component(owner), encode_uri_component(repo))
    }

    /// People with access to the repository, open invitations and whether revisions are protected.
    /// Whether the repository's owner is an organization (a personal account has another billing page).
    pub fn owner_is_org(&self, token: &str, owner: &str, repo: &str) -> Result<bool, GitHubError> {
        let info = self.api(token, "GET", &Self::repo_base(owner, repo), None)?.unwrap_or(Value::Null);
        Ok(info.pointer("/owner/type").and_then(Value::as_str) == Some("Organization"))
    }

    pub fn team(&self, token: &str, owner: &str, repo: &str) -> Result<TeamInfo, GitHubError> {
        let base = Self::repo_base(owner, repo);
        let info = self.api(token, "GET", &base, None)?.unwrap_or(Value::Null);
        let is_admin = info.pointer("/permissions/admin").and_then(Value::as_bool).unwrap_or(false);
        let raw = self
            .api(token, "GET", &format!("{base}/collaborators?affiliation=all&per_page=100"), None)
            .ok()
            .flatten()
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default();
        let mut members: Vec<TeamMember> = raw
            .iter()
            .map(|m| TeamMember {
                login: js_string(m.get("login")),
                role: role_of(m.get("role_name").and_then(Value::as_str), m.get("permissions")),
            })
            .collect();
        members.sort_by(|a, b| locale_compare(&a.login, &b.login));
        let mut invitations = Vec::new();
        let mut revisions_protected = None;
        let mut plan_required = false;
        if is_admin {
            let inv = self
                .api(token, "GET", &format!("{base}/invitations?per_page=100"), None)
                .ok()
                .flatten()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            invitations = inv
                .iter()
                .filter_map(|i| {
                    let login = i.get("invitee")?.get("login")?.as_str()?.to_string();
                    Some(TeamInvitation {
                        id: i.get("id").and_then(Value::as_u64).unwrap_or(0),
                        login,
                        role: role_of(i.get("permissions").and_then(Value::as_str), None),
                    })
                })
                .collect();
            match self.revisions_protected(token, &base) {
                Ok(p) => revisions_protected = Some(p),
                Err(e) => plan_required = e.code == GitHubErrorCode::PlanRequired,
            }
        }
        Ok(TeamInfo { is_admin, members, invitations, revisions_protected, plan_required })
    }

    fn revisions_protected(&self, token: &str, base: &str) -> Result<bool, GitHubError> {
        let list = self.api(token, "GET", &format!("{base}/rulesets?per_page=100"), None)?.unwrap_or(Value::Null);
        for r in list.as_array().into_iter().flatten() {
            if r.get("target").and_then(Value::as_str) != Some("tag") || r.get("enforcement").and_then(Value::as_str) != Some("active") {
                continue;
            }
            let id = r.get("id").and_then(Value::as_u64).unwrap_or(0);
            let full = self.api(token, "GET", &format!("{base}/rulesets/{id}"), None)?.unwrap_or(Value::Null);
            let include: Vec<&str> = full
                .pointer("/conditions/ref_name/include")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let types: Vec<&str> = full
                .get("rules")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|x| x.get("type").and_then(Value::as_str)).collect())
                .unwrap_or_default();
            if (include.contains(&REV_TAGS) || include.contains(&"~ALL")) && types.contains(&"update") && types.contains(&"deletion") {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Invites a GitHub user. `write`: may change files; otherwise only read them.
    /// Gives back "invited", or "member" when the person already had access.
    pub fn invite(&self, token: &str, owner: &str, repo: &str, login: &str, write: bool) -> Result<&'static str, GitHubError> {
        let path = format!("{}/collaborators/{}", Self::repo_base(owner, repo), encode_uri_component(login));
        let r = self.api(token, "PUT", &path, Some(json!({ "permission": if write { "push" } else { "pull" } })))?;
        // 201 with an invitation; 204 (no body) if the person already had access.
        Ok(if r.is_none() { "member" } else { "invited" })
    }

    pub fn remove_member(&self, token: &str, owner: &str, repo: &str, login: &str) -> Result<(), GitHubError> {
        let path = format!("{}/collaborators/{}", Self::repo_base(owner, repo), encode_uri_component(login));
        self.api(token, "DELETE", &path, None).map(|_| ())
    }

    pub fn cancel_invitation(&self, token: &str, owner: &str, repo: &str, id: u64) -> Result<(), GitHubError> {
        self.api(token, "DELETE", &format!("{}/invitations/{id}", Self::repo_base(owner, repo)), None).map(|_| ())
    }

    /// Creates a tag ruleset so released revisions (tags rev/**) cannot be changed or deleted on the
    /// server. Needs admin rights; private repositories need GitHub Pro, Team or Enterprise.
    pub fn protect_revisions(&self, token: &str, owner: &str, repo: &str) -> Result<(), GitHubError> {
        let base = Self::repo_base(owner, repo);
        if self.revisions_protected(token, &base)? {
            return Ok(());
        }
        let body = json!({
            "name": RULESET_NAME,
            "target": "tag",
            "enforcement": "active",
            "conditions": { "ref_name": { "include": [REV_TAGS], "exclude": [] } },
            "rules": [{ "type": "update" }, { "type": "deletion" }],
            "bypass_actors": [],
        });
        self.api(token, "POST", &format!("{base}/rulesets"), Some(body)).map(|_| ())
    }

    // ----- Helpers -----

    fn form(&self, url: &str, params: &[(&str, &str)]) -> Result<Map<String, Value>, GitHubError> {
        let res = self
            .agent
            .post(url)
            .header("Accept", "application/json")
            .send_form(params.iter().copied());
        let mut res = res.map_err(|e| GitHubError::new(GitHubErrorCode::Network, e.to_string()))?;
        if res.status().as_u16() == 404 {
            return Err(GitHubError::with_status(GitHubErrorCode::NotConfigured, "Unknown GitHub App client ID.", 404));
        }
        let text = res.body_mut().read_to_string().unwrap_or_default();
        Ok(serde_json::from_str::<Value>(&text).ok().and_then(|v| v.as_object().cloned()).unwrap_or_default())
    }

    /// A REST call. Ok(None) for an empty answer (204).
    fn api(&self, token: &str, method: &str, path: &str, body: Option<Value>) -> Result<Option<Value>, GitHubError> {
        if crate::read_only() && method != "GET" {
            return Err(GitHubError::new(GitHubErrorCode::Forbidden, "MiniVault Beta only views vaults: it changes nothing on GitHub."));
        }
        let url = format!("{}{}", self.endpoints.api_url, path);
        let auth = format!("Bearer {token}");
        let net = |e: ureq::Error| GitHubError::new(GitHubErrorCode::Network, e.to_string());
        macro_rules! headers {
            ($req:expr) => {
                $req.header("Accept", "application/vnd.github+json")
                    .header("Authorization", &auth)
                    .header("X-GitHub-Api-Version", "2022-11-28")
            };
        }
        let mut res = match (method, &body) {
            ("GET", _) => headers!(self.agent.get(&url)).call().map_err(net)?,
            ("DELETE", None) => headers!(self.agent.delete(&url)).call().map_err(net)?,
            ("POST", Some(b)) => headers!(self.agent.post(&url)).header("Content-Type", "application/json").send(b.to_string()).map_err(net)?,
            ("PUT", Some(b)) => headers!(self.agent.put(&url)).header("Content-Type", "application/json").send(b.to_string()).map_err(net)?,
            ("POST", None) => headers!(self.agent.post(&url)).send_empty().map_err(net)?,
            ("PUT", None) => headers!(self.agent.put(&url)).send_empty().map_err(net)?,
            _ => return Err(GitHubError::new(GitHubErrorCode::Unknown, format!("unsupported method {method}"))),
        };
        let status = res.status().as_u16();
        let text = res.body_mut().read_to_string().unwrap_or_default();
        if (200..300).contains(&status) {
            if text.is_empty() {
                return Ok(None);
            }
            return serde_json::from_str(&text).map(Some).map_err(|e| GitHubError::new(GitHubErrorCode::Unknown, e.to_string()));
        }
        let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        let message = body.get("message").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("HTTP {status}"));
        use GitHubErrorCode::*;
        // Rulesets in a private repository on GitHub Free: "Upgrade to GitHub Pro or make this repository public …"
        if status == 403 && message.to_lowercase().contains("upgrade") {
            return Err(GitHubError::with_status(PlanRequired, message, 403));
        }
        if status == 401 {
            return Err(GitHubError::with_status(Unauthorized, message, 401));
        }
        let errors = body.get("errors").map(Value::to_string).unwrap_or_else(|| "\"\"".into());
        if status == 422 && errors.contains("already exists") {
            return Err(GitHubError::with_status(NameTaken, message, 422));
        }
        if status == 404 && method == "PUT" {
            return Err(GitHubError::with_status(NotFound, message, 404));
        }
        if status == 403 || status == 404 {
            return Err(GitHubError::with_status(Forbidden, message, status));
        }
        Err(GitHubError::with_status(Unknown, message, status))
    }
}

/// `String(v)` for the few fields 1.x converts that way.
fn js_string(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) => "null".into(),
        None => "undefined".into(),
        Some(other) => other.to_string(),
    }
}

fn error_text(body: &Map<String, Value>) -> String {
    for k in ["error_description", "error"] {
        if let Some(v) = body.get(k).filter(|v| !v.is_null()) {
            return js_string(Some(v));
        }
    }
    "Unknown error".into()
}

fn array(body: &Value, key: &str) -> Vec<Value> {
    body.get(key).and_then(Value::as_array).cloned().unwrap_or_default()
}

/// Close to `a.localeCompare(b)` for logins: case is only a tie-breaker.
fn locale_compare(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| b.cmp(a))
}

fn token_set(body: &Map<String, Value>) -> TokenSet {
    let now = crate::now_ms();
    let secs = |k: &str| body.get(k).and_then(Value::as_f64).filter(|v| *v > 0.0).map(|v| now + (v * 1000.0) as i64);
    TokenSet {
        token: js_string(body.get("access_token")),
        refresh_token: body.get("refresh_token").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string),
        expires_at: secs("expires_in"),
        refresh_expires_at: secs("refresh_token_expires_in"),
    }
}

fn map_repo(r: &Value) -> GitHubRepo {
    let owner = r.get("owner");
    GitHubRepo {
        owner: js_string(owner.and_then(|o| o.get("login"))),
        owner_is_org: owner.and_then(|o| o.get("type")).and_then(Value::as_str) == Some("Organization"),
        name: js_string(r.get("name")),
        full_name: js_string(r.get("full_name")),
        private: r.get("private").and_then(Value::as_bool).unwrap_or(false),
        description: r.get("description").and_then(Value::as_str).map(str::to_string),
        updated_at: r.get("updated_at").and_then(Value::as_str).unwrap_or_default().to_string(),
        can_push: r.pointer("/permissions/push").and_then(Value::as_bool).unwrap_or(true),
    }
}

/// Commit e-mail that keeps the user's real address private.
pub fn noreply_email(id: u64, login: &str) -> String {
    format!("{id}+{login}@users.noreply.github.com")
}

/// Valid GitHub repository name.
pub fn is_valid_repo_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
        && name != "."
        && name != ".."
}
