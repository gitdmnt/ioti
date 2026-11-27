//! Bots, threads, memory and routines.

use core_lib::bots::{self, Bot, BotInput};
use core_lib::memory::{self, Memory, Scope};
use core_lib::persona;
use core_lib::routines::{self, Routine, RoutineInput};
use core_lib::thread::{self, EventRow};
use tauri::State;

use super::Res;
use crate::AppState;

#[tauri::command]
pub fn bots_list(state: State<'_, AppState>) -> Res<Vec<Bot>> {
    Ok(bots::list(&state.core)?)
}

#[tauri::command]
pub fn bots_reorder(state: State<'_, AppState>, ids: Vec<i64>) -> Res<()> {
    Ok(bots::reorder(&state.core, &ids)?)
}

#[tauri::command]
pub fn bot_get(state: State<'_, AppState>, id: i64) -> Res<Bot> {
    Ok(bots::get(&state.core, id)?)
}

/// Async so the icon drawing (`bot_icon::on_created`) can spawn on the runtime.
#[tauri::command]
pub async fn bot_create(state: State<'_, AppState>, input: BotInput) -> Res<Bot> {
    let bot = bots::create(&state.core, &input)?;
    core_lib::bot_icon::on_created(&state.core, &bot);
    Ok(bot)
}

#[tauri::command]
pub fn bot_update(state: State<'_, AppState>, id: i64, input: BotInput) -> Res<Bot> {
    let bot = bots::update(&state.core, id, &input)?;
    core_lib::discord::bot_updated(&state.core, id);
    Ok(bot)
}

#[derive(Default, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BotPatch {
    name: Option<String>,
    title: Option<String>,
    avatar: Option<String>,
    role_prompt: Option<String>,
    model: Option<String>,
    tools: Option<Vec<String>>,
    tools_tasks_only: Option<bool>,
    model_roles: Option<core_lib::roles::Roles>,
}

fn apply_bot_patch(db: &core_lib::db::Db, id: i64, patch: BotPatch) -> anyhow::Result<()> {
    db.with(|c| {
        let (name, title, avatar, role_prompt, model, tools, tools_tasks_only, roles): (String, String, String, String, String, String, bool, Option<String>) = c.query_row(
            "SELECT name, title, avatar, role_prompt, model, tools, tools_tasks_only, model_roles FROM bots WHERE id = ?1", [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)),
        )?;
        let name = patch.name.unwrap_or(name);
        anyhow::ensure!(!name.trim().is_empty(), "bot name is empty");
        let model = patch.model.unwrap_or(model);
        let roles = patch.model_roles.unwrap_or_else(|| core_lib::roles::decode(roles.as_deref()));
        let (roles, model) = core_lib::roles::normalize(&roles, model.trim())?;
        anyhow::ensure!(model.contains('/'), "model must be `provider/id`, got `{model}`");
        let known = core_lib::tools::names();
        let tools: Vec<String> = match patch.tools {
            Some(tools) => tools,
            None => serde_json::from_str::<Vec<String>>(&tools).unwrap_or_default().into_iter().filter(|tool| known.contains(tool)).collect(),
        };
        if let Some(bad) = tools.iter().find(|tool| !known.contains(tool)) {
            anyhow::bail!("unknown tool `{bad}`; valid: {}", known.join(", "));
        }
        c.execute(
            "UPDATE bots SET name = ?1, title = ?2, avatar = ?3, role_prompt = ?4, model = ?5, tools = ?6, tools_tasks_only = ?7, model_roles = ?8 WHERE id = ?9",
            (name.trim(), patch.title.unwrap_or(title), patch.avatar.unwrap_or(avatar), patch.role_prompt.unwrap_or(role_prompt), model, serde_json::to_string(&tools)?, patch.tools_tasks_only.unwrap_or(tools_tasks_only), serde_json::to_string(&roles)?, id),
        )?;
        Ok(())
    })
}

#[tauri::command]
pub fn bot_patch(state: State<'_, AppState>, id: i64, patch: BotPatch) -> Res<Bot> {
    apply_bot_patch(&state.core.db, id, patch)?;
    let bot = bots::get(&state.core, id)?;
    core_lib::discord::bot_updated(&state.core, id);
    Ok(bot)
}

/// Draws the bot's icon again: the same creature, or `new_subject` a newly drawn one.
#[tauri::command]
pub async fn bot_icon_redraw(state: State<'_, AppState>, id: i64, new_subject: bool) -> Res<Bot> {
    Ok(core_lib::bot_icon::redraw(&state.core, id, new_subject).await?)
}

#[tauri::command]
pub fn bot_delete(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(bots::delete(&state.core, id)?)
}

/// A message, or a built-in slash command (`/compact`): then resolves when it is done, with what it did.
/// `mode`: whether a message interrupts the running turn or waits for it (`bots::SendMode`); a built-in command
/// runs at once either way.
#[tauri::command]
pub async fn bot_send(
    state: State<'_, AppState>,
    id: i64,
    text: String,
    mode: bots::SendMode,
) -> Res<Option<core_lib::slash::Done>> {
    if mode == bots::SendMode::Queue && core_lib::slash::builtin(&text).is_none() {
        bots::queue_user_message(&state.core, id, text)?;
        return Ok(None);
    }
    Ok(core_lib::slash::submit(&state.core, id, text).await?)
}

/// Stops the running turn and takes back the queued messages, as omp's Esc does: their typed texts, oldest
/// first, go back in the box.
#[tauri::command]
pub fn bot_cancel(state: State<'_, AppState>, id: i64) -> Res<Vec<String>> {
    let texts = bots::unqueue(&state.core, id, None)?;
    bots::cancel(&state.core, id);
    Ok(texts)
}

/// The messages queued for the bot (Cmd+Enter while it works), oldest first.
#[tauri::command]
pub fn bot_queued(state: State<'_, AppState>, id: i64) -> Res<Vec<bots::Queued>> {
    Ok(bots::queued(&state.core, id)?)
}

/// Takes one queued message back before its turn: its typed text, or `None` when its turn already started.
#[tauri::command]
pub fn bot_unqueue(state: State<'_, AppState>, id: i64, queued_id: i64) -> Res<Option<String>> {
    Ok(bots::unqueue(&state.core, id, Some(queued_id))?.pop())
}

/// The UI shows this bot's conversation (`None`: another view); it is read while the window is focused.
#[tauri::command]
pub fn bot_open(state: State<'_, AppState>, id: Option<i64>) -> Res<()> {
    Ok(core_lib::unread::set_open(&state.core, id)?)
}

#[tauri::command]
pub async fn bot_prewarm(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(bots::prewarm(&state.core, id).await?)
}

/// Consolidates the bot's memory now; waits for the running turn and its memory work first.
#[tauri::command]
pub async fn memory_consolidate(
    state: State<'_, AppState>,
    bot_id: i64,
) -> Res<core_lib::consolidate::Report> {
    Ok(bots::consolidate(&state.core, bot_id).await?)
}

/// Selectable built-in tool names (Bot.tools empty = all).
#[tauri::command]
pub fn tool_names() -> Vec<String> {
    core_lib::tools::names()
}

/// Newest `limit` events with id < `before_id`, ascending.
#[tauri::command]
pub fn thread_events(
    state: State<'_, AppState>,
    thread_id: i64,
    before_id: Option<i64>,
    limit: Option<usize>,
) -> Res<Vec<EventRow>> {
    Ok(thread::events(
        &state.core,
        thread_id,
        before_id,
        limit.unwrap_or(200),
    )?)
}

#[tauri::command]
pub fn memory_list(
    state: State<'_, AppState>,
    scope: Scope,
    visibility: Option<String>,
) -> Res<Vec<Memory>> {
    Ok(memory::list(&state.core, scope, visibility.as_deref())?)
}

#[tauri::command]
pub fn memory_add(
    state: State<'_, AppState>,
    scope: Scope,
    visibility: String,
    text: String,
    title: Option<String>,
    expires_at: Option<i64>,
) -> Res<i64> {
    let m = memory::NewMemory {
        title,
        expires_at,
        ..memory::NewMemory::new(&visibility, &text, "user")
    };
    Ok(memory::add(&state.core, scope, &m)?)
}

/// Changes the given fields; omitted ones stay. `expires_at` applies only with `set_expiry` (null clears it).
/// Any edit clears `stale` (an empty patch is "mark reviewed").
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn memory_update(
    state: State<'_, AppState>,
    id: i64,
    text: Option<String>,
    visibility: Option<String>,
    title: Option<String>,
    invalidate_note: Option<String>,
    set_expiry: Option<bool>,
    expires_at: Option<i64>,
) -> Res<()> {
    let p = memory::Patch {
        text,
        visibility,
        title,
        invalidate_note,
        expires_at: set_expiry.unwrap_or(false).then_some(expires_at),
        ..Default::default()
    };
    Ok(memory::update(&state.core, id, &p)?)
}

/// Prompt budget use of a scope's memory (the memory view's meter).
#[tauri::command]
pub fn memory_usage(state: State<'_, AppState>, scope: Scope) -> Res<memory::Usage> {
    Ok(memory::usage(&state.core, scope)?)
}

/// A SOUL.md or USER.md file: its text, where it lives, and the USER.md size cap (characters).
#[derive(serde::Serialize)]
pub struct PersonaFile {
    text: String,
    path: String,
    max_chars: Option<usize>,
}

#[tauri::command]
pub fn soul_get(state: State<'_, AppState>, bot_id: i64) -> Res<PersonaFile> {
    bots::get(&state.core, bot_id)?;
    Ok(PersonaFile {
        text: persona::read_soul(&state.core, bot_id),
        path: persona::soul_path(&state.core, bot_id)
            .display()
            .to_string(),
        max_chars: None,
    })
}

/// Applies from the bot's next epoch (the prefix is frozen).
#[tauri::command]
pub fn soul_set(state: State<'_, AppState>, bot_id: i64, text: String) -> Res<()> {
    bots::get(&state.core, bot_id)?;
    Ok(persona::write_soul(&state.core, bot_id, &text)?)
}

#[tauri::command]
pub fn user_md_get(state: State<'_, AppState>) -> Res<PersonaFile> {
    Ok(PersonaFile {
        text: persona::read_user(&state.core),
        path: persona::user_path(&state.core.data_dir)
            .display()
            .to_string(),
        max_chars: Some(persona::user_max(&state.core)),
    })
}

/// Applies to every bot from its next epoch.
#[tauri::command]
pub async fn user_md_set(state: State<'_, AppState>, text: String) -> Res<()> {
    Ok(persona::write_user(&state.core, &text).await?)
}

#[tauri::command]
pub fn memory_triggers(state: State<'_, AppState>, scope: Scope) -> Res<Vec<memory::Trigger>> {
    Ok(memory::triggers_in(&state.core, scope)?)
}

#[tauri::command]
pub fn memory_trigger_add(
    state: State<'_, AppState>,
    memory_id: i64,
    target: String,
    event: String,
    action: String,
) -> Res<()> {
    let t = memory::TriggerSpec {
        target,
        event,
        action,
        ..Default::default()
    };
    Ok(memory::add_trigger(&state.core, memory_id, &t)?)
}

#[tauri::command]
pub fn memory_trigger_delete(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(memory::delete_trigger(&state.core, id)?)
}

#[tauri::command]
pub fn memory_delete(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(memory::delete(&state.core, id)?)
}

#[tauri::command]
pub fn memory_search(
    state: State<'_, AppState>,
    scope: Scope,
    query: String,
    visibility: Option<String>,
    limit: Option<usize>,
) -> Res<Vec<Memory>> {
    Ok(memory::search(
        &state.core,
        scope,
        &query,
        visibility.as_deref(),
        limit.unwrap_or(50),
    )?)
}

#[tauri::command]
pub fn routines_list(state: State<'_, AppState>, bot_id: Option<i64>) -> Res<Vec<Routine>> {
    Ok(routines::list(&state.core, bot_id)?)
}

#[tauri::command]
pub fn routine_create(state: State<'_, AppState>, input: RoutineInput) -> Res<Routine> {
    Ok(routines::create(&state.core, &input)?)
}

#[tauri::command]
pub fn routine_update(state: State<'_, AppState>, id: i64, input: RoutineInput) -> Res<Routine> {
    Ok(routines::update(&state.core, id, &input)?)
}

#[tauri::command]
pub fn routine_delete(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(routines::delete(&state.core, id)?)
}

#[cfg(test)]
mod patch_tests {
    use super::*;

    #[test]
    fn patch_preserves_other_fields_and_rejects_invalid_values() {
        let db = core_lib::db::Db::open_in_memory().unwrap();
        db.with(|c| {
            c.execute("INSERT INTO bots(name, model, avatar, created_at) VALUES ('bot', 'p/m', 'new-avatar', 0)", [])?;
            Ok(())
        }).unwrap();
        apply_bot_patch(
            &db,
            1,
            BotPatch {
                title: Some("new title".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let values: (String, String) = db
            .with(|c| {
                Ok(
                    c.query_row("SELECT title, avatar FROM bots WHERE id = 1", [], |r| {
                        Ok((r.get(0)?, r.get(1)?))
                    })?,
                )
            })
            .unwrap();
        assert_eq!(values, ("new title".into(), "new-avatar".into()));
        assert!(
            apply_bot_patch(
                &db,
                1,
                BotPatch {
                    name: Some("  ".into()),
                    title: Some("bad".into()),
                    ..Default::default()
                }
            )
            .is_err()
        );
        let title: String = db
            .with(|c| Ok(c.query_row("SELECT title FROM bots WHERE id = 1", [], |r| r.get(0))?))
            .unwrap();
        assert_eq!(title, "new title");
    }

    #[test]
    fn patch_and_avatar_updates_do_not_overwrite_each_other() {
        let db = core_lib::db::Db::open_in_memory().unwrap();
        db.with(|c| {
            c.execute(
                "INSERT INTO bots(name, model, created_at) VALUES ('bot', 'p/m', 0)",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        let other = db.clone();
        let worker = std::thread::spawn(move || {
            for _ in 0..100 {
                apply_bot_patch(
                    &other,
                    1,
                    BotPatch {
                        title: Some("edited".into()),
                        ..Default::default()
                    },
                )
                .unwrap();
            }
        });
        for _ in 0..100 {
            db.with(|c| {
                c.execute("UPDATE bots SET avatar = 'drawn' WHERE id = 1", [])?;
                Ok(())
            })
            .unwrap();
        }
        worker.join().unwrap();
        let values: (String, String) = db
            .with(|c| {
                Ok(
                    c.query_row("SELECT title, avatar FROM bots WHERE id = 1", [], |r| {
                        Ok((r.get(0)?, r.get(1)?))
                    })?,
                )
            })
            .unwrap();
        assert_eq!(values, ("edited".into(), "drawn".into()));
    }
}
