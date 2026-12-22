//! The report queue (`crate::reports`) and the answer forms (`crate::forms`): report cards in the chat
//! and the form panel of the task tray.

use crate::forms::{self, Answer, Ask, Form};
use crate::reports::{self, Entry};
use tauri::State;

use super::{Res, blocking};
use crate::AppState;

/// Open entries of the bot (`None` = every bot) plus the newest `closed` resolved or dismissed ones.
#[tauri::command]
pub async fn reports_list(
    state: State<'_, AppState>,
    bot_id: Option<i64>,
    closed: usize,
) -> Res<Vec<Entry>> {
    blocking(&state, move |core| reports::list(core, bot_id, closed)).await
}

/// One entry, any status: a report card in the chat reads its entry.
#[tauri::command]
pub async fn report_get(state: State<'_, AppState>, id: i64) -> Res<Entry> {
    blocking(&state, move |core| reports::get(core, id)).await
}

/// The user's 「破棄」 on a report card: closes the entry and its form; the task is not told.
#[tauri::command]
pub async fn report_dismiss(state: State<'_, AppState>, id: i64) -> Res<Entry> {
    Ok(reports::dismiss(&state.core, None, id)?)
}

/// Submits a report card's form; the answers go on to the task or the bot (`crate::reports::answered`).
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
pub async fn form_get(state: State<'_, AppState>, id: i64) -> Res<Form> {
    blocking(&state, move |core| forms::get(core, id)).await
}

/// Every bot's open forms (`None` = every bot), oldest first: the form panel.
#[tauri::command]
pub async fn forms_list(state: State<'_, AppState>, bot_id: Option<i64>) -> Res<Vec<Form>> {
    blocking(&state, move |core| forms::list(core, bot_id)).await
}

/// The user's 「破棄」 on a quick form (`ask_user`): closes it without an answer; the bot is not told.
#[tauri::command]
pub async fn form_dismiss(state: State<'_, AppState>, id: i64) -> Res<Form> {
    blocking(&state, move |core| forms::withdraw(core, None, id)).await
}
