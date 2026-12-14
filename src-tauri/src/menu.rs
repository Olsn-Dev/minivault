//! The menu bar on macOS (src/main/menu.ts). The commands are carried out by the UI, which also
//! says which of them can be used right now; this builds the menu and passes the clicks on.

use minivault_core::Lk;
#[cfg(target_os = "macos")]
use serde_json::Map;
use serde_json::Value;
#[cfg(target_os = "macos")]
use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu};
#[cfg(target_os = "macos")]
use tauri::Wry;
use tauri::{AppHandle, Manager};

#[cfg(target_os = "macos")]
pub fn build(app: &AppHandle, lang: &str, vault: bool, enabled: &Map<String, Value>) -> tauri::Result<Menu<Wry>> {
    let none = Map::new();
    let l = |key: &str| minivault_core::i18n::t(lang, key, &none);
    let cmd = |id: &str, key: &str, acc: Option<&str>| -> tauri::Result<MenuItemKind<Wry>> {
        let on = vault && enabled.get(id) != Some(&Value::Bool(false));
        Ok(MenuItemKind::MenuItem(MenuItem::with_id(app, id, l(key), on, acc)?))
    };
    // Zooming has no ready-made item in Tauri: done here (always usable, like Electron's roles).
    let zoom = |id: &str, key: &str, acc: &str| -> tauri::Result<MenuItemKind<Wry>> { Ok(MenuItemKind::MenuItem(MenuItem::with_id(app, id, l(key), true, Some(acc))?)) };
    let sep = || -> tauri::Result<MenuItemKind<Wry>> { Ok(MenuItemKind::Predefined(PredefinedMenuItem::separator(app)?)) };
    let pre = |p: PredefinedMenuItem<Wry>| MenuItemKind::Predefined(p);
    let sub = |label: String, items: Vec<MenuItemKind<Wry>>| -> tauri::Result<Submenu<Wry>> {
        let refs: Vec<&dyn tauri::menu::IsMenuItem<Wry>> = items.iter().map(|i| i as &dyn tauri::menu::IsMenuItem<Wry>).collect();
        Submenu::with_items(app, label, true, &refs)
    };

    let app_menu = sub("MiniVault".into(), vec![
        pre(PredefinedMenuItem::about(app, Some(&l("menu.about")), None)?),
        sep()?,
        cmd("checkUpdate", "update.check", None)?,
        cmd("settings", "action.settings", Some("Cmd+,"))?,
        sep()?,
        pre(PredefinedMenuItem::services(app, Some(&l("menu.services")))?),
        sep()?,
        pre(PredefinedMenuItem::hide(app, Some(&l("menu.hide")))?),
        pre(PredefinedMenuItem::hide_others(app, Some(&l("menu.hideOthers")))?),
        pre(PredefinedMenuItem::show_all(app, Some(&l("menu.showAll")))?),
        sep()?,
        pre(PredefinedMenuItem::quit(app, Some(&l("menu.quit")))?),
    ])?;
    let file = sub(l("menu.file"), vec![
        cmd("addFiles", "action.addFiles", Some("Cmd+O"))?,
        cmd("newFolder", "action.newFolder", Some("Shift+Cmd+N"))?,
        cmd("getLatest", "action.getLatest", Some("Shift+Cmd+L"))?,
        sep()?,
        cmd("open", "action.open", Some("Cmd+Down"))?,
        cmd("showInFolder", "action.showInFinder", Some("Shift+Cmd+R"))?,
        cmd("copyLink", "action.copyLink", Some("Alt+Cmd+L"))?,
        sep()?,
        cmd("team", "action.team", None)?,
        cmd("switchVault", "common.switchVault", None)?,
        sep()?,
        pre(PredefinedMenuItem::close_window(app, Some(&l("menu.closeWindow")))?),
    ])?;
    let edit = sub(l("menu.edit"), vec![
        pre(PredefinedMenuItem::undo(app, Some(&l("menu.undo")))?),
        pre(PredefinedMenuItem::redo(app, Some(&l("menu.redo")))?),
        sep()?,
        pre(PredefinedMenuItem::cut(app, Some(&l("menu.cut")))?),
        pre(PredefinedMenuItem::copy(app, Some(&l("menu.copy")))?),
        pre(PredefinedMenuItem::paste(app, Some(&l("menu.paste")))?),
        pre(PredefinedMenuItem::select_all(app, Some(&l("menu.selectAll")))?),
        sep()?,
        cmd("find", "menu.find", Some("Cmd+F"))?,
    ])?;
    let actions = sub(l("menu.actions"), vec![
        cmd("getSelected", "action.getSelected", Some("Alt+Cmd+G"))?,
        sep()?,
        cmd("checkout", "action.checkout", Some("Shift+Cmd+O"))?,
        cmd("checkin", "action.checkin", Some("Shift+Cmd+I"))?,
        cmd("undo", "action.undo", None)?,
        cmd("snapshot", "action.snapshot", None)?,
        cmd("requestFile", "action.requestFile", None)?,
        sep()?,
        cmd("favorite", "fav.toggle", Some("Cmd+D"))?,
        cmd("comments", "action.comments", Some("Alt+Cmd+C"))?,
        cmd("history", "action.history", Some("Alt+Cmd+H"))?,
        cmd("properties", "action.properties", Some("Cmd+I"))?,
        sep()?,
        cmd("release", "action.release", None)?,
        cmd("undoRelease", "action.undoRelease", None)?,
        sep()?,
        cmd("move", "action.move", None)?,
        cmd("copy", "action.copy", None)?,
        cmd("delete", "action.delete", None)?,
        cmd("forceUnlock", "action.forceUnlock", None)?,
    ])?;
    let view = sub(l("menu.view"), vec![
        cmd("tab:files", "tab.files", Some("Cmd+1"))?,
        cmd("tab:structure", "tab.structure", Some("Cmd+2"))?,
        cmd("tab:todo", "tab.todo", Some("Cmd+3"))?,
        cmd("tab:changes", "tab.changes", Some("Cmd+4"))?,
        cmd("tab:activity", "tab.activity", Some("Cmd+5"))?,
        cmd("tab:check", "tab.check", Some("Cmd+6"))?,
        sep()?,
        zoom("zoom:reset", "menu.actualSize", "Cmd+0")?,
        zoom("zoom:in", "menu.zoomIn", "Cmd+=")?,
        zoom("zoom:out", "menu.zoomOut", "Cmd+-")?,
        sep()?,
        pre(PredefinedMenuItem::fullscreen(app, Some(&l("menu.fullScreen")))?),
    ])?;
    let window = sub(l("menu.window"), vec![
        pre(PredefinedMenuItem::minimize(app, Some(&l("menu.minimize")))?),
        pre(PredefinedMenuItem::maximize(app, Some(&l("menu.zoom")))?),
        sep()?,
        pre(PredefinedMenuItem::bring_all_to_front(app, Some(&l("menu.front")))?),
    ])?;
    let help = sub(l("menu.help"), vec![cmd("guide", "guide.title", None)?])?;
    let menu = Menu::with_items(app, &[&app_menu, &file, &edit, &actions, &view, &window, &help])?;
    window.set_as_windows_menu_for_nsapp()?;
    help.set_as_help_menu_for_nsapp()?;
    Ok(menu)
}

/// Zoom steps like Electron's (each step is 20 %).
static ZOOM_LEVEL: std::sync::Mutex<i32> = std::sync::Mutex::new(0);

/// A click in the menu: zooming is done here, everything else goes to the UI.
pub fn on_event(app: &AppHandle, id: &str) {
    let Some(win) = app.get_webview_window("main") else { return };
    let zoom = match id {
        "zoom:reset" => Some(0),
        "zoom:in" => Some(1),
        "zoom:out" => Some(-1),
        _ => None,
    };
    if let Some(step) = zoom {
        let mut level = ZOOM_LEVEL.lk();
        *level = if step == 0 { 0 } else { (*level + step).clamp(-5, 9) };
        let _ = win.set_zoom(1.2f64.powi(*level));
        return;
    }
    let _ = win.eval(format!("window.__mvMenu && window.__mvMenu({})", Value::String(id.to_string())));
}
