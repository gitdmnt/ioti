//! Stats dashboard queries, CSV export, quota polling and notification test sends.

use std::time::Duration;

use crate::stats::{
    self, BreakdownPoint, BreakdownRow, BudgetStatus, CacheDiagnostics, ContextPoint, Filter,
    LeaderboardRow, MemoryStats, ProjectCompareRow, ProviderHealth, QuotaStatus, RequestRow,
    SeriesPoint, ToolCallRow, ToolStats, Totals, UsageLimits,
};
use tauri::{AppHandle, Manager, State};

use super::Res;
use crate::AppState;

/// Activity intervals (tasks, main-thread sessions) overlapping `[from, to)` unix ms.
#[tauri::command]
pub fn stats_calendar(
    state: State<'_, AppState>,
    from: i64,
    to: i64,
) -> Res<Vec<crate::calendar::Interval>> {
    Ok(crate::calendar::calendar(&state.core, from, to)?)
}

/// Activity heatmap cells between consecutive `edges` (unix ms); `filter` attributes, not its range.
#[tauri::command]
pub fn stats_heatmap(
    state: State<'_, AppState>,
    filter: Filter,
    edges: Vec<i64>,
) -> Res<Vec<crate::heatmap::Cell>> {
    Ok(crate::heatmap::heatmap(&state.core, &filter, &edges)?)
}

#[tauri::command]
pub fn stats_overview(state: State<'_, AppState>, filter: Filter) -> Res<Totals> {
    Ok(stats::overview(&state.core, &filter)?)
}

#[tauri::command]
pub fn stats_time_series(
    state: State<'_, AppState>,
    filter: Filter,
    bucket_ms: i64,
) -> Res<Vec<SeriesPoint>> {
    Ok(stats::time_series(&state.core, &filter, bucket_ms)?)
}

/// `by`: model | provider | project | bot | thread_kind
#[tauri::command]
pub fn stats_breakdown(
    state: State<'_, AppState>,
    filter: Filter,
    by: String,
) -> Res<Vec<BreakdownRow>> {
    Ok(stats::breakdown(&state.core, &filter, &by)?)
}

/// `stats_breakdown` per `stats_time_series` bucket.
#[tauri::command]
pub fn stats_breakdown_series(
    state: State<'_, AppState>,
    filter: Filter,
    by: String,
    bucket_ms: i64,
) -> Res<Vec<BreakdownPoint>> {
    Ok(stats::breakdown_series(
        &state.core,
        &filter,
        &by,
        bucket_ms,
    )?)
}

#[tauri::command]
pub fn stats_tools(state: State<'_, AppState>, filter: Filter) -> Res<Vec<ToolStats>> {
    Ok(stats::tools(&state.core, &filter)?)
}

/// The load tab: memory, agents and tool calls at once, command waits, from `from` (unix ms) by `bucket_ms`.
#[tauri::command]
pub fn stats_load(
    state: State<'_, AppState>,
    from: Option<i64>,
    bucket_ms: i64,
) -> Res<crate::load::Load> {
    Ok(crate::load::load(&state.core, from, bucket_ms)?)
}

/// Finished tasks per model and effort.
#[tauri::command]
pub fn stats_leaderboard(state: State<'_, AppState>, filter: Filter) -> Res<Vec<LeaderboardRow>> {
    Ok(stats::leaderboard(&state.core, &filter)?)
}

/// Projects side by side, then task threads without a project, then the bots' own work.
#[tauri::command]
pub fn stats_projects(state: State<'_, AppState>, filter: Filter) -> Res<Vec<ProjectCompareRow>> {
    Ok(stats::project_compare(&state.core, &filter)?)
}

#[tauri::command]
pub fn stats_cache(state: State<'_, AppState>, filter: Filter) -> Res<CacheDiagnostics> {
    Ok(stats::cache_diagnostics(&state.core, &filter)?)
}

#[tauri::command]
pub fn stats_context(
    state: State<'_, AppState>,
    thread_id: i64,
    filter: Filter,
) -> Res<Vec<ContextPoint>> {
    Ok(stats::context_composition(&state.core, thread_id, &filter)?)
}

#[tauri::command]
pub fn stats_provider_health(
    state: State<'_, AppState>,
    filter: Filter,
) -> Res<Vec<ProviderHealth>> {
    Ok(stats::provider_health(&state.core, &filter)?)
}

/// Subscription quota windows plus the latest rate-limit headers per provider/model.
#[tauri::command]
pub fn stats_usage_limits(state: State<'_, AppState>) -> Res<UsageLimits> {
    Ok(stats::usage_limits(&state.core)?)
}

/// Cargo `target` directories over the size limit at the last check (an in-app alert).
#[tauri::command]
pub fn target_size_over(state: State<'_, AppState>) -> Res<Vec<crate::target_size::Over>> {
    Ok(crate::target_size::over(&state.core)?)
}

#[tauri::command]
pub fn stats_budgets(state: State<'_, AppState>) -> Res<Vec<BudgetStatus>> {
    Ok(stats::budgets(&state.core)?)
}

#[tauri::command]
pub fn stats_memory(state: State<'_, AppState>, filter: Filter) -> Res<MemoryStats> {
    Ok(stats::memory(&state.core, &filter)?)
}

#[tauri::command]
pub fn stats_requests(
    state: State<'_, AppState>,
    filter: Filter,
    limit: i64,
    offset: i64,
) -> Res<Vec<RequestRow>> {
    Ok(stats::requests(&state.core, &filter, limit, offset)?)
}

#[tauri::command]
pub fn stats_request_detail(
    state: State<'_, AppState>,
    id: i64,
) -> Res<Option<(RequestRow, Vec<ToolCallRow>)>> {
    Ok(stats::request_detail(&state.core, id)?)
}

/// Writes `requests` or `tool_calls` as CSV into the Downloads folder; returns the file path.
#[tauri::command]
pub fn stats_export_csv(
    app: AppHandle,
    state: State<'_, AppState>,
    table: String,
    filter: Filter,
) -> Res<String> {
    let csv = stats::export_csv(&state.core, &table, &filter)?;
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().app_data_dir())?;
    let path = dir.join(format!("harness-{table}-{}.csv", ioti_core::now_ms()));
    std::fs::write(&path, csv)?;
    Ok(path.display().to_string())
}

/// Sends every not-yet-exported request/tool call to `otlp_endpoint` now; returns the span count.
#[tauri::command]
pub async fn export_otlp_now(state: State<'_, AppState>) -> Res<usize> {
    Ok(stats::export_otlp(&state.core).await?)
}

/// Fetches live quota windows and records a snapshot for the burn-rate forecast.
#[tauri::command]
pub async fn quota_fetch(state: State<'_, AppState>) -> Res<Vec<QuotaStatus>> {
    record_quota(&state).await?;
    Ok(stats::quota(&state.core)?)
}

async fn record_quota(state: &AppState) -> anyhow::Result<()> {
    let windows = ioti_router::quota::fetch_all(&state.auth).await;
    stats::record_quota(&state.core, &windows)
}

/// Polls the subscription usage endpoints at start and every `quota_poll_min` minutes (default 10,
/// 0 = start only). Model responses keep the 5h and weekly windows current in between
/// (`stats::record_quota_headers`); the poll covers idle providers and windows without headers.
pub fn start_quota_poll(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            let state = app.state::<AppState>();
            if let Err(e) = record_quota(&state).await {
                tracing::warn!("quota poll: {e:#}");
            }
            let min = state
                .core
                .db
                .setting::<u64>("quota_poll_min")
                .ok()
                .flatten()
                .unwrap_or(10);
            if min == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_secs(min * 60)).await;
        }
    });
}

/// `channel`: os | discord. The OS test goes through the real CoreEvent path (toast if focused).
#[tauri::command]
pub async fn notify_test(state: State<'_, AppState>, channel: String) -> Res<()> {
    Ok(crate::notify::test_send(&state.core, &channel).await?)
}

/// Debug: sets the Dock badge directly (the next refresh_badge overwrites it).
#[tauri::command]
pub fn badge_test(app: AppHandle, count: u32) {
    crate::shell::set_badge(&app, count);
}
