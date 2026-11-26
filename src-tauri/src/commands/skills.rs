//! Skills: the list with a rescan, the user's switch, new skills (global or one bot's) and moving a bot's skill to
//! the global directory.

use core_lib::skills::{self, Entry, Event, Target};
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use super::Res;
use crate::AppState;

/// Scans every location first, so a file put down by hand shows up.
#[tauri::command]
pub fn skills_list(state: State<'_, AppState>) -> Res<Vec<Entry>> {
    skills::sync(&state.core)?;
    Ok(skills::entries(state.core.db.with(|c| skills::list(c))?))
}

#[tauri::command]
pub fn skill_set_disabled(state: State<'_, AppState>, id: i64, disabled: bool) -> Res<()> {
    Ok(skills::set_disabled(&state.core, id, disabled)?)
}

/// `bot_id` None = a global skill (every bot), Some = that bot's own.
#[tauri::command]
pub fn skill_create(
    state: State<'_, AppState>,
    bot_id: Option<i64>,
    name: String,
    description: String,
    body: String,
) -> Res<()> {
    let target = bot_id.map_or(Target::Shared, Target::Bot);
    skills::create(&state.core, target, None, &name, &description, &body)?;
    Ok(())
}

#[tauri::command]
pub fn skill_move_to_shared(state: State<'_, AppState>, id: i64) -> Res<()> {
    skills::move_to_shared(&state.core, id)?;
    Ok(())
}

/// The history of writes to one skill, newest first.
#[tauri::command]
pub fn skill_events(state: State<'_, AppState>, skill_id: i64) -> Res<Vec<Event>> {
    Ok(skills::events(&state.core, skill_id)?)
}

/// Puts back what one write changed. `force` confirms that the files were changed again after that write.
#[tauri::command]
pub fn skill_event_revert(state: State<'_, AppState>, event_id: i64, force: bool) -> Res<()> {
    skills::revert(&state.core, event_id, force)?;
    Ok(())
}

/// Opens the global skills directory in Finder (made first if it is missing). Returns its path.
#[tauri::command]
pub fn skills_open_global(app: AppHandle, state: State<'_, AppState>) -> Res<String> {
    let dir = skills::shared_dir(&state.core.data_dir);
    std::fs::create_dir_all(&dir)?;
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)?;
    Ok(dir.to_string_lossy().into_owned())
}
