//! Skills: the list with a rescan, the user's switch, new skills (global or one bot's) and moving a bot's skill to
//! the global directory; curation (stale and put away skills, restoring them).

use core_lib::skills::{self, Entry, Event, Target};
use core_lib::skills_curate;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use super::Res;
use crate::AppState;

/// Scans every location first, so a file put down by hand shows up. Each row carries its opportunity days.
#[tauri::command]
pub fn skills_list(state: State<'_, AppState>) -> Res<Vec<Entry>> {
    skills::sync(&state.core)?;
    let days = skills_curate::idle_days(&state.core)?;
    let mut out = skills::entries(state.core.db.with(|c| skills::list(c))?);
    for e in &mut out {
        e.idle_days = days.get(&e.skill.id).copied();
    }
    Ok(out)
}

/// What the curation card shows: the two thresholds and the last pass.
#[derive(serde::Serialize)]
pub struct CurationInfo {
    stale_days: i64,
    archive_days: i64,
    status: skills_curate::Status,
}

#[tauri::command]
pub fn skills_curation(state: State<'_, AppState>) -> Res<CurationInfo> {
    let (stale_days, archive_days) = skills_curate::thresholds(&state.core)?;
    Ok(CurationInfo {
        stale_days,
        archive_days,
        status: skills_curate::status(&state.core)?,
    })
}

#[tauri::command]
pub fn skills_curation_set_days(
    state: State<'_, AppState>,
    stale_days: i64,
    archive_days: i64,
) -> Res<()> {
    let db = &state.core.db;
    db.set_setting(skills_curate::STALE_DAYS_KEY, &stale_days.max(1))?;
    db.set_setting(
        skills_curate::ARCHIVE_DAYS_KEY,
        &archive_days.max(stale_days.max(1)),
    )?;
    Ok(())
}

/// "Curate now", or with `dry_run` only what it would do.
#[tauri::command]
pub fn skills_curate_now(state: State<'_, AppState>, dry_run: bool) -> Res<skills_curate::Report> {
    Ok(skills_curate::run(&state.core, dry_run)?)
}

/// Puts a skill that was put away back where it was.
#[tauri::command]
pub fn skill_restore(state: State<'_, AppState>, id: i64) -> Res<()> {
    skills_curate::restore(&state.core, id)?;
    Ok(())
}

/// Puts back everything one pass put away; returns what could not go back, with why.
#[tauri::command]
pub fn skills_restore_pass(
    state: State<'_, AppState>,
    group_id: String,
) -> Res<Vec<skills_curate::Failed>> {
    Ok(skills_curate::restore_group(&state.core, &group_id)?)
}

/// The slash command candidates of a bot's conversation, or of a task's (`task_id`: skills only).
#[tauri::command]
pub fn slash_commands(
    state: State<'_, AppState>,
    bot_id: i64,
    task_id: Option<i64>,
) -> Res<Vec<core_lib::slash::Entry>> {
    let core = &state.core;
    skills::sync(core)?;
    let view = match task_id {
        Some(id) => {
            let t = core_lib::tasks::get(core, id)?;
            skills::View {
                bot: Some(t.bot_id),
                project: t.project_id,
            }
        }
        None => core_lib::bots::skill_view(bot_id),
    };
    let all = core.db.with(|c| skills::list(c))?;
    Ok(core_lib::slash::entries(&all, view, task_id.is_none()))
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
