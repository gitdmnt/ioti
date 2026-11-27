//! Project commands (docs/design-projects.md 9.1).

use ioti_core::projects::{self, Check, Created, Patch, Project, ProjectRow};
use tauri::State;

use super::Res;
use crate::AppState;

/// Every project (archived ones included) with its task and worktree counts.
#[tauri::command]
pub fn projects_list(state: State<'_, AppState>) -> Res<Vec<ProjectRow>> {
    Ok(projects::rows(&state.core)?)
}

/// Validates a path without registering it.
#[tauri::command]
pub fn project_check(state: State<'_, AppState>, path: String) -> Res<Check> {
    Ok(projects::check(&state.core, &path)?)
}

/// Registers a repository by hand. No bot holds its memory until one creates a task in it.
#[tauri::command]
pub fn project_create(
    state: State<'_, AppState>,
    path: String,
    name: Option<String>,
) -> Res<Created> {
    Ok(projects::create(&state.core, &path, name.as_deref(), None)?)
}

#[tauri::command]
pub fn project_update(state: State<'_, AppState>, id: i64, patch: Patch) -> Res<Project> {
    Ok(projects::update(&state.core, id, &patch)?)
}

#[tauri::command]
pub fn project_delete(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(projects::delete(&state.core, id)?)
}
