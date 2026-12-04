//! Development server commands: the configurations of the project settings and the servers of the tray's tab.

use tauri::State;

use super::Res;
use crate::AppState;
use crate::dev_servers::{self, Config, Server, Spec};

/// The configured servers and those started with a command of the moment, of every project.
#[tauri::command]
pub fn dev_servers_list(state: State<'_, AppState>) -> Res<Vec<Server>> {
    Ok(dev_servers::list(&state.core, None)?)
}

/// The configured servers of a project.
#[tauri::command]
pub fn dev_server_configs(state: State<'_, AppState>, project_id: i64) -> Res<Vec<Config>> {
    Ok(dev_servers::configs(&state.core, Some(project_id))?)
}

/// Adds a configured server (`id` None) or changes one.
#[tauri::command]
pub fn dev_server_save(
    state: State<'_, AppState>,
    project_id: i64,
    id: Option<i64>,
    spec: Spec,
) -> Res<Config> {
    Ok(dev_servers::save(&state.core, project_id, id, &spec)?)
}

#[tauri::command]
pub fn dev_server_delete(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(dev_servers::delete(&state.core, id)?)
}

/// Starts a server by hand.
#[tauri::command]
pub fn dev_server_start(state: State<'_, AppState>, project_id: i64, name: String) -> Res<()> {
    dev_servers::start(&state.core, project_id, &name, None, None, None)?;
    Ok(())
}

/// Stops a server; returns once it has ended.
#[tauri::command]
pub async fn dev_server_stop(state: State<'_, AppState>, project_id: i64, name: String) -> Res<()> {
    let core = state.core.clone();
    tauri::async_runtime::spawn_blocking(move || dev_servers::stop(&core, project_id, &name))
        .await?;
    Ok(())
}

/// Stops a server when it runs and starts it again by hand.
#[tauri::command]
pub async fn dev_server_restart(
    state: State<'_, AppState>,
    project_id: i64,
    name: String,
) -> Res<()> {
    let core = state.core.clone();
    tauri::async_runtime::spawn_blocking(move || {
        dev_servers::restart(&core, project_id, &name, None)
    })
    .await??;
    Ok(())
}

/// The last `lines` lines of a server's log; None when it has none.
#[tauri::command]
pub fn dev_server_log(
    state: State<'_, AppState>,
    project_id: i64,
    name: String,
    lines: usize,
) -> Res<Option<String>> {
    Ok(dev_servers::tail(&state.core, project_id, &name, lines)?)
}
