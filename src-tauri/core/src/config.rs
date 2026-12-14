//! Where MiniVault talks to. Ported from src/main/config.ts. Defaults to github.com; every value
//! can be overridden with environment variables, which is how the fake servers in test/ are used.

/// Client ID of the MiniVault GitHub App. It is public by design: the device flow, and
/// renewing its tokens, need no client secret. See docs/setup.md for how to register your own.
pub const DEFAULT_CLIENT_ID: &str = "Iv23liP0JFyRmn608DTy";
/// The app's name in GitHub URLs (github.com/apps/<slug>), where people install it.
pub const DEFAULT_APP_SLUG: &str = "minivault-plm";
/// OAuth client ID of MiniVault's Google Cloud project, for vaults that keep their files in
/// Google Drive. Public by design, like the GitHub one. Its client secret is never stored in this
/// repository.
pub const DEFAULT_GOOGLE_CLIENT_ID: &str = "333204217346-p4rv4kdbdvn74rospc3ncstkdc4o3l56.apps.googleusercontent.com";

#[derive(Clone, Debug, PartialEq)]
pub struct Endpoints {
    pub client_id: String,
    pub app_slug: String,
    /// Google OAuth client for Drive storage.
    pub google_client_id: String,
    /// Only the dev server sets this; the real secret is read elsewhere (Fas 4).
    pub google_client_secret: Option<String>,
    /// Google's OAuth server, e.g. https://oauth2.googleapis.com (the fake one in development).
    pub google_oauth_url: String,
    /// Google Drive API, e.g. https://www.googleapis.com (the fake one in development).
    pub google_api_url: String,
    pub web_url: String,
    pub api_url: String,
    /// Clone URL template with {owner} and {repo}.
    pub remote_template: String,
    /// Explicit LFS URL template (only for the dev server; GitHub derives it).
    pub lfs_template: Option<String>,
    /// URL prefix the token is sent to by Git and Git LFS.
    pub auth_prefix: String,
    pub dev: bool,
}

/// `loadEndpoints(env)`: `env` looks up a variable (the process environment in the app).
pub fn load_endpoints(env: impl Fn(&str) -> Option<String>) -> Endpoints {
    let dev = env("MINIVAULT_GITHUB_WEB").map_or(false, |v| !v.is_empty());
    let or = |k: &str, d: &str| env(k).unwrap_or_else(|| d.to_string());
    Endpoints {
        client_id: or("MINIVAULT_CLIENT_ID", DEFAULT_CLIENT_ID),
        app_slug: or("MINIVAULT_APP_SLUG", DEFAULT_APP_SLUG),
        google_client_id: or("MINIVAULT_GOOGLE_CLIENT_ID", DEFAULT_GOOGLE_CLIENT_ID),
        google_client_secret: if dev { env("MINIVAULT_GOOGLE_CLIENT_SECRET") } else { None },
        google_oauth_url: or("MINIVAULT_GOOGLE_OAUTH", "https://oauth2.googleapis.com"),
        google_api_url: or("MINIVAULT_GOOGLE_API", "https://www.googleapis.com"),
        web_url: or("MINIVAULT_GITHUB_WEB", "https://github.com"),
        api_url: or("MINIVAULT_GITHUB_API", "https://api.github.com"),
        remote_template: or("MINIVAULT_GIT_REMOTE", "https://github.com/{owner}/{repo}.git"),
        lfs_template: env("MINIVAULT_LFS_URL"),
        auth_prefix: or("MINIVAULT_AUTH_PREFIX", "https://github.com/"),
        dev,
    }
}

/// The endpoints from the process environment. The real MiniVault (`real-id`) ignores the test
/// variables: someone who can set environment variables for the user must not be able to send the
/// sign-in to another server.
pub fn from_process_env() -> Endpoints {
    if crate::REAL_ID {
        return load_endpoints(|_| None);
    }
    load_endpoints(|k| std::env::var(k).ok())
}

pub fn fill(template: &str, owner: &str, repo: &str) -> String {
    template.replace("{owner}", owner).replace("{repo}", repo)
}
