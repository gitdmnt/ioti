//! Sub-agent tasks delegated by a bot's orchestrator.

use crate::tasks::{self, Task};
use tauri::State;

use super::{Res, blocking};
use crate::AppState;

#[tauri::command]
pub async fn tasks_list(
    state: State<'_, AppState>,
    bot_id: Option<i64>,
    include_finished: bool,
) -> Res<Vec<Task>> {
    blocking(&state, move |core| {
        tasks::list(core, bot_id, include_finished)
    })
    .await
}

#[tauri::command]
pub async fn task_get(state: State<'_, AppState>, id: i64) -> Res<Task> {
    blocking(&state, move |core| tasks::get(core, id)).await
}

/// The members the task's sub-agent called, with what it wrote to each and the replies.
#[tauri::command]
pub async fn task_team(state: State<'_, AppState>, id: i64) -> Res<Vec<tasks::team::MemberView>> {
    blocking(&state, move |core| tasks::team::team(core, id)).await
}

/// Async so `tasks::send` runs inside the tokio runtime (it may spawn the task's runner).
#[tauri::command]
pub async fn task_send(state: State<'_, AppState>, id: i64, text: String) -> Res<()> {
    Ok(tasks::send(&state.core, id, text)?)
}

#[tauri::command]
pub async fn task_cancel(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(tasks::cancel(&state.core, id)?)
}
