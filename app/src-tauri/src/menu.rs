//! The macOS menu: the app menu (About, Settings… ⌘,, Check for Updates…,
//! Welcome…, Flashing Lights Warning…, Credits, Hide, Hide Others, Quit) and the
//! usual Edit and Window menus, so copy, paste and fullscreen keep working. The
//! five custom items emit an event to the page.

use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{App, Emitter, Manager, Runtime};

/// Settings…, in the standard spot after About, with macOS's own ⌘, : its id
/// and the event it emits (the page opens its Settings sheet), its text, its key.
pub const SETTINGS: (&str, &str, &str) = ("menu-settings", "Settings…", "CmdOrCtrl+,");

/// The other custom items' ids, each the name of the event it emits. `flash-warning`
/// shows the first run's photosensitivity warning again (#100).
pub const ITEMS: [(&str, &str); 4] = [("update-check", "Check for Updates…"), ("welcome", "Welcome…"), ("flash-warning", "Flashing Lights Warning…"), ("credits", "Credits")];

/// The event a menu item emits, if it is one of ours.
pub fn event_for(id: &str) -> Option<&'static str> {
    if id == SETTINGS.0 {
        return Some(SETTINGS.0);
    }
    ITEMS.iter().find(|(event, _)| *event == id).map(|(event, _)| *event)
}

/// Sets the app's menu and sends our items' events to the page.
pub fn install<R: Runtime>(app: &App<R>) -> tauri::Result<()> {
    let h = app.handle();
    let settings = MenuItem::with_id(h, SETTINGS.0, SETTINGS.1, true, Some(SETTINGS.2))?;
    let [_updates, welcome, warning, credits] = ITEMS.map(|(id, text)| MenuItem::with_id(h, id, text, true, None::<&str>));
    let app_menu = Submenu::with_items(
        h,
        crate::bandroom::NAME,
        true,
        &[
            &PredefinedMenuItem::about(h, None, Some(AboutMetadata::default()))?,
            &PredefinedMenuItem::separator(h)?,
            &settings,
            &PredefinedMenuItem::separator(h)?,
            &welcome?,
            &warning?,
            &credits?,
            &PredefinedMenuItem::separator(h)?,
            &PredefinedMenuItem::hide(h, None)?,
            &PredefinedMenuItem::hide_others(h, None)?,
            &PredefinedMenuItem::show_all(h, None)?,
            &PredefinedMenuItem::separator(h)?,
            &PredefinedMenuItem::quit(h, None)?,
        ],
    )?;
    let edit = Submenu::with_items(
        h,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(h, None)?,
            &PredefinedMenuItem::redo(h, None)?,
            &PredefinedMenuItem::separator(h)?,
            &PredefinedMenuItem::cut(h, None)?,
            &PredefinedMenuItem::copy(h, None)?,
            &PredefinedMenuItem::paste(h, None)?,
            &PredefinedMenuItem::select_all(h, None)?,
        ],
    )?;
    let workshop = MenuItem::with_id(h, "workshop-window", crate::bandroom::NAME, true, None::<&str>)?;
    let effects = MenuItem::with_id(h, "effects-window", "Visual Flow Controls", true, None::<&str>)?;
    let window = Submenu::with_items(
        h,
        "Window",
        true,
        &[
            &workshop,
            &effects,
            &PredefinedMenuItem::separator(h)?,
            &PredefinedMenuItem::minimize(h, None)?,
            &PredefinedMenuItem::maximize(h, None)?,
            &PredefinedMenuItem::fullscreen(h, None)?,
            &PredefinedMenuItem::close_window(h, None)?,
        ],
    )?;
    app.set_menu(Menu::with_items(h, &[&app_menu, &edit, &window])?)?;
    app.on_menu_event(|app, event| {
        let id = event.id().as_ref();
        let target = match id {
            "workshop-window" => Some(crate::bandroom::LABEL),
            "effects-window" => Some("main"),
            _ => None,
        };
        if let Some(label) = target {
            if let Some(window) = app.get_webview_window(label) {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        } else if let Some(name) = event_for(id) {
            let _ = app.emit(name, ());
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn items_map_to_their_events() {
        assert_eq!(ITEMS.map(|(_, text)| text), ["Check for Updates…", "Welcome…", "Flashing Lights Warning…", "Credits"]);
        assert_eq!(event_for("update-check"), Some("update-check"));
        assert_eq!(event_for("welcome"), Some("welcome"));
        assert_eq!(event_for("flash-warning"), Some("flash-warning"));
        assert_eq!(event_for("credits"), Some("credits"));
        assert_eq!(event_for("quit"), None);
    }

    #[test]
    fn settings_is_command_comma_and_emits_its_event() {
        assert_eq!(SETTINGS, ("menu-settings", "Settings…", "CmdOrCtrl+,"));
        assert_eq!(event_for("menu-settings"), Some("menu-settings"));
    }
}
