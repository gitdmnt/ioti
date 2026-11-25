//! The report queue (`core_lib::reports`): the queue section of the bot view's Tasks tab.

use std::collections::HashMap;

use core_lib::reports::{self, Entry};
use tauri::State;

use super::Res;
use crate::AppState;

/// Queued and taken entries of the bot (`None` = every bot) plus the newest `closed` resolved or dismissed ones.
#[tauri::command]
pub fn reports_list(
    state: State<'_, AppState>,
    bot_id: Option<i64>,
    closed: usize,
) -> Res<Vec<Entry>> {
    Ok(reports::list(&state.core, bot_id, closed)?)
}

/// bot id → queued entries (tab badges).
#[tauri::command]
pub fn reports_queued_counts(state: State<'_, AppState>) -> Res<HashMap<i64, i64>> {
    Ok(reports::queued_counts(&state.core)?)
}

/// Hands one entry (`id`, or the oldest queued) to the bot's main thread, which starts a bot turn.
/// None when nothing is queued.
#[tauri::command]
pub async fn report_hand_over(
    state: State<'_, AppState>,
    bot_id: i64,
    id: Option<i64>,
) -> Res<Option<Entry>> {
    Ok(reports::hand_over(&state.core, bot_id, id)?)
}

#[tauri::command]
pub async fn report_dismiss(state: State<'_, AppState>, id: i64) -> Res<Entry> {
    Ok(reports::dismiss(&state.core, None, id)?)
}
