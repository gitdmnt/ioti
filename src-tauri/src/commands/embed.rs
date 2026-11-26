//! Files embedded in a reply (`![[path]]`, see `core_lib::embed`).

use core_lib::embed::{self, Embed};

use super::Res;

/// What the embed `target` (the text between its brackets) shows, read now: the transcript reads the file
/// each time it shows the reply.
#[tauri::command]
pub async fn embed_file(target: String) -> Res<Embed> {
    Ok(tauri::async_runtime::spawn_blocking(move || embed::read(&target)).await?)
}
