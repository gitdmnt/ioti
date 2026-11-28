//! Skills: the list with a rescan, the user's switches (disable, pin, lock), new skills (global or one bot's),
//! moving a bot's skill to the global directory, renaming, the external directories; curation (stale and put
//! away skills, restoring them), deleting a put away skill for good, and the settings tab's review numbers and
//! per-project switch. A new or moved skill is a plain directory the next scan finds (design-skills 4.3).

use std::path::Path;

use anyhow::{bail, ensure};

use crate::skills::{self, Entry, ExternalDir, ListSize, Peek, ProjectSwitch, ReviewStats};
use crate::skills_curate;
use serde::Serialize;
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

/// Puts back everything the last pass put away; returns what could not go back, with why.
#[tauri::command]
pub fn skills_restore_pass(state: State<'_, AppState>) -> Res<Vec<skills_curate::Failed>> {
    Ok(skills_curate::restore_last(&state.core)?)
}

/// The slash command candidates of a bot's conversation, or of a task's (`task_id`: skills only).
#[tauri::command]
pub fn slash_commands(
    state: State<'_, AppState>,
    bot_id: i64,
    task_id: Option<i64>,
) -> Res<Vec<crate::slash::Entry>> {
    let core = &state.core;
    skills::sync(core)?;
    let view = match task_id {
        Some(id) => {
            let t = crate::tasks::get(core, id)?;
            skills::View {
                bot: Some(t.bot_id),
                project: t.project_id,
            }
        }
        None => crate::bots::skill_view(bot_id),
    };
    let all = core.db.with(|c| skills::list(c))?;
    Ok(crate::slash::entries(&all, view, task_id.is_none()))
}

#[tauri::command]
pub fn skill_set_disabled(state: State<'_, AppState>, id: i64, disabled: bool) -> Res<()> {
    Ok(skills::set_disabled(&state.core, id, disabled)?)
}

#[tauri::command]
pub fn skill_set_pinned(state: State<'_, AppState>, id: i64, pinned: bool) -> Res<()> {
    Ok(skills::set_pinned(&state.core, id, pinned)?)
}

/// The lock (design-skills 7.4: never put away automatically) is set only here.
#[tauri::command]
pub fn skill_set_locked(state: State<'_, AppState>, id: i64, locked: bool) -> Res<()> {
    Ok(skills::set_locked(&state.core, id, locked)?)
}

/// `SKILL.md` and the other files of one skill, for the opened row (not counted as a read).
#[tauri::command]
pub fn skill_peek(state: State<'_, AppState>, id: i64) -> Res<Peek> {
    Ok(skills::peek(&state.core, id)?)
}

/// Opens one skill's directory in Finder.
#[tauri::command]
pub fn skill_open(app: AppHandle, state: State<'_, AppState>, id: i64) -> Res<()> {
    let s = state
        .core
        .db
        .with(|c| skills::get(c, id))?
        .ok_or_else(|| anyhow::anyhow!("no skill #{id}"))?;
    app.opener().open_path(&s.dir, None::<&str>)?;
    Ok(())
}

/// What the skills tab shows besides the rows.
#[derive(Serialize)]
pub struct SkillsSettings {
    external: Vec<ExternalDir>,
    lock_new_external: bool,
    /// Each bot's list in its prompt, against `list_budget` characters.
    sizes: Vec<ListSize>,
    list_budget: usize,
}

#[tauri::command]
pub fn skills_settings(state: State<'_, AppState>) -> Res<SkillsSettings> {
    let core = &state.core;
    Ok(SkillsSettings {
        external: skills::external_dir_choices(core)?,
        lock_new_external: skills::lock_new_external(core)?,
        sizes: skills::list_sizes(
            core,
            &crate::bots::list(core)?
                .iter()
                .map(|b| b.id)
                .collect::<Vec<_>>(),
        )?,
        list_budget: skills::LIST_BUDGET_CHARS,
    })
}

#[tauri::command]
pub fn skills_set_external(state: State<'_, AppState>, path: String, on: bool) -> Res<()> {
    Ok(skills::set_external_dir(&state.core, &path, on)?)
}

#[tauri::command]
pub fn skills_set_lock_new_external(state: State<'_, AppState>, on: bool) -> Res<()> {
    Ok(state
        .core
        .db
        .set_setting(skills::LOCK_NEW_EXTERNAL_KEY, &on)?)
}

/// `bot_id` None = a global skill (every bot), Some = that bot's own: `<dir>/<name>/SKILL.md` with its
/// frontmatter, which the scan then checks like any other.
#[tauri::command]
pub fn skill_create(
    state: State<'_, AppState>,
    bot_id: Option<i64>,
    name: String,
    description: String,
    body: String,
) -> Res<()> {
    Ok(create(&state.core, bot_id, &name, &description, &body)?)
}

fn create(
    core: &ioti_core::Core,
    bot_id: Option<i64>,
    name: &str,
    description: &str,
    body: &str,
) -> anyhow::Result<()> {
    let name = name.trim();
    ensure!(
        skills::valid_name(name),
        "a name is lowercase letters, digits and hyphens, up to 64"
    );
    let description = skills::sanitize_description(description);
    ensure!(!description.is_empty(), "a skill needs a description");
    let root = match bot_id {
        Some(id) => skills::bot_dir(&core.data_dir, id),
        None => skills::shared_dir(&core.data_dir),
    };
    let dir = root.join(name);
    ensure!(
        std::fs::symlink_metadata(&dir).is_err(),
        "{} already exists",
        dir.display()
    );
    std::fs::create_dir_all(&dir)?;
    std::fs::write(
        dir.join(skills::SKILL_FILE),
        format!(
            "---\nname: {name}\ndescription: {description}\n---\n\n{}\n",
            body.trim_end()
        ),
    )?;
    skills::sync(core)?;
    Ok(())
}

/// Moves a bot's skill to the global directory; the scan carries its row (switches, reads) to the new place.
#[tauri::command]
pub fn skill_move_to_shared(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(move_to_shared(&state.core, id)?)
}

fn move_to_shared(core: &ioti_core::Core, id: i64) -> anyhow::Result<()> {
    let s = core
        .db
        .with(|c| skills::get(c, id))?
        .ok_or_else(|| anyhow::anyhow!("no skill #{id}"))?;
    if s.kind != skills::Kind::Bot || s.state == "archived" || s.missing_at.is_some() {
        bail!("only a bot's skill on disk moves to the global directory");
    }
    let from = Path::new(&s.dir);
    ensure!(
        !std::fs::symlink_metadata(from).is_ok_and(|m| m.file_type().is_symlink()),
        "`{}` is a link; links are not moved",
        s.name
    );
    let root = skills::shared_dir(&core.data_dir);
    let to = root.join(&s.name);
    ensure!(
        std::fs::symlink_metadata(&to).is_err(),
        "{} already exists",
        to.display()
    );
    std::fs::create_dir_all(&root)?;
    std::fs::rename(from, &to)?;
    skills::sync(core)?;
    Ok(())
}

/// Deletes an archived skill for good (K9): the only place this happens.
#[tauri::command]
pub fn skill_purge(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(skills::purge(&state.core, id)?)
}

/// Reviews and their cost over the last 30 days.
#[tauri::command]
pub fn skills_review_stats(state: State<'_, AppState>) -> Res<ReviewStats> {
    Ok(skills::review_stats(&state.core, 30)?)
}

#[tauri::command]
pub fn skills_project_switches(state: State<'_, AppState>) -> Res<Vec<ProjectSwitch>> {
    Ok(skills::project_switches(&state.core)?)
}

#[tauri::command]
pub fn skill_project_set_autofix(state: State<'_, AppState>, project_id: i64, on: bool) -> Res<()> {
    Ok(skills::set_repo_autofix(&state.core, project_id, on)?)
}

/// The user renames a skill (design-skills 7.8): directory, frontmatter and the places other skills name it.
#[tauri::command]
pub fn skill_rename(state: State<'_, AppState>, id: i64, name: String) -> Res<()> {
    let core = &state.core;
    let skill = core
        .db
        .with(|c| skills::get(c, id))?
        .ok_or_else(|| anyhow::anyhow!("no skill #{id}"))?;
    skills::rename(core, &skill, &name)?;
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
