//! Bots, threads, memory, routines and schedules.

use crate::bots::{self, Bot, BotInput};
use crate::routines::{self, Routine, RoutineInput};
use crate::schedules::{self, Schedule};
use ioti_core::memory::{self, Memory, Scope};
use ioti_core::persona;
use ioti_core::thread::EventRow;
use tauri::State;

use super::{Res, blocking};
use crate::AppState;

#[tauri::command]
pub async fn bots_list(state: State<'_, AppState>) -> Res<Vec<Bot>> {
    blocking(&state, |core| bots::list(core)).await
}

#[tauri::command]
pub async fn bots_reorder(state: State<'_, AppState>, ids: Vec<i64>) -> Res<()> {
    blocking(&state, move |core| bots::reorder(core, &ids)).await
}

#[tauri::command]
pub async fn bot_get(state: State<'_, AppState>, id: i64) -> Res<Bot> {
    blocking(&state, move |core| bots::get(core, id)).await
}

/// Async so the icon drawing (`bot_icon::on_created`) can spawn on the runtime.
#[tauri::command]
pub async fn bot_create(state: State<'_, AppState>, input: BotInput) -> Res<Bot> {
    let bot = bots::create(&state.core, &input)?;
    crate::bot_icon::on_created(&state.core, &bot);
    Ok(bot)
}

#[tauri::command]
pub async fn bot_update(state: State<'_, AppState>, id: i64, input: BotInput) -> Res<Bot> {
    blocking(&state, move |core| {
        let bot = bots::update(core, id, &input)?;
        ioti_discord::bot_updated(core, id);
        anyhow::Ok(bot)
    })
    .await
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
pub async fn bot_patch(state: State<'_, AppState>, id: i64, patch: BotPatch) -> Res<Bot> {
    blocking(&state, move |core| {
        let profile = patch.name.is_some() || patch.avatar.is_some();
        apply_bot_patch(&core.db, id, patch)?;
        let bot = bots::get(core, id)?;
        if profile {
            ioti_discord::bot_updated(core, id);
        }
        core.emit(ioti_core::CoreEvent::BotChanged { bot_id: id });
        anyhow::Ok(bot)
    })
    .await
}

/// Draws the bot's icon again: the same creature, or `new_subject` a newly drawn one.
#[tauri::command]
pub async fn bot_icon_redraw(state: State<'_, AppState>, id: i64, new_subject: bool) -> Res<Bot> {
    Ok(crate::bot_icon::redraw(&state.core, id, new_subject).await?)
}

#[tauri::command]
pub async fn bot_delete(state: State<'_, AppState>, id: i64) -> Res<()> {
    blocking(&state, move |core| bots::delete(core, id)).await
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
pub async fn bot_cancel(state: State<'_, AppState>, id: i64) -> Res<Vec<String>> {
    blocking(&state, move |core| {
        let texts = bots::unqueue(core, id, None)?;
        bots::cancel(core, id);
        anyhow::Ok(texts)
    })
    .await
}

/// The messages queued for the bot (Cmd+Enter while it works), oldest first.
#[tauri::command]
pub async fn bot_queued(state: State<'_, AppState>, id: i64) -> Res<Vec<bots::Queued>> {
    blocking(&state, move |core| bots::queued(core, id)).await
}

/// Takes one queued message back before its turn: its typed text, or `None` when its turn already started.
#[tauri::command]
pub async fn bot_unqueue(
    state: State<'_, AppState>,
    id: i64,
    queued_id: i64,
) -> Res<Option<String>> {
    blocking(&state, move |core| {
        anyhow::Ok(bots::unqueue(core, id, Some(queued_id))?.pop())
    })
    .await
}

/// The UI shows this bot's conversation (`None`: another view); it is read while the window is focused.
#[tauri::command]
pub async fn bot_open(state: State<'_, AppState>, id: Option<i64>) -> Res<()> {
    blocking(&state, move |core| crate::unread::set_open(core, id)).await
}

/// The draft of a bot's or a task's message box.
#[tauri::command]
pub async fn draft_get(state: State<'_, AppState>, chat: crate::drafts::Chat) -> Res<String> {
    blocking(&state, move |core| crate::drafts::get(core, chat)).await
}

#[tauri::command]
pub async fn draft_set(
    state: State<'_, AppState>,
    chat: crate::drafts::Chat,
    text: String,
) -> Res<()> {
    blocking(&state, move |core| crate::drafts::set(core, chat, &text)).await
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
pub async fn thread_events(
    state: State<'_, AppState>,
    thread_id: i64,
    before_id: Option<i64>,
    limit: Option<usize>,
) -> Res<Vec<EventRow>> {
    blocking(&state, move |core| {
        crate::transcript::events(core, thread_id, before_id, limit.unwrap_or(200))
    })
    .await
}

#[tauri::command]
pub async fn memory_list(
    state: State<'_, AppState>,
    scope: Scope,
    visibility: Option<String>,
) -> Res<Vec<Memory>> {
    blocking(&state, move |core| {
        memory::list(core, scope, visibility.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn memory_add(
    state: State<'_, AppState>,
    scope: Scope,
    visibility: String,
    text: String,
    title: Option<String>,
    expires_at: Option<i64>,
) -> Res<i64> {
    blocking(&state, move |core| {
        let m = memory::NewMemory {
            title,
            expires_at,
            ..memory::NewMemory::new(&visibility, &text, "user")
        };
        memory::add(core, scope, &m)
    })
    .await
}

/// Changes the given fields; omitted ones stay. `expires_at` applies only with `set_expiry` (null clears it).
/// Any edit clears `stale` (an empty patch is "mark reviewed").
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn memory_update(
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
    blocking(&state, move |core| memory::update(core, id, &p)).await
}

/// Prompt budget use of a scope's memory (the memory view's meter).
#[tauri::command]
pub async fn memory_usage(state: State<'_, AppState>, scope: Scope) -> Res<memory::Usage> {
    blocking(&state, move |core| memory::usage(core, scope)).await
}

/// A SOUL.md or USER.md file: its text, where it lives, and the USER.md size cap (characters).
#[derive(serde::Serialize)]
pub struct PersonaFile {
    text: String,
    path: String,
    max_chars: Option<usize>,
}

#[tauri::command]
pub async fn soul_get(state: State<'_, AppState>, bot_id: i64) -> Res<PersonaFile> {
    blocking(&state, move |core| {
        bots::get(core, bot_id)?;
        anyhow::Ok(PersonaFile {
            text: persona::read_soul(core, bot_id),
            path: persona::soul_path(core, bot_id).display().to_string(),
            max_chars: None,
        })
    })
    .await
}

/// Applies from the bot's next epoch (the prefix is frozen).
#[tauri::command]
pub async fn soul_set(state: State<'_, AppState>, bot_id: i64, text: String) -> Res<()> {
    blocking(&state, move |core| {
        bots::get(core, bot_id)?;
        persona::write_soul(core, bot_id, &text)
    })
    .await
}

#[tauri::command]
pub async fn user_md_get(state: State<'_, AppState>) -> Res<PersonaFile> {
    blocking(&state, |core| {
        anyhow::Ok(PersonaFile {
            text: persona::read_user(core),
            path: persona::user_path(&core.data_dir).display().to_string(),
            max_chars: Some(persona::user_max(core)),
        })
    })
    .await
}

/// Applies to every bot from its next epoch.
#[tauri::command]
pub async fn user_md_set(state: State<'_, AppState>, text: String) -> Res<()> {
    Ok(persona::write_user(&state.core, &text).await?)
}

#[tauri::command]
pub async fn memory_triggers(
    state: State<'_, AppState>,
    scope: Scope,
) -> Res<Vec<memory::Trigger>> {
    blocking(&state, move |core| memory::triggers_in(core, scope)).await
}

#[tauri::command]
pub async fn memory_trigger_add(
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
    blocking(&state, move |core| memory::add_trigger(core, memory_id, &t)).await
}

#[tauri::command]
pub async fn memory_trigger_delete(state: State<'_, AppState>, id: i64) -> Res<()> {
    blocking(&state, move |core| memory::delete_trigger(core, id)).await
}

#[tauri::command]
pub async fn memory_delete(state: State<'_, AppState>, id: i64) -> Res<()> {
    blocking(&state, move |core| memory::delete(core, id)).await
}

#[tauri::command]
pub async fn memory_search(
    state: State<'_, AppState>,
    scope: Scope,
    query: String,
    visibility: Option<String>,
    limit: Option<usize>,
) -> Res<Vec<Memory>> {
    blocking(&state, move |core| {
        memory::search(
            core,
            scope,
            &query,
            visibility.as_deref(),
            limit.unwrap_or(50),
        )
    })
    .await
}

#[tauri::command]
pub async fn routines_list(state: State<'_, AppState>, bot_id: Option<i64>) -> Res<Vec<Routine>> {
    blocking(&state, move |core| routines::list(core, bot_id)).await
}

#[tauri::command]
pub async fn routine_create(state: State<'_, AppState>, input: RoutineInput) -> Res<Routine> {
    blocking(&state, move |core| routines::create(core, &input)).await
}

#[tauri::command]
pub async fn routine_update(
    state: State<'_, AppState>,
    id: i64,
    input: RoutineInput,
) -> Res<Routine> {
    blocking(&state, move |core| routines::update(core, id, &input)).await
}

#[tauri::command]
pub async fn routine_delete(state: State<'_, AppState>, id: i64) -> Res<()> {
    blocking(&state, move |core| routines::delete(core, id)).await
}

#[tauri::command]
pub async fn schedules_list(state: State<'_, AppState>, bot_id: i64) -> Res<Vec<Schedule>> {
    blocking(&state, move |core| schedules::list(core, bot_id)).await
}

/// Cancels a schedule that has not fired.
#[tauri::command]
pub async fn schedule_cancel(state: State<'_, AppState>, id: i64) -> Res<Schedule> {
    blocking(&state, move |core| schedules::cancel(core, id)).await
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
