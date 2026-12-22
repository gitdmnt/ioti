//! Project commands (docs/design-projects.md 9.1).

use crate::projects::{self, Check, Created, Patch, Project, ProjectRow};
use tauri::State;

use super::{Res, blocking};
use crate::AppState;

/// Every project (archived ones included) with its task and worktree counts.
#[tauri::command]
pub async fn projects_list(state: State<'_, AppState>) -> Res<Vec<ProjectRow>> {
    blocking(&state, |core| projects::rows(core)).await
}

/// Validates a path without registering it.
#[tauri::command]
pub async fn project_check(state: State<'_, AppState>, path: String) -> Res<Check> {
    blocking(&state, move |core| projects::check(core, &path)).await
}

/// Registers a repository by hand. No bot holds its memory until one creates a task in it.
#[tauri::command]
pub async fn project_create(
    state: State<'_, AppState>,
    path: String,
    name: Option<String>,
) -> Res<Created> {
    blocking(&state, move |core| {
        projects::create(core, &path, name.as_deref(), None)
    })
    .await
}

#[tauri::command]
pub async fn project_update(state: State<'_, AppState>, id: i64, patch: Patch) -> Res<Project> {
    blocking(&state, move |core| projects::update(core, id, &patch)).await
}

#[tauri::command]
pub async fn project_delete(state: State<'_, AppState>, id: i64) -> Res<()> {
    blocking(&state, move |core| projects::delete(core, id)).await
}
