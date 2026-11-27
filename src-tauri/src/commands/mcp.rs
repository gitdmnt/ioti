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

#[derive(serde::Deserialize)]
pub struct Rename {
    old: String,
    new: String,
}

#[tauri::command]
pub async fn mcp_config_set(
    state: State<'_, AppState>,
    mut config: Config,
    renames: Option<Vec<Rename>>,
) -> Res<()> {
    let has_secrets = config
        .servers
        .iter()
        .any(|server| match &server.connection {
            mcp_config::Connection::Http { token, .. } => token.is_some(),
            mcp_config::Connection::Stdio { env, .. } => !env.is_empty(),
            _ => false,
        });
    if (has_secrets || renames.as_ref().is_some_and(|items| !items.is_empty()))
        && state.auth_error.is_some()
    {
        return Err(anyhow::anyhow!("credential store is unavailable").into());
    }
    let previous = mcp_config::get(&state.core)?;
    for rename in renames.unwrap_or_default() {
        if !previous.servers.iter().any(|s| s.name == rename.old) {
            return Err(anyhow::anyhow!("MCP server no longer exists").into());
        }
        if previous.servers.iter().any(|s| s.name == rename.new) {
            return Err(anyhow::anyhow!("MCP server name already exists").into());
        }
        let server = config
            .servers
            .iter_mut()
            .find(|s| s.name == rename.new)
            .ok_or_else(|| anyhow::anyhow!("renamed MCP server not found"))?;
        match &mut server.connection {
            mcp_config::Connection::Http { token, .. } if token.is_none() => {
                if state
                    .core
                    .auth
                    .credential(&format!("mcp:{}:token", rename.new))
                    .await
                    .is_some()
                {
                    return Err(anyhow::anyhow!(
                        "credentials already exist for the new MCP server name"
                    )
                    .into());
                }
                *token = state
                    .core
                    .auth
                    .credential(&format!("mcp:{}:token", rename.old))
                    .await;
            }
            mcp_config::Connection::Stdio { env, .. } if env.is_empty() => {
                if state
                    .core
                    .auth
                    .credential(&format!("mcp:{}:env", rename.new))
                    .await
                    .is_some()
                {
                    return Err(anyhow::anyhow!(
                        "credentials already exist for the new MCP server name"
                    )
                    .into());
                }
                if let Some(secret) = state
                    .core
                    .auth
                    .credential(&format!("mcp:{}:env", rename.old))
                    .await
                {
                    *env = serde_json::from_str(&secret)?;
                }
            }
            _ => {}
        }
    }
    Ok(mcp_config::set(&state.core, &config)?)
}

#[tauri::command]
pub async fn mcp_test(state: State<'_, AppState>, server: ServerConfig) -> Res<Vec<String>> {
    Ok(mcp_config::test_connection(&state.core, &server).await?)
}
