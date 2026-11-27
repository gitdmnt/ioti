use core_lib::mcp_config::{self, Config, ServerConfig};
use tauri::State;

use super::Res;
use crate::AppState;

#[tauri::command]
pub fn mcp_default_discovery_path() -> String {
    #[cfg(target_os = "macos")]
    if let Some(home) = std::env::var_os("HOME") {
        return std::path::PathBuf::from(home)
            .join("Library/Application Support/md.duralu/mcp-endpoint.json")
            .to_string_lossy()
            .into_owned();
    }
    String::new()
}

#[tauri::command]
pub fn mcp_config_get(state: State<'_, AppState>) -> Res<Config> {
    Ok(mcp_config::get(&state.core)?)
}

#[tauri::command]
pub fn mcp_config_set(state: State<'_, AppState>, config: Config) -> Res<()> {
    Ok(mcp_config::set(&state.core, &config)?)
}

#[tauri::command]
pub async fn mcp_test(state: State<'_, AppState>, server: ServerConfig) -> Res<Vec<String>> {
    Ok(mcp_config::test_connection(&state.core, &server).await?)
}
