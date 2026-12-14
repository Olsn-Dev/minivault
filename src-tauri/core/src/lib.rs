//! MiniVault's core, ported from 1.x (src/core and the non-window parts of src/main).
//! Each module names the TypeScript file it comes from; behaviour and file formats are the same,
//! so 1.x and v2 can use the same vaults, the same sign-in and the same settings.

pub mod api;
pub mod config;
pub mod drive;
pub mod drive_agent;
pub mod error;
pub mod export;
pub mod google;
pub mod git;
pub mod github;
pub mod google_store;
pub mod i18n;
pub mod idle;
pub mod report;
pub mod settings;
pub mod solidworks;
pub mod structure;
pub mod sw_bridge;
pub mod token_keeper;
pub mod token_store;
pub mod update;
pub mod updater;
pub mod vault;
mod files;
pub mod paths;
pub mod local_data;
pub mod picture;

/// The MiniVault Beta build (cargo feature `beta`): it only views vaults. Every way of writing to
/// GitHub is refused at the bottom (git push and LFS locks in git.rs, every REST call but GET in
/// github.rs), the API answers only reading methods (api.rs, READ_ONLY_METHODS), presence and
/// file summaries are not shared, and it opens only vaults it cloned itself (view only, marked
/// with `minivault.betaClone`), never the folder 1.x works in.
pub const BETA: bool = cfg!(feature = "beta");

/// The real MiniVault (cargo feature `real-id`): 1.x's identity, settings folder and sign-in, so
/// the update from 1.x carries everything over and 1.x can be put back. Development builds
/// ("MiniVault v2 dev") never use that folder.
pub const REAL_ID: bool = cfg!(feature = "real-id");

thread_local! {
    static READ_ONLY_IN_TEST: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// True in the Beta build: nothing may be written to GitHub.
pub fn read_only() -> bool {
    BETA || READ_ONLY_IN_TEST.with(|c| c.get())
}

/// Tests: act as the Beta build on this thread.
#[doc(hidden)]
pub fn set_read_only_for_this_thread(on: bool) {
    READ_ONLY_IN_TEST.with(|c| c.set(on));
}

/// Milliseconds since 1970, like `Date.now()`.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The current time as `new Date().toISOString()` gives it, e.g. 2026-12-10T12:34:56.789Z.
pub fn iso_now() -> String {
    iso_time(now_ms())
}

pub fn iso_time(ms: i64) -> String {
    let (secs, milli) = (ms.div_euclid(1000), ms.rem_euclid(1000));
    let (days, rest) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Civil date from days since 1970 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{milli:03}Z", rest / 3600, rest % 3600 / 60, rest % 60)
}

/// `mutex.lk()`: the lock, also after a panic in another call poisoned it. Calls are caught at the
/// `mv` command (src-tauri/src/main.rs), so one failed call must not make every later one fail.
pub trait Lk<T> {
    fn lk(&self) -> std::sync::MutexGuard<'_, T>;
}

impl<T> Lk<T> for std::sync::Mutex<T> {
    fn lk(&self) -> std::sync::MutexGuard<'_, T> {
        self.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}
