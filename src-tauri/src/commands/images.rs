//! Generated images (M8).

use tauri::State;
use tauri::ipc::Response;

use super::Res;
use crate::AppState;

/// Raw bytes of an `image_generate` output (under `tool-outputs` only) for the transcript.
#[tauri::command]
pub fn tool_output_image(state: State<'_, AppState>, path: String) -> Res<Response> {
    Ok(Response::new(core_lib::tools::image::read_output(
        &state.core,
        &path,
    )?))
}
