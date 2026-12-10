//! MiniVault's core, ported from 1.x (src/core and the non-window parts of src/main).
//! Each module names the TypeScript file it comes from; behaviour and file formats are the same,
//! so 1.x and v2 can use the same vaults, the same sign-in and the same settings.

pub mod api;
pub mod config;
pub mod error;
pub mod git;
pub mod github;
pub mod google_store;
pub mod i18n;
pub mod settings;
pub mod token_keeper;
pub mod token_store;
mod files;
pub mod paths;

/// Milliseconds since 1970, like `Date.now()`.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
