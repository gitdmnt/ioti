//! Bots, threads, memory, routines and schedules.

use crate::bots::{self, Bot, BotInput};
use crate::routines::{self, Routine, RoutineInput};
use crate::schedules::{self, Schedule};
use ioti_core::memory::{self, Memory, Scope};
use ioti_core::persona;
use ioti_core::thread::EventRow;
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
    crate::bot_icon::on_created(&state.core, &bot);
    Ok(bot)
}

#[tauri::command]
pub fn bot_update(state: State<'_, AppState>, id: i64, input: BotInput) -> Res<Bot> {
    let bot = bots::update(&state.core, id, &input)?;
    ioti_discord::bot_updated(&state.core, id);
    Ok(bot)
}

/// The fields of `BotInput` an edit changed; the others stay as they are in the database.
#[derive(Default, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BotPatch {
    name: Option<String>,
    title: Option<String>,
    avatar: Option<String>,
    role_prompt: Option<String>,
    model: Option<String>,
    #[serde(default, deserialize_with = "deserialize_effort_patch")]
    effort: Option<Option<ioti_router::Effort>>,
    tools: Option<Vec<String>>,
    tools_tasks_only: Option<bool>,
    model_roles: Option<crate::roles::Roles>,
}

fn deserialize_effort_patch<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<ioti_router::Effort>>, D::Error> {
    Ok(Some(serde::Deserialize::deserialize(deserializer)?))
}

/// Writes only the columns in `patch`, in one transaction under the connection lock, so a write elsewhere (a
/// drawn icon, the model picker) is never put back. Checks the fields as `bots::update` does.
fn apply_bot_patch(db: &ioti_core::db::Db, id: i64, patch: BotPatch) -> anyhow::Result<()> {
    db.with(|c| {
        let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let (model, roles): (String, Option<String>) = tx
            .query_row(
                "SELECT model, model_roles FROM bots WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|e| anyhow::anyhow!("bot {id} does not exist ({e})"))?;
        let set = |column: &str, value: String| {
            tx.execute(
                &format!("UPDATE bots SET {column} = ?1 WHERE id = ?2"),
                (value, id),
            )
        };
        if let Some(name) = patch.name {
            anyhow::ensure!(!name.trim().is_empty(), "bot name is empty");
            set("name", name.trim().to_owned())?;
        }
        if let Some(title) = patch.title {
            set("title", title)?;
        }
        if let Some(avatar) = patch.avatar {
            set("avatar", avatar)?;
        }
        if let Some(role_prompt) = patch.role_prompt {
            set("role_prompt", role_prompt)?;
        }
        if patch.model.is_some() || patch.model_roles.is_some() {
            let has_model = patch.model.is_some();
            let has_roles = patch.model_roles.is_some();
            let model = patch.model.unwrap_or(model);
            let roles = patch
                .model_roles
                .unwrap_or_else(|| crate::roles::decode(roles.as_deref()));
            let (roles, model) = crate::roles::normalize(&roles, model.trim())?;
            if has_model {
                set("model", model)?;
            }
            if has_roles {
                set("model_roles", serde_json::to_string(&roles)?)?;
            }
        }
        if let Some(effort) = patch.effort {
            tx.execute(
                "UPDATE bots SET effort = ?1 WHERE id = ?2",
                (effort.map(|e| e.as_str()), id),
            )?;
        }
        if let Some(tools) = patch.tools {
            let known = crate::tools::names();
            if let Some(bad) = tools.iter().find(|t| !known.contains(t)) {
                anyhow::bail!("unknown tool `{bad}`; valid: {}", known.join(", "));
            }
            set("tools", serde_json::to_string(&tools)?)?;
        }
        if let Some(on) = patch.tools_tasks_only {
            tx.execute(
                "UPDATE bots SET tools_tasks_only = ?1 WHERE id = ?2",
                (on, id),
            )?;
        }
        tx.commit()?;
        Ok(())
    })
}

/// Saves an edit of an existing bot (the editor saves without a button, field by field). The Discord profile
/// follows only a new name or avatar, which Discord rate limits.
#[tauri::command]
pub fn bot_patch(state: State<'_, AppState>, id: i64, patch: BotPatch) -> Res<Bot> {
    let profile = patch.name.is_some() || patch.avatar.is_some();
    apply_bot_patch(&state.core.db, id, patch)?;
    let bot = bots::get(&state.core, id)?;
    if profile {
        ioti_discord::bot_updated(&state.core, id);
    }
    state
        .core
        .emit(ioti_core::CoreEvent::BotChanged { bot_id: id });
    Ok(bot)
}

/// Draws the bot's icon again: the same creature, or `new_subject` a newly drawn one.
#[tauri::command]
pub async fn bot_icon_redraw(state: State<'_, AppState>, id: i64, new_subject: bool) -> Res<Bot> {
    Ok(crate::bot_icon::redraw(&state.core, id, new_subject).await?)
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
) -> Res<Option<crate::slash::Done>> {
    if mode == bots::SendMode::Queue && crate::slash::builtin(&text).is_none() {
        bots::queue_user_message(&state.core, id, text)?;
        return Ok(None);
    }
    Ok(crate::slash::submit(&state.core, id, text).await?)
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
    Ok(crate::unread::set_open(&state.core, id)?)
}

/// The draft of a bot's or a task's message box.
#[tauri::command]
pub fn draft_get(state: State<'_, AppState>, chat: crate::drafts::Chat) -> Res<String> {
    Ok(crate::drafts::get(&state.core, chat)?)
}

#[tauri::command]
pub fn draft_set(state: State<'_, AppState>, chat: crate::drafts::Chat, text: String) -> Res<()> {
    Ok(crate::drafts::set(&state.core, chat, &text)?)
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
) -> Res<ioti_core::consolidate::Report> {
    Ok(bots::consolidate(&state.core, bot_id).await?)
}

/// Selectable built-in tool names (Bot.tools empty = all).
#[tauri::command]
pub fn tool_names() -> Vec<String> {
    crate::tools::names()
}

/// Newest `limit` events with id < `before_id`, ascending, as the transcript shows them (`transcript.rs`).
#[tauri::command]
pub fn thread_events(
    state: State<'_, AppState>,
    thread_id: i64,
    before_id: Option<i64>,
    limit: Option<usize>,
) -> Res<Vec<EventRow>> {
    Ok(crate::transcript::events(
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

#[tauri::command]
pub fn schedules_list(state: State<'_, AppState>, bot_id: i64) -> Res<Vec<Schedule>> {
    Ok(schedules::list(&state.core, bot_id)?)
}

/// Cancels a schedule that has not fired.
#[tauri::command]
pub fn schedule_cancel(state: State<'_, AppState>, id: i64) -> Res<Schedule> {
    Ok(schedules::cancel(&state.core, id)?)
}

#[cfg(test)]
mod patch_tests {
    use super::*;

    fn db_with_bot(extra: &str) -> ioti_core::db::Db {
        let db = crate::testutil::db_in_memory().unwrap();
        db.with(|c| {
            c.execute(&format!("INSERT INTO bots(name, model, avatar, created_at{extra}) VALUES ('bot', 'p/m', 'old-avatar', 0{})", if extra.is_empty() { "" } else { ", '[\"gone_tool\"]'" }), [])?;
            Ok(())
        })
        .unwrap();
        db
    }

    fn row(db: &ioti_core::db::Db) -> (String, String, String, String) {
        db.with(|c| {
            Ok(c.query_row(
                "SELECT name, title, avatar, tools FROM bots WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?)
        })
        .unwrap()
    }

    #[test]
    fn writes_only_the_patched_fields() {
        let db = db_with_bot(", tools");
        apply_bot_patch(
            &db,
            1,
            BotPatch {
                title: Some("new title".into()),
                ..Default::default()
            },
        )
        .unwrap();
        // A stored tool list is left alone even when it names a tool that no longer exists.
        assert_eq!(
            row(&db),
            (
                "bot".into(),
                "new title".into(),
                "old-avatar".into(),
                r#"["gone_tool"]"#.into()
            )
        );
        apply_bot_patch(
            &db,
            1,
            BotPatch {
                name: Some("  renamed ".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(row(&db).0, "renamed");
    }

    #[test]
    fn a_rejected_patch_writes_nothing() {
        let db = db_with_bot("");
        let bad_name = BotPatch {
            name: Some("  ".into()),
            title: Some("bad".into()),
            ..Default::default()
        };
        assert!(apply_bot_patch(&db, 1, bad_name).is_err());
        let bad_tool = BotPatch {
            title: Some("bad".into()),
            tools: Some(vec!["no_such_tool".into()]),
            ..Default::default()
        };
        assert!(apply_bot_patch(&db, 1, bad_tool).is_err());
        let bad_model = BotPatch {
            title: Some("bad".into()),
            model: Some("no-slash".into()),
            ..Default::default()
        };
        assert!(apply_bot_patch(&db, 1, bad_model).is_err());
        assert_eq!(row(&db).1, "");
        assert!(
            apply_bot_patch(
                &db,
                2,
                BotPatch {
                    title: Some("x".into()),
                    ..Default::default()
                }
            )
            .is_err()
        );
    }

    #[test]
    fn model_and_effort_patches_keep_roles_independent() {
        let db = db_with_bot("");
        let roles = r#"{"default":{"model":"p/task","effort":"high"},"slow":{"model":"p/slow"}}"#;
        db.with(|c| {
            c.execute(
                "UPDATE bots SET effort = 'low', model_roles = ?1 WHERE id = 1",
                [roles],
            )?;
            Ok(())
        })
        .unwrap();
        let patch: BotPatch = serde_json::from_str(r#"{"model":"p/new","effort":null}"#).unwrap();
        apply_bot_patch(&db, 1, patch).unwrap();
        db.with(|c| {
            let result: (String, Option<String>, String) = c.query_row(
                "SELECT model, effort, model_roles FROM bots WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            assert_eq!(result, ("p/new".into(), None, roles.into()));
            Ok(())
        })
        .unwrap();
        let patch: BotPatch = serde_json::from_str(r#"{"effort":"high"}"#).unwrap();
        apply_bot_patch(&db, 1, patch).unwrap();
        let patch: BotPatch = serde_json::from_str(r#"{"model_roles":{"default":{"model":"p/other","effort":"medium"},"slow":{"model":"p/slow"}}}"#).unwrap();
        apply_bot_patch(&db, 1, patch).unwrap();
        db.with(|c| {
            let (model, effort, roles): (String, String, String) = c.query_row(
                "SELECT model, effort, model_roles FROM bots WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            assert_eq!(model, "p/new");
            assert_eq!(effort, "high");
            let roles = crate::roles::decode(Some(&roles));
            assert_eq!(roles["default"].model.as_deref(), Some("p/other"));
            assert_eq!(roles["slow"].model.as_deref(), Some("p/slow"));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn a_concurrent_avatar_write_is_kept() {
        let db = db_with_bot("");
        let other = db.clone();
        let worker = std::thread::spawn(move || {
            for i in 0..100 {
                apply_bot_patch(
                    &other,
                    1,
                    BotPatch {
                        title: Some(format!("edit {i}")),
                        model: Some("p/m2".into()),
                        ..Default::default()
                    },
                )
                .unwrap();
            }
        });
        for _ in 0..100 {
            db.with(|c| Ok(c.execute("UPDATE bots SET avatar = 'drawn' WHERE id = 1", [])?))
                .unwrap();
        }
        worker.join().unwrap();
        let (_, title, avatar, _) = row(&db);
        assert_eq!((title.as_str(), avatar.as_str()), ("edit 99", "drawn"));
    }
}
