//! The report queue (`core_lib::reports`) and the answer forms (`core_lib::forms`) of the task tray.

use core_lib::forms::{self, Answer, Ask, Form};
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

/// Puts a taken entry back to queued ("later") and withdraws its open answer forms.
#[tauri::command]
pub async fn report_release(state: State<'_, AppState>, id: i64) -> Res<Entry> {
    Ok(reports::release(&state.core, None, id)?)
}

#[tauri::command]
pub async fn report_dismiss(state: State<'_, AppState>, id: i64) -> Res<Entry> {
    Ok(reports::dismiss(&state.core, None, id)?)
}

/// Open answer forms (`core_lib::forms`) of the bot (`None` = every bot).
#[tauri::command]
pub fn forms_list(state: State<'_, AppState>, bot_id: Option<i64>) -> Res<Vec<Form>> {
    Ok(forms::list(&state.core, bot_id)?)
}

/// The user's submission: stored, then handed to the bot's main thread, which starts a bot turn.
#[tauri::command]
pub async fn form_answer(state: State<'_, AppState>, id: i64, answers: Vec<Answer>) -> Res<Form> {
    Ok(forms::answer(&state.core, id, &answers)?)
}

/// Sends the user's questions about a form's questions to its bot (one bot turn); the form stays open.
#[tauri::command]
pub async fn form_explain(state: State<'_, AppState>, id: i64, asks: Vec<Ask>) -> Res<()> {
    Ok(forms::explain(&state.core, id, &asks)?)
}

/// One form (any status): the tray reads a form that closed while it was shown.
#[tauri::command]
pub fn form_get(state: State<'_, AppState>, id: i64) -> Res<Form> {
    Ok(forms::get(&state.core, id)?)
}

/// The user's 「破棄」: withdraws an open form without an answer. Its queue entry stays as it is.
#[tauri::command]
pub async fn form_dismiss(state: State<'_, AppState>, id: i64) -> Res<Form> {
    Ok(forms::withdraw(&state.core, None, id)?)
}
