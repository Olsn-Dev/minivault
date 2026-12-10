//! The idle and lock probes answer without failing (what they answer depends on the machine:
//! a CI runner's session may read as locked).
use minivault_core::idle::{idle_seconds, screen_locked};

#[test]
fn the_idle_and_lock_probes_answer() {
    if let Some(s) = idle_seconds() {
        assert!(s.is_finite() && s >= 0.0, "{s}");
    }
    #[cfg(any(target_os = "macos", windows))]
    assert!(idle_seconds().is_some());
    let _ = screen_locked();
}
