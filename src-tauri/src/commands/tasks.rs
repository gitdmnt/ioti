//! Sub-agent tasks delegated by a bot's orchestrator.

use crate::tasks::{self, Task};
use tauri::State;

use super::Res;
use crate::AppState;

#[tauri::command]
pub fn tasks_list(
    state: State<'_, AppState>,
    bot_id: Option<i64>,
    include_finished: bool,
) -> Res<Vec<Task>> {
    Ok(tasks::list(&state.core, bot_id, include_finished)?)
}

#[tauri::command]
pub fn task_get(state: State<'_, AppState>, id: i64) -> Res<Task> {
    Ok(tasks::get(&state.core, id)?)
}

/// The members the task's sub-agent called, with what it wrote to each and the replies.
#[tauri::command]
pub fn task_team(state: State<'_, AppState>, id: i64) -> Res<Vec<tasks::team::MemberView>> {
    Ok(tasks::team::team(&state.core, id)?)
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
