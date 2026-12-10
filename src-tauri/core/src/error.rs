//! Errors as the UI gets them: `{ key, params }` (ErrorInfo in src/shared/api.ts). Ported from
//! toErrorInfo() in src/main/main.ts.

use crate::git::GitError;
use crate::github::GitHubError;
use serde_json::{json, Map, Value};

#[derive(Debug, Clone, PartialEq)]
pub enum Error {
    /// A message of MiniVault's own (VaultError in 1.x), e.g. "err.notSignedIn".
    App { key: String, params: Map<String, Value> },
    GitHub(GitHubError),
    Git(GitError),
    Other(String),
}

impl Error {
    pub fn app(key: &str) -> Self {
        Error::App { key: key.to_string(), params: Map::new() }
    }

    /// The ErrorInfo the UI shows.
    pub fn info(&self) -> Value {
        match self {
            Error::App { key, params } => json!({ "key": key, "params": params }),
            Error::GitHub(e) if e.code == crate::github::GitHubErrorCode::Aborted => {
                json!({ "key": "err.unexpected", "params": { "details": e.message } })
            }
            Error::GitHub(e) => json!({ "key": format!("gh.{}", e.code.as_str()), "params": { "details": e.message } }),
            Error::Git(e) => {
                let text = if e.stderr.is_empty() { &e.stdout } else { &e.stderr };
                let lines: Vec<&str> = text.trim().split('\n').collect();
                let details = lines[lines.len().saturating_sub(6)..].join("\n");
                json!({ "key": "err.git", "params": { "details": details } })
            }
            Error::Other(m) => json!({ "key": "err.unexpected", "params": { "details": m } }),
        }
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::App { key, .. } => f.write_str(key),
            Error::GitHub(e) => write!(f, "{e}"),
            Error::Git(e) => write!(f, "{e}"),
            Error::Other(m) => f.write_str(m),
        }
    }
}

impl From<GitHubError> for Error {
    fn from(e: GitHubError) -> Self {
        Error::GitHub(e)
    }
}

impl From<GitError> for Error {
    fn from(e: GitError) -> Self {
        Error::Git(e)
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Other(e.to_string())
    }
}
