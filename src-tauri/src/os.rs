//! What Tauri's own API has on some operating systems only. This is the one file of the app that may hold
//! `cfg(target_os)`: everything else that differs between systems lives in `ioti-platform`, which does not
//! depend on Tauri and so cannot name these.

use tauri::{AppHandle, RunEvent};

#[cfg(target_os = "macos")]
mod macos_notification;

/// Whether `event` asks to show the main window again: a click on the Dock icon of the running app, which only
/// macOS sends (`RunEvent::Reopen` does not exist elsewhere). On the other systems the tray icon brings the
/// window back (`shell::setup_tray`).
#[cfg(target_os = "macos")]
pub fn asks_to_reopen(event: &RunEvent) -> bool {
    matches!(event, RunEvent::Reopen { .. })
}

#[cfg(not(target_os = "macos"))]
pub fn asks_to_reopen(_event: &RunEvent) -> bool {
    false
}

/// Shows an OS notification of `title` and `body`, with the system's usual sound when `sound`; a click on it
/// opens `link` ([`crate::shell::open_link`]) once [`setup_notification_clicks`] ran. On macOS it goes straight
/// to the Notification Center (`macos_notification` says why), elsewhere through the notification plugin.
#[cfg(target_os = "macos")]
pub fn show_notification(
    app: &AppHandle,
    title: &str,
    body: &str,
    link: Option<&str>,
    sound: bool,
) -> Result<(), String> {
    macos_notification::show(app, title, body, link, sound)
}

#[cfg(not(target_os = "macos"))]
pub fn show_notification(
    app: &AppHandle,
    title: &str,
    body: &str,
    link: Option<&str>,
    sound: bool,
) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    let mut builder = app.notification().builder().title(title).body(body);
    if sound {
        builder = builder.sound(ioti_platform::notification::default_sound());
    }
    if let Some(link) = link {
        builder = builder.extra(LINK, link);
    }
    builder.show().map_err(|e| e.to_string())
}

/// The key of a notification's deep link in its `extra` data.
#[cfg(not(target_os = "macos"))]
const LINK: &str = "link";

/// A click on an OS notification opens its deep link (a bot's reply opens that conversation). Called once, on
/// the main thread, at start.
#[cfg(target_os = "macos")]
pub fn setup_notification_clicks(app: &AppHandle) {
    macos_notification::setup(app);
}

#[cfg(not(target_os = "macos"))]
pub fn setup_notification_clicks(app: &AppHandle) {
    use tauri_plugin_notification::NotificationExt;
    let handle = app.clone();
    let _ = app.notification().on_action(move |a| {
        let link = a
            .notification()
            .and_then(|n| n.extra().get(LINK))
            .and_then(|l| l.as_str());
        if let ("tap", Some(link)) = (a.action_id(), link) {
            crate::shell::open_link(&handle, link);
        }
    });
}
