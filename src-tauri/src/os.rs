//! What Tauri's own API has on some operating systems only. This is the one file of the app that may hold
//! `cfg(target_os)`: everything else that differs between systems lives in `ioti-platform`, which does not
//! depend on Tauri and so cannot name these.

use tauri::RunEvent;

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
