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

use super::{Res, blocking};
use crate::AppState;

/// Scans every location first, so a file put down by hand shows up. Each row carries its opportunity days.
#[tauri::command]
pub async fn skills_list(state: State<'_, AppState>) -> Res<Vec<Entry>> {
    blocking(&state, |core| -> anyhow::Result<_> {
        skills::sync(core)?;
        let days = skills_curate::idle_days(core)?;
        let mut out = skills::entries(core.db.with(|c| skills::list(c))?);
        for e in &mut out {
            e.idle_days = days.get(&e.skill.id).copied();
        }
        Ok(out)
    })
    .await
}

/// What the curation card shows: the two thresholds and the last pass.
#[derive(serde::Serialize)]
pub struct CurationInfo {
    stale_days: i64,
    archive_days: i64,
    status: skills_curate::Status,
}

#[tauri::command]
pub async fn skills_curation(state: State<'_, AppState>) -> Res<CurationInfo> {
    blocking(&state, |core| -> anyhow::Result<_> {
        let (stale_days, archive_days) = skills_curate::thresholds(core)?;
        Ok(CurationInfo {
            stale_days,
            archive_days,
            status: skills_curate::status(core)?,
        })
    })
    .await
}

#[tauri::command]
pub async fn skills_curation_set_days(
    state: State<'_, AppState>,
    stale_days: i64,
    archive_days: i64,
) -> Res<()> {
    blocking(&state, move |core| -> anyhow::Result<_> {
        let db = &core.db;
        db.set_setting(skills_curate::STALE_DAYS_KEY, &stale_days.max(1))?;
        db.set_setting(
            skills_curate::ARCHIVE_DAYS_KEY,
            &archive_days.max(stale_days.max(1)),
        )?;
        Ok(())
    })
    .await
}

/// "Curate now", or with `dry_run` only what it would do.
#[tauri::command]
pub async fn skills_curate_now(
    state: State<'_, AppState>,
    dry_run: bool,
) -> Res<skills_curate::Report> {
    blocking(&state, move |core| skills_curate::run(core, dry_run)).await
}

/// Puts a skill that was put away back where it was.
#[tauri::command]
pub async fn skill_restore(state: State<'_, AppState>, id: i64) -> Res<()> {
    blocking(&state, move |core| -> anyhow::Result<_> {
        skills_curate::restore(core, id)?;
        Ok(())
    })
    .await
}

/// Puts back everything the last pass put away; returns what could not go back, with why.
#[tauri::command]
pub async fn skills_restore_pass(state: State<'_, AppState>) -> Res<Vec<skills_curate::Failed>> {
    blocking(&state, |core| skills_curate::restore_last(core)).await
}

/// The slash command candidates of a bot's conversation, or of a task's (`task_id`: skills only).
#[tauri::command]
pub async fn slash_commands(
    state: State<'_, AppState>,
    bot_id: i64,
    task_id: Option<i64>,
) -> Res<Vec<crate::slash::Entry>> {
    blocking(&state, move |core| -> anyhow::Result<_> {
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
    })
    .await
}

#[tauri::command]
pub async fn skill_set_disabled(state: State<'_, AppState>, id: i64, disabled: bool) -> Res<()> {
    blocking(&state, move |core| skills::set_disabled(core, id, disabled)).await
}

#[tauri::command]
pub async fn skill_set_pinned(state: State<'_, AppState>, id: i64, pinned: bool) -> Res<()> {
    blocking(&state, move |core| skills::set_pinned(core, id, pinned)).await
}

/// The lock (design-skills 7.4: never put away automatically) is set only here.
#[tauri::command]
pub async fn skill_set_locked(state: State<'_, AppState>, id: i64, locked: bool) -> Res<()> {
    blocking(&state, move |core| skills::set_locked(core, id, locked)).await
}

/// `SKILL.md` and the other files of one skill, for the opened row (not counted as a read).
#[tauri::command]
pub async fn skill_peek(state: State<'_, AppState>, id: i64) -> Res<Peek> {
    blocking(&state, move |core| skills::peek(core, id)).await
}

/// Opens one skill's directory in Finder.
#[tauri::command]
pub async fn skill_open(app: AppHandle, state: State<'_, AppState>, id: i64) -> Res<()> {
    blocking(&state, move |core| -> anyhow::Result<_> {
        let s = core
            .db
            .with(|c| skills::get(c, id))?
            .ok_or_else(|| anyhow::anyhow!("no skill #{id}"))?;
        app.opener().open_path(&s.dir, None::<&str>)?;
        Ok(())
    })
    .await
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
pub async fn skills_settings(state: State<'_, AppState>) -> Res<SkillsSettings> {
    blocking(&state, |core| -> anyhow::Result<_> {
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
    })
    .await
}

#[tauri::command]
pub async fn skills_set_external(state: State<'_, AppState>, path: String, on: bool) -> Res<()> {
    blocking(&state, move |core| {
        skills::set_external_dir(core, &path, on)
    })
    .await
}

#[tauri::command]
pub async fn skills_set_lock_new_external(state: State<'_, AppState>, on: bool) -> Res<()> {
    blocking(&state, move |core| {
        core.db.set_setting(skills::LOCK_NEW_EXTERNAL_KEY, &on)
    })
    .await
}

/// `bot_id` None = a global skill (every bot), Some = that bot's own: `<dir>/<name>/SKILL.md` with its
/// frontmatter, which the scan then checks like any other.
#[tauri::command]
pub async fn skill_create(
    state: State<'_, AppState>,
    bot_id: Option<i64>,
    name: String,
    description: String,
    body: String,
) -> Res<()> {
    blocking(&state, move |core| {
        create(core, bot_id, &name, &description, &body)
    })
    .await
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
pub async fn skill_move_to_shared(state: State<'_, AppState>, id: i64) -> Res<()> {
    blocking(&state, move |core| move_to_shared(core, id)).await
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
pub async fn skill_purge(state: State<'_, AppState>, id: i64) -> Res<()> {
    blocking(&state, move |core| skills::purge(core, id)).await
}

/// Reviews and their cost over the last 30 days.
#[tauri::command]
pub async fn skills_review_stats(state: State<'_, AppState>) -> Res<ReviewStats> {
    blocking(&state, |core| skills::review_stats(core, 30)).await
}

#[tauri::command]
pub async fn skills_project_switches(state: State<'_, AppState>) -> Res<Vec<ProjectSwitch>> {
    blocking(&state, |core| skills::project_switches(core)).await
}

#[tauri::command]
pub async fn skill_project_set_autofix(
    state: State<'_, AppState>,
    project_id: i64,
    on: bool,
) -> Res<()> {
    blocking(&state, move |core| {
        skills::set_repo_autofix(core, project_id, on)
    })
    .await
}

/// The user renames a skill (design-skills 7.8): directory, frontmatter and the places other skills name it.
#[tauri::command]
pub async fn skill_rename(state: State<'_, AppState>, id: i64, name: String) -> Res<()> {
    blocking(&state, move |core| -> anyhow::Result<_> {
        let skill = core
            .db
            .with(|c| skills::get(c, id))?
            .ok_or_else(|| anyhow::anyhow!("no skill #{id}"))?;
        skills::rename(core, &skill, &name)?;
        Ok(())
    })
    .await
}

/// Opens the global skills directory in Finder (made first if it is missing). Returns its path.
#[tauri::command]
pub async fn skills_open_global(app: AppHandle, state: State<'_, AppState>) -> Res<String> {
    blocking(&state, move |core| -> anyhow::Result<_> {
        let dir = skills::shared_dir(&core.data_dir);
        std::fs::create_dir_all(&dir)?;
        app.opener()
            .open_path(dir.to_string_lossy(), None::<&str>)?;
        Ok(dir.to_string_lossy().into_owned())
    })
    .await
}
