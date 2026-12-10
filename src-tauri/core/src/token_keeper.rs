//! Keeps a token fresh (the GitHub App's, and later Google's for Drive storage). Ported from
//! src/core/token-keeper.ts.
//!
//! A token lasts 8 hours; shortly before it runs out it is renewed with the refresh token (no
//! client secret needed, see github.rs). Only one renewal runs at a time: a refresh token works
//! once, so two at once would sign the user out. Callers that come while a renewal runs wait for
//! it and take its outcome, like the shared promise in 1.x.

use crate::github::{GitHubClient, GitHubErrorCode, TokenSet};
use std::sync::Mutex;

/// Renew when the token expires within this time.
pub const REFRESH_MARGIN_MS: i64 = 10 * 60_000;

/// Why a renewal failed.
#[derive(Debug, Clone, PartialEq)]
pub enum RefreshError {
    /// The refresh token is dead: the user must sign in again.
    Unauthorized,
    /// Anything else (network, server); left for the next try.
    Other(String),
}

/// Anything that renews tokens.
pub trait Refresher: Send + Sync {
    fn refresh(&self, refresh_token: &str) -> Result<TokenSet, RefreshError>;
}

impl Refresher for GitHubClient {
    fn refresh(&self, refresh_token: &str) -> Result<TokenSet, RefreshError> {
        GitHubClient::refresh(self, refresh_token).map_err(|e| {
            if e.code == GitHubErrorCode::Unauthorized {
                RefreshError::Unauthorized
            } else {
                RefreshError::Other(e.message)
            }
        })
    }
}

/// What [`TokenKeeper::ensure_fresh`] did. In 1.x this is the `onChange` callback: the caller
/// saves renewed tokens and hands them to Git, or signs out.
#[derive(Debug, Clone, PartialEq)]
pub enum Freshness {
    /// Nothing to do (or a renewal failed for a reason worth trying again later).
    Unchanged,
    /// Renewed by this call.
    Renewed(TokenSet),
    /// The refresh token is no longer valid: sign in again.
    SignedOut,
}

struct State {
    current: Option<TokenSet>,
    /// Counts finished renewals, so a caller that waited for one does not start another.
    renewals: u64,
}

pub struct TokenKeeper<R: Refresher> {
    client: R,
    state: Mutex<State>,
    /// Held while a renewal runs.
    running: Mutex<()>,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
}

impl<R: Refresher> TokenKeeper<R> {
    pub fn new(client: R) -> Self {
        Self::with_clock(client, Box::new(crate::now_ms))
    }

    pub fn with_clock(client: R, now: Box<dyn Fn() -> i64 + Send + Sync>) -> Self {
        Self { client, state: Mutex::new(State { current: None, renewals: 0 }), running: Mutex::new(()), now }
    }

    pub fn client(&self) -> &R {
        &self.client
    }

    pub fn tokens(&self) -> Option<TokenSet> {
        self.state.lock().unwrap().current.clone()
    }

    pub fn set(&self, tokens: Option<TokenSet>) {
        self.state.lock().unwrap().current = tokens;
    }

    /// Renews the token if it expires soon. Network errors are left for the next try.
    pub fn ensure_fresh(&self) -> Freshness {
        let (t, seen) = {
            let s = self.state.lock().unwrap();
            (s.current.clone(), s.renewals)
        };
        let Some(t) = t else { return Freshness::Unchanged };
        let (Some(refresh_token), Some(expires_at)) = (t.refresh_token.clone(), t.expires_at) else {
            return Freshness::Unchanged;
        };
        if expires_at - (self.now)() > REFRESH_MARGIN_MS {
            return Freshness::Unchanged;
        }
        let _running = self.running.lock().unwrap();
        {
            let s = self.state.lock().unwrap();
            // Another caller renewed (or tried) while this one waited: that was the renewal.
            if s.renewals != seen || s.current.as_ref() != Some(&t) {
                return Freshness::Unchanged;
            }
        }
        let result = self.client.refresh(&refresh_token);
        let mut s = self.state.lock().unwrap();
        s.renewals += 1;
        if s.current.as_ref() != Some(&t) {
            return Freshness::Unchanged; // signed out or in again meanwhile
        }
        match result {
            Ok(fresh) => {
                s.current = Some(fresh.clone());
                Freshness::Renewed(fresh)
            }
            Err(RefreshError::Unauthorized) => {
                s.current = None;
                Freshness::SignedOut
            }
            Err(RefreshError::Other(e)) => {
                eprintln!("token refresh failed: {e}");
                Freshness::Unchanged
            }
        }
    }
}
