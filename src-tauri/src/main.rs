// MiniVault v2: the unchanged 1.x UI (src/renderer) in Tauri 2, with the core in Rust
// (core/, minivault-core). This file is only the window side, like src/main/main.ts's window
// code: the bridge for the UI, opening URLs, the clipboard and the theme.
//
// Development builds are "MiniVault v2 dev" with a settings folder of their own (see
// core/src/paths.rs): they never use the installed MiniVault's folder or its sign-in.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use minivault_core::Lk;
use minivault_core::api::{App, Host, PORTED};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

mod instance;
mod menu;
mod window_state;

const BRIDGE: &str = include_str!("bridge.js");
const METHODS: &str = include_str!("api-methods.json");

/// What the core needs from the operating system.
struct TauriHost {
    handle: Mutex<Option<tauri::AppHandle>>,
}

impl TauriHost {
    /// A file dialog attached to the main window.
    fn dialog(&self) -> Option<tauri_plugin_dialog::FileDialogBuilder<tauri::Wry>> {
        use tauri_plugin_dialog::DialogExt;
        let handle = self.handle.lk().clone()?;
        let d = handle.dialog().file();
        Some(match handle.get_webview_window("main") {
            Some(w) => d.set_parent(&w),
            None => d,
        })
    }
}

fn quiet(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}

impl Host for TauriHost {
    fn open_url(&self, url: &str) {
        // Only secure web pages (shell.openExternal in 1.x is called with GitHub URLs only).
        if !url.starts_with("https://") {
            return;
        }
        #[cfg(target_os = "macos")]
        let r = quiet(Command::new("open").arg(url)).spawn();
        #[cfg(windows)]
        let r = quiet(Command::new("rundll32").args(["url.dll,FileProtocolHandler", url])).spawn();
        #[cfg(not(any(target_os = "macos", windows)))]
        let r = Command::new("xdg-open").arg(url).spawn();
        if let Err(e) = r {
            eprintln!("could not open {url}: {e}");
        }
    }

    fn copy_text(&self, text: &str) {
        #[cfg(target_os = "macos")]
        let program = "pbcopy";
        #[cfg(windows)]
        let program = "clip";
        #[cfg(not(any(target_os = "macos", windows)))]
        let program = "xclip";
        let child = quiet(&mut Command::new(program)).stdin(Stdio::piped()).spawn();
        if let Ok(mut child) = child {
            if let Some(mut stdin) = child.stdin.take() {
                use std::io::Write;
                let _ = stdin.write_all(text.as_bytes());
            }
            let _ = child.wait();
        }
    }

    fn set_theme(&self, theme: &str) {
        let Some(handle) = self.handle.lk().clone() else { return };
        let Some(win) = handle.get_webview_window("main") else { return };
        let _ = win.set_theme(match theme {
            "light" => Some(tauri::Theme::Light),
            "dark" => Some(tauri::Theme::Dark),
            _ => None,
        });
        caption_colour(&win);
    }

    // Dialogs: called from the IPC worker thread (never the main thread, that would deadlock);
    // the plugin shows them on the main thread, attached to the window.
    fn choose_folder(&self, default: Option<&Path>) -> Option<PathBuf> {
        let mut d = self.dialog()?;
        if let Some(dir) = default {
            d = d.set_directory(dir);
        }
        d.set_can_create_directories(true).blocking_pick_folder()?.into_path().ok()
    }

    fn choose_files(&self) -> Vec<PathBuf> {
        let Some(d) = self.dialog() else { return vec![] };
        d.blocking_pick_files().unwrap_or_default().into_iter().filter_map(|f| f.into_path().ok()).collect()
    }

    fn save_file(&self, default: &Path, csv: bool) -> Option<PathBuf> {
        let mut d = self.dialog()?;
        if let Some(dir) = default.parent() {
            d = d.set_directory(dir);
        }
        if let Some(name) = default.file_name() {
            d = d.set_file_name(name.to_string_lossy());
        }
        if csv {
            d = d.add_filter("CSV", &["csv"]);
        }
        d.blocking_save_file()?.into_path().ok()
    }

    fn open_path(&self, p: &Path) -> Result<(), String> {
        if !p.exists() {
            return Err(format!("{} does not exist", p.display()));
        }
        #[cfg(target_os = "macos")]
        let r = quiet(Command::new("open").arg(p)).status();
        #[cfg(windows)]
        let r = quiet(Command::new("rundll32").arg("url.dll,FileProtocolHandler").arg(p)).status();
        #[cfg(not(any(target_os = "macos", windows)))]
        let r = Command::new("xdg-open").arg(p).status();
        match r {
            Ok(s) if s.success() => Ok(()),
            Ok(s) => Err(format!("could not open the file ({s})")),
            Err(e) => Err(e.to_string()),
        }
    }

    fn show_in_folder(&self, p: &Path) {
        #[cfg(target_os = "macos")]
        let r = quiet(Command::new("open").arg("-R").arg(p)).spawn();
        #[cfg(windows)]
        let r = quiet(Command::new("explorer").arg(format!("/select,{}", p.display()))).spawn();
        #[cfg(not(any(target_os = "macos", windows)))]
        let r = Command::new("xdg-open").arg(p.parent().unwrap_or(p)).spawn();
        if let Err(e) = r {
            eprintln!("could not show {}: {e}", p.display());
        }
    }

    fn focus_window(&self) {
        let Some(handle) = self.handle.lk().clone() else { return };
        let Some(win) = handle.get_webview_window("main") else { return };
        if win.is_minimized().unwrap_or(false) {
            let _ = win.unminimize();
        }
        let _ = win.show();
        let _ = win.set_focus();
    }

    fn set_menu(&self, lang: &str, vault: bool, enabled: &serde_json::Map<String, Value>) {
        #[cfg(target_os = "macos")]
        if let Some(handle) = self.handle.lk().clone() {
            let (lang, enabled) = (lang.to_string(), enabled.clone());
            let h = handle.clone();
            // Menus are built on the main thread.
            let _ = handle.run_on_main_thread(move || match menu::build(&h, &lang, vault, &enabled) {
                Ok(m) => {
                    let _ = h.set_menu(m);
                }
                Err(e) => eprintln!("could not build the menu: {e}"),
            });
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (lang, vault, enabled);
    }

    fn quit(&self) {
        let Some(handle) = self.handle.lk().clone() else { return };
        // Give the UI a moment to show "restarting"; the update script takes over.
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(600));
            handle.exit(0);
        });
    }
}

/// A link from another start or from macOS: remember it for the UI (takeLink), tell the UI, and
/// show the window ('second-instance' in main.ts).
/// Windows 11 (wish 15): the system title bar takes the app's background colour (--bg in
/// styles.css), light or dark as the window is, so the window reads as one piece while Windows'
/// own buttons and snap layouts stay. Windows 10 ignores it and keeps its own bar.
#[cfg(windows)]
fn caption_colour(win: &tauri::WebviewWindow) {
    use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR};
    let Ok(hwnd) = win.hwnd() else { return };
    let dark = matches!(win.theme(), Ok(tauri::Theme::Dark));
    // COLORREF is 0x00BBGGRR.
    let (bar, text): (u32, u32) = if dark { (0x0018_1616, 0x00ee_eeee) } else { (0x00f5_f3f3, 0x0020_1d1d) };
    unsafe {
        let h = hwnd.0 as _;
        DwmSetWindowAttribute(h, DWMWA_CAPTION_COLOR as u32, (&bar as *const u32).cast(), 4);
        DwmSetWindowAttribute(h, DWMWA_TEXT_COLOR as u32, (&text as *const u32).cast(), 4);
    }
}
#[cfg(not(windows))]
fn caption_colour(_win: &tauri::WebviewWindow) {}

/// `%XX` in a URL path back to bytes (UTF-8); a broken escape is kept as it is.
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if let Some(h) = s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(h);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn deliver_link(handle: &tauri::AppHandle, core: &App, link: Option<&str>) {
    let Some(win) = handle.get_webview_window("main") else { return };
    if link.is_some_and(|l| core.handle_link(l)) {
        let _ = win.eval("window.__mvLink && window.__mvLink()");
    }
    if win.is_minimized().unwrap_or(false) {
        let _ = win.unminimize();
    }
    let _ = win.show();
    let _ = win.set_focus();
}

/// minivault:// opens this app (app.setAsDefaultProtocolClient on Windows): HKCU, no admin.
#[cfg(windows)]
fn register_link_scheme() {
    let Ok(exe) = std::env::current_exe() else { return };
    let key = r"HKCU\Software\Classes\minivault";
    let command = format!("\"{}\" \"%1\"", exe.display());
    for args in [
        vec!["add", key, "/ve", "/d", "URL:minivault", "/f"],
        vec!["add", key, "/v", "URL Protocol", "/d", "", "/f"],
        vec!["add", &format!(r"{key}\shell\open\command"), "/ve", "/d", &command, "/f"],
    ] {
        if let Err(e) = quiet(Command::new("reg").args(&args)).stdout(Stdio::null()).stderr(Stdio::null()).status() {
            eprintln!("could not register minivault:// links: {e}");
            return;
        }
    }
}

/// The one IPC entry point: the bridge sends every ported API method here. Runs off the main thread.
#[tauri::command]
async fn mv(app: tauri::State<'_, Arc<App>>, method: String, args: Vec<Value>) -> Result<Value, String> {
    let app = app.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let t = std::time::Instant::now();
        // A bug in one call answers that call with an error; the app and the other calls go on.
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| app.call(&method, &args))).unwrap_or_else(|p| {
            let what = p.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| p.downcast_ref::<String>().cloned()).unwrap_or_default();
            eprintln!("[v2] {method} failed unexpectedly: {what}");
            serde_json::json!({ "ok": false, "error": { "key": "err.unexpected", "params": { "details": what } } })
        });
        if std::env::var_os("MINIVAULT_V2_TRACE").is_some() {
            let outcome = match r.get("ok") {
                Some(Value::Bool(false)) => format!("error {}", r["error"]["key"]),
                _ => "ok".into(),
            };
            println!("[v2] {method}: {outcome} ({} ms)", t.elapsed().as_millis());
        }
        r
    })
    .await
    .map_err(|e| e.to_string())
}

/// A system notification from the UI's `new Notification(title, { body })` (bridge.js). The
/// first one makes macOS ask whether MiniVault may show notifications; the user answers that.
/// Clicking one does not open the file yet: that needs the installed app (phase 7).
#[tauri::command]
fn v2_notify(app: tauri::AppHandle, title: String, body: String) {
    use tauri_plugin_notification::NotificationExt;
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        eprintln!("could not show a notification: {e}");
    }
}

#[tauri::command]
fn v2_log(line: String) {
    println!("[v2] {line}");
}

fn main() {
    // Git LFS starts MiniVault itself as the Google Drive transfer agent (see drive.rs): talk
    // the transfer protocol on stdin/stdout and never open a window.
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--drive-agent") {
        std::process::exit(minivault_core::drive_agent::main_with_args(&args));
    }
    let app_data = minivault_core::paths::app_data_dir();
    let user_data = match minivault_core::paths::user_data_dir(std::env::var("MINIVAULT_USER_DATA").ok().as_deref(), &app_data) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };
    println!("[v2] settings folder: {}", user_data.display());
    // One MiniVault at a time: a second start hands its link (if any) to the running one.
    let start_link = args.iter().find(|a| a.starts_with("minivault://")).cloned();
    let listener = match instance::claim(&user_data, start_link.as_deref()) {
        instance::Claim::Handed => return,
        instance::Claim::First(l) => l,
    };
    // The real app (1.x's identity) answers minivault:// links; development builds never do,
    // so links keep going to the installed MiniVault.
    #[cfg(windows)]
    if minivault_core::REAL_ID {
        register_link_scheme();
    }
    let instance_dir = user_data.clone();
    let window_dir = user_data.clone();
    // The window's saved choices from 1.x (local-data.json), put in before the window's own code.
    let local_data = minivault_core::local_data::import_script(&user_data);
    let host = Arc::new(TauriHost { handle: Mutex::new(None) });
    struct Shared(Arc<TauriHost>);
    impl Host for Shared {
        fn open_url(&self, url: &str) {
            self.0.open_url(url)
        }
        fn copy_text(&self, text: &str) {
            self.0.copy_text(text)
        }
        fn set_theme(&self, theme: &str) {
            self.0.set_theme(theme)
        }
        fn quit(&self) {
            self.0.quit()
        }
        fn focus_window(&self) {
            self.0.focus_window()
        }
        fn set_menu(&self, lang: &str, vault: bool, enabled: &serde_json::Map<String, Value>) {
            self.0.set_menu(lang, vault, enabled)
        }
        fn choose_folder(&self, d: Option<&Path>) -> Option<PathBuf> {
            self.0.choose_folder(d)
        }
        fn choose_files(&self) -> Vec<PathBuf> {
            self.0.choose_files()
        }
        fn save_file(&self, d: &Path, csv: bool) -> Option<PathBuf> {
            self.0.save_file(d, csv)
        }
        fn open_path(&self, p: &Path) -> Result<(), String> {
            self.0.open_path(p)
        }
        fn show_in_folder(&self, p: &Path) {
            self.0.show_in_folder(p)
        }
    }
    // The version from the Tauri config: 2.0.0-beta.1 in the real build (tauri.release.conf.json),
    // which is what the updater compares and what the release files are named after.
    let context = tauri::generate_context!();
    let version = context.package_info().version.to_string();
    println!("[v2] version: {version}");
    let core = Arc::new(App::new(
        minivault_core::api::endpoints_from_env(),
        user_data,
        &version,
        Box::new(Shared(host.clone())),
    ));

    // A minivault:// link MiniVault was started with (the UI takes it with takeLink). Only the real
    // build registers the minivault: scheme, so links clicked elsewhere keep going to the installed
    // MiniVault while a development build runs.
    if let Some(link) = &start_link {
        core.handle_link(link);
    }

    // Renew the token every 5 minutes, like the setInterval in main.ts.
    {
        let core = core.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(5 * 60));
            core.ensure_fresh_token();
        });
    }

    // Tell the team this person is online every 2 minutes (startPresence in main.ts), and share
    // file summaries a little after opening, check-in and release (shareSummariesSoon).
    {
        let core = core.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(5));
            core.tick();
        });
    }
    // Away when the computer is idle or locked (checkAway in main.ts, every 30 seconds).
    {
        let core = core.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(30));
            core.check_away();
        });
    }

    // Later, so a just-finished installer has quit and its file is no longer in use (cleanUpdates).
    {
        let core = core.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(60));
            core.clean_updates();
        });
    }

    let on_exit = core.clone();
    let mut listener = listener;
    let ported = serde_json::to_string(PORTED).unwrap_or_else(|_| "[]".into());
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .on_menu_event(|app, event| menu::on_event(app, event.id().as_ref()))
        .manage(core.clone())
        // PDF preview: mvfile://localhost/<path> (macOS) or http://mvfile.localhost/<path>
        // (Windows) streams the file's bytes, read on a thread of its own.
        .register_asynchronous_uri_scheme_protocol("mvfile", {
            let core = core.clone();
            move |_ctx, request, responder| {
                let core = core.clone();
                let path = percent_decode(request.uri().path().trim_start_matches('/'));
                std::thread::spawn(move || {
                    let response = match core.pdf_bytes(&path) {
                        Some(bytes) => tauri::http::Response::builder()
                            .header("Content-Type", "application/pdf")
                            .header("Cache-Control", "no-store")
                            .body(bytes),
                        None => tauri::http::Response::builder().status(404).body(Vec::new()),
                    };
                    responder.respond(response.unwrap_or_else(|_| tauri::http::Response::new(Vec::new())));
                });
            }
        })
        .invoke_handler(tauri::generate_handler![mv, v2_log, v2_notify])
        .setup(move |app| {
            // Same size as the Electron window (main.ts) the first time; then as it was left (wish 7).
            let screens = window_state::screens(&app.available_monitors().unwrap_or_default());
            let saved = window_state::read(&window_dir).and_then(|s| window_state::fit(&s, &screens));
            let (w, h) = saved.as_ref().map_or(window_state::DEFAULT, |s| (s.width, s.height));
            let mut b = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("MiniVault")
                .inner_size(w, h)
                .min_inner_size(window_state::MIN.0, window_state::MIN.1)
                .initialization_script(&format!("{local_data}const METHODS = {METHODS};\nconst RUST = {ported};\n{BRIDGE}"));
            // macOS (wish 15): no grey title bar. The app's background reaches the top edge and the
            // window buttons sit inside the sidebar's top corner; bridge.js adds the drag strip.
            #[cfg(target_os = "macos")]
            {
                b = b
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true)
                    .traffic_light_position(tauri::LogicalPosition::new(20.0, 28.0));
            }
            b = match &saved {
                Some(s) => b.position(s.x, s.y).maximized(s.maximized),
                None => b.center(),
            };
            let window = b.build()?;
            let dir = window_dir.clone();
            let win = window.clone();
            window.on_window_event(move |e| {
                if matches!(e, tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_)) {
                    window_state::save(&dir, &win);
                }
                // The system's light or dark changed while the app follows it.
                if matches!(e, tauri::WindowEvent::ThemeChanged(_)) {
                    caption_colour(&win);
                }
            });
            *host.handle.lk() = Some(app.handle().clone());
            if let Some(listener) = listener.take() {
                let (handle, core) = (app.handle().clone(), core.clone());
                instance::serve(listener, move |link| deliver_link(&handle, &core, link.as_deref()));
            }
            host.set_theme(&core.settings().theme);
            core.refresh_menu();
            Ok(())
        })
        .build(context)
        .expect("error while running MiniVault v2")
        .run(move |handle, event| match event {
            // When MiniVault closes: tell the team (leavePresence in main.ts).
            tauri::RunEvent::Exit => {
                let _ = handle;
                on_exit.leave_presence();
                instance::release(&instance_dir);
            }
            // macOS sends clicked minivault:// links as an event ('open-url' in main.ts).
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } => {
                for url in urls.iter().filter(|u| u.scheme() == "minivault") {
                    deliver_link(handle, &on_exit, Some(url.as_str()));
                }
            }
            _ => {}
        });
}
