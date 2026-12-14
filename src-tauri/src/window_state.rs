//! Remembers the window's size and place between starts (wish 7), in `window.json` in the
//! app's own settings folder (never 1.x's: paths::user_data_dir refuses it in development builds).

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::{LogicalPosition, LogicalSize, Monitor, WebviewWindow};

pub const DEFAULT: (f64, f64) = (1180.0, 760.0);
pub const MIN: (f64, f64) = (820.0, 520.0);

#[derive(Clone, Debug, PartialEq)]
pub struct Saved {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub maximized: bool,
}

pub fn file(user_data: &Path) -> PathBuf {
    user_data.join("window.json")
}

pub fn read(user_data: &Path) -> Option<Saved> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(file(user_data)).ok()?).ok()?;
    let n = |k: &str| v.get(k).and_then(Value::as_f64).filter(|x| x.is_finite());
    Some(Saved { x: n("x")?, y: n("y")?, width: n("width")?, height: n("height")?, maximized: v.get("maximized").and_then(Value::as_bool).unwrap_or(false) })
}

/// A screen's area in logical points: (x, y, width, height).
pub type Area = (f64, f64, f64, f64);

/// The saved size and place, made to fit: at least the minimum size, no bigger than the screen it
/// is on, and back on a screen if that screen is gone (a laptop taken from its second display).
/// `None` (centre with the default size) when nothing fits.
pub fn fit(saved: &Saved, screens: &[Area]) -> Option<Saved> {
    let (cx, cy) = (saved.x + saved.width / 2.0, saved.y + 40.0_f64.min(saved.height / 2.0));
    // The screen holding the title bar's middle, or else the first screen.
    let screen = screens.iter().find(|(x, y, w, h)| cx >= *x && cx < x + w && cy >= *y && cy < y + h).or(screens.first())?;
    let (sx, sy, sw, sh) = *screen;
    let width = saved.width.max(MIN.0).min(sw);
    let height = saved.height.max(MIN.1).min(sh);
    let x = saved.x.clamp(sx, sx + sw - width);
    let y = saved.y.clamp(sy, sy + sh - height);
    Some(Saved { x, y, width, height, maximized: saved.maximized })
}

pub fn screens(monitors: &[Monitor]) -> Vec<Area> {
    monitors
        .iter()
        .map(|m| {
            let s = m.scale_factor();
            let (p, z) = (m.work_area().position, m.work_area().size);
            (p.x as f64 / s, p.y as f64 / s, z.width as f64 / s, z.height as f64 / s)
        })
        .collect()
}

/// Saves the window's current size and place (the size before it was maximized is kept).
pub fn save(user_data: &Path, w: &WebviewWindow) {
    let Ok(scale) = w.scale_factor() else { return };
    let maximized = w.is_maximized().unwrap_or(false);
    if w.is_minimized().unwrap_or(false) {
        return;
    }
    let mut out = read(user_data);
    if !maximized {
        let (Ok(pos), Ok(size)) = (w.outer_position(), w.inner_size()) else { return };
        let (p, z): (LogicalPosition<f64>, LogicalSize<f64>) = (pos.to_logical(scale), size.to_logical(scale));
        out = Some(Saved { x: p.x, y: p.y, width: z.width, height: z.height, maximized: false });
    }
    let Some(s) = out else { return };
    let v = json!({ "x": s.x, "y": s.y, "width": s.width, "height": s.height, "maximized": maximized });
    let _ = std::fs::write(file(user_data), v.to_string());
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAIN: Area = (0.0, 0.0, 1512.0, 945.0);
    const SECOND: Area = (1512.0, -200.0, 2560.0, 1415.0);

    fn s(x: f64, y: f64, width: f64, height: f64) -> Saved {
        Saved { x, y, width, height, maximized: false }
    }

    #[test]
    fn a_window_that_fits_is_kept_as_it_was() {
        assert_eq!(fit(&s(100.0, 80.0, 1200.0, 800.0), &[MAIN]), Some(s(100.0, 80.0, 1200.0, 800.0)));
        assert_eq!(fit(&s(2000.0, 0.0, 1600.0, 1000.0), &[MAIN, SECOND]), Some(s(2000.0, 0.0, 1600.0, 1000.0)));
    }

    #[test]
    fn a_window_on_a_screen_that_is_gone_comes_back() {
        // Saved on the second display, which is not connected now.
        assert_eq!(fit(&s(2000.0, 0.0, 1600.0, 1000.0), &[MAIN]), Some(s(0.0, 0.0, 1512.0, 945.0)));
        assert_eq!(fit(&s(-3000.0, 5000.0, 900.0, 600.0), &[MAIN]), Some(s(0.0, 345.0, 900.0, 600.0)));
    }

    #[test]
    fn sizes_stay_between_the_minimum_and_the_screen() {
        assert_eq!(fit(&s(10.0, 10.0, 200.0, 100.0), &[MAIN]), Some(s(10.0, 10.0, MIN.0, MIN.1)));
        assert_eq!(fit(&s(10.0, 10.0, 5000.0, 3000.0), &[MAIN]), Some(s(0.0, 0.0, 1512.0, 945.0)));
        assert_eq!(fit(&s(10.0, 10.0, 1000.0, 700.0), &[]), None);
    }
}
