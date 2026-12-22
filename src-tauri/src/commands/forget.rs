//! Forget jobs: target -> search -> preview -> apply (hard delete) or discard.

use crate::forget::{self, Job, PreviewItem};
use tauri::State;

use super::{Res, blocking};
use crate::AppState;

#[tauri::command]
pub async fn forget_start(
    state: State<'_, AppState>,
    bot_id: Option<i64>,
    target: String,
) -> Res<i64> {
    let core = state.core.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || forget::start(core, bot_id, target)).await??)
}

#[tauri::command]
pub async fn forget_list(state: State<'_, AppState>) -> Res<Vec<Job>> {
    blocking(&state, |core| forget::list(core)).await
}

#[tauri::command]
pub async fn forget_get(state: State<'_, AppState>, id: i64) -> Res<Job> {
    blocking(&state, move |core| forget::get(core, id)).await
}

#[tauri::command]
pub async fn forget_preview(state: State<'_, AppState>, id: i64) -> Res<Vec<PreviewItem>> {
    blocking(&state, move |core| forget::preview(core, id)).await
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
pub async fn forget_discard(state: State<'_, AppState>, id: i64) -> Res<()> {
    blocking(&state, move |core| forget::discard(core, id)).await
}
