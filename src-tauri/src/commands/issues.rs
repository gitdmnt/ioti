//! Projects and issues.

use std::path::PathBuf;

use core_lib::issues::{self, Comment, Issue, IssueInput, IssueThread};
use core_lib::projects::{self, Project};
use tauri::State;

use super::Res;
use crate::AppState;

#[tauri::command]
pub fn projects_list(state: State<'_, AppState>) -> Res<Vec<Project>> {
    Ok(projects::list(&state.core)?)
}

#[tauri::command]
pub fn project_get(state: State<'_, AppState>, id: i64) -> Res<Project> {
    Ok(projects::get(&state.core, id)?)
}

#[tauri::command]
pub fn project_create(state: State<'_, AppState>, project: Project) -> Res<Project> {
    Ok(projects::create(&state.core, &project)?)
}

#[tauri::command]
pub fn project_update(state: State<'_, AppState>, project: Project) -> Res<Project> {
    Ok(projects::update(&state.core, &project)?)
}

#[tauri::command]
pub fn project_delete(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(projects::delete(&state.core, id)?)
}

#[tauri::command]
pub fn issues_list(state: State<'_, AppState>, project_id: i64) -> Res<Vec<Issue>> {
    Ok(issues::list(&state.core, project_id)?)
}

#[tauri::command]
pub fn issue_get(state: State<'_, AppState>, id: i64) -> Res<Issue> {
    Ok(issues::get(&state.core, id)?)
}

#[tauri::command]
pub fn issue_create(state: State<'_, AppState>, input: IssueInput) -> Res<Issue> {
    Ok(issues::create(&state.core, &input)?)
}

#[tauri::command]
pub fn issue_update(state: State<'_, AppState>, id: i64, input: IssueInput) -> Res<Issue> {
    Ok(issues::update(&state.core, id, &input)?)
}

#[tauri::command]
pub fn issue_delete(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(issues::delete(&state.core, id)?)
}

#[tauri::command]
pub fn issue_queue(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(issues::queue(&state.core, id)?)
}

#[tauri::command]
pub fn issue_retry(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(issues::retry(&state.core, id)?)
}

#[tauri::command]
pub fn issue_comments(state: State<'_, AppState>, id: i64) -> Res<Vec<Comment>> {
    Ok(issues::comments(&state.core, id)?)
}

#[tauri::command]
pub fn issue_add_comment(state: State<'_, AppState>, id: i64, body: String) -> Res<Comment> {
    Ok(issues::add_comment(&state.core, id, "user", &body)?)
}

#[tauri::command]
pub async fn issue_answer(state: State<'_, AppState>, id: i64, text: String) -> Res<()> {
    Ok(issues::answer(&state.core, id, &text).await?)
}

#[tauri::command]
pub async fn issue_approve(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(issues::approve(&state.core, id).await?)
}

#[tauri::command]
pub async fn issue_cancel(state: State<'_, AppState>, id: i64) -> Res<()> {
    Ok(issues::cancel(&state.core, id).await?)
}

#[tauri::command]
pub async fn issue_diff(state: State<'_, AppState>, id: i64) -> Res<String> {
    Ok(issues::diff(&state.core, id).await?)
}

#[tauri::command]
pub fn issue_threads(state: State<'_, AppState>, id: i64) -> Res<Vec<IssueThread>> {
    Ok(issues::threads(&state.core, id)?)
}

/// Imports unchecked `- [ ]` items of a markdown file (default: `<project>/docs/roadmap.md`) as issues.
#[tauri::command]
pub fn import_roadmap(
    state: State<'_, AppState>,
    project_id: i64,
    path: Option<String>,
) -> Res<Vec<i64>> {
    let path = match path.filter(|p| !p.trim().is_empty()) {
        Some(p) => PathBuf::from(p),
        None => PathBuf::from(projects::get(&state.core, project_id)?.path).join("docs/roadmap.md"),
    };
    Ok(issues::import_roadmap(&state.core, project_id, &path)?)
}
