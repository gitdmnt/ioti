//! Two-way Discord per bot (`ioti_discord`). Allowed users and server mentions are the
//! `discord_bots` setting (`settings_get` / `settings_set`).

use ioti_discord::{self as discord, Status};
use tauri::State;

use super::{Res, blocking};
use crate::AppState;

#[tauri::command]
pub fn discord_status(state: State<'_, AppState>, bot_id: i64) -> Status {
    discord::status(&state.core, bot_id)
}

/// Checks the token with Discord, stores it in the credential store and connects.
#[tauri::command]
pub async fn discord_token_set(
    state: State<'_, AppState>,
    bot_id: i64,
    token: String,
) -> Res<Status> {
    Ok(discord::set_token(&state.core, bot_id, &token).await?)
}

#[tauri::command]
pub async fn discord_token_remove(state: State<'_, AppState>, bot_id: i64) -> Res<()> {
    blocking(&state, move |core| discord::remove_token(core, bot_id)).await
}

/// Reconnects (after a network change, or to retry a stopped connection).
#[tauri::command]
pub async fn discord_reconnect(state: State<'_, AppState>, bot_id: i64) -> Res<Status> {
    discord::connect(&state.core, bot_id).await;
    Ok(discord::status(&state.core, bot_id))
}
