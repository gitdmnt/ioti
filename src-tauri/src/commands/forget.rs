//! Forget jobs: target -> search -> preview -> apply (hard delete) or discard.

use ioti_core::forget::{self, Job, PreviewItem};
use tauri::State;

use super::Res;
use crate::AppState;

#[tauri::command]
pub fn forget_start(state: State<'_, AppState>, bot_id: Option<i64>, target: String) -> Res<i64> {
    Ok(forget::start(state.core.clone(), bot_id, target)?)
}

#[tauri::command]
pub fn forget_list(state: State<'_, AppState>) -> Res<Vec<Job>> {
    Ok(forget::list(&state.core)?)
}

#[tauri::command]
pub fn forget_get(state: State<'_, AppState>, id: i64) -> Res<Job> {
    Ok(forget::get(&state.core, id)?)
}

#[tauri::command]
pub fn forget_preview(state: State<'_, AppState>, id: i64) -> Res<Vec<PreviewItem>> {
    Ok(forget::preview(&state.core, id)?)
}

/// Returns immediately; progress arrives as `ForgetChanged` events.
#[tauri::command]
pub fn forget_apply(state: State<'_, AppState>, id: i64) -> Res<()> {
    let core = state.core.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = forget::apply(core, id).await {
            tracing::error!(job = id, "forget apply: {e:#}");
        }
    });
    Ok(())
}

#[tauri::command]
pub fn forget_discard(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(forget::discard(&state.core, id)?)
}
