//! Generated images (M8).

use tauri::State;
use tauri::ipc::Response;

use super::Res;
use crate::AppState;

/// Raw bytes of a local image for the transcript: `image_generate` outputs (`tool-outputs`) and images in
/// bot folders (`bots`) that replies link as Markdown images. Nothing else is served.
#[tauri::command]
pub fn tool_output_image(state: State<'_, AppState>, path: String) -> Res<Response> {
    Ok(Response::new(ioti_core::tools::image::read_output(
        &state.core,
        &path,
    )?))
}
