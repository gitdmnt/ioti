//! The report queue (`ioti_core::reports`) and the answer forms (`ioti_core::forms`): report cards in the chat
//! and the form panel of the task tray.

use ioti_core::forms::{self, Answer, Ask, Form};
use ioti_core::reports::{self, Entry};
use tauri::State;

use super::Res;
use crate::AppState;

/// Open entries of the bot (`None` = every bot) plus the newest `closed` resolved or dismissed ones.
#[tauri::command]
pub fn reports_list(
    state: State<'_, AppState>,
    bot_id: Option<i64>,
    closed: usize,
) -> Res<Vec<Entry>> {
    Ok(reports::list(&state.core, bot_id, closed)?)
}

/// One entry, any status: a report card in the chat reads its entry.
#[tauri::command]
pub fn report_get(state: State<'_, AppState>, id: i64) -> Res<Entry> {
    Ok(reports::get(&state.core, id)?)
}

/// The user's 「破棄」 on a report card: closes the entry and its form; the task is not told.
#[tauri::command]
pub async fn report_dismiss(state: State<'_, AppState>, id: i64) -> Res<Entry> {
    Ok(reports::dismiss(&state.core, None, id)?)
}

/// Submits a report card's form; the answers go on to the task or the bot (`ioti_core::reports::answered`).
#[tauri::command]
pub async fn form_answer(state: State<'_, AppState>, id: i64, answers: Vec<Answer>) -> Res<Form> {
    Ok(forms::answer(&state.core, id, &answers)?)
}

/// Sends the user's questions about a form's questions to its bot as the user's message (one bot turn); the
/// form stays open.
#[tauri::command]
pub async fn form_explain(state: State<'_, AppState>, id: i64, asks: Vec<Ask>) -> Res<()> {
    Ok(forms::explain(&state.core, id, &asks)?)
}

/// One form (any status): a report card reads its form.
#[tauri::command]
pub fn form_get(state: State<'_, AppState>, id: i64) -> Res<Form> {
    Ok(forms::get(&state.core, id)?)
}

/// Every bot's open forms (`None` = every bot), oldest first: the form panel.
#[tauri::command]
pub fn forms_list(state: State<'_, AppState>, bot_id: Option<i64>) -> Res<Vec<Form>> {
    Ok(forms::list(&state.core, bot_id)?)
}

/// The user's 「破棄」 on a quick form (`ask_user`): closes it without an answer; the bot is not told.
#[tauri::command]
pub fn form_dismiss(state: State<'_, AppState>, id: i64) -> Res<Form> {
    Ok(forms::withdraw(&state.core, None, id)?)
}
