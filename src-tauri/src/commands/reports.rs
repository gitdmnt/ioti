//! Reports to the user (`report_to_user`): the bot view's Reports tab.

use std::collections::HashMap;

use core_lib::reports::{self, Report};
use serde_json::Value;
use tauri::State;

use super::Res;
use crate::AppState;

/// Open reports of the bot (`None` = every bot) plus the newest `closed` answered or dismissed ones.
#[tauri::command]
pub fn reports_list(
    state: State<'_, AppState>,
    bot_id: Option<i64>,
    closed: usize,
) -> Res<Vec<Report>> {
    Ok(reports::list(&state.core, bot_id, closed)?)
}

/// bot id → open reports (tab badges).
#[tauri::command]
pub fn reports_open_counts(state: State<'_, AppState>) -> Res<HashMap<i64, i64>> {
    Ok(reports::open_counts(&state.core)?)
}

/// `notes`: item id → the user's free text beside the options. Async so delivery runs inside the tokio runtime
/// (it may start a task's or bot's runner).
#[tauri::command]
pub async fn report_submit(
    state: State<'_, AppState>,
    id: i64,
    answers: HashMap<String, Value>,
    notes: Option<HashMap<String, String>>,
) -> Res<Report> {
    Ok(reports::submit(
        &state.core,
        id,
        &answers,
        &notes.unwrap_or_default(),
    )?)
}

#[tauri::command]
pub async fn report_dismiss(state: State<'_, AppState>, id: i64) -> Res<Report> {
    Ok(reports::dismiss(&state.core, id, true)?)
}
