//! Stats dashboard queries, CSV export, quota polling and notification test sends.

use std::time::Duration;

use crate::stats::{
    self, BreakdownPoint, BreakdownRow, BudgetStatus, CacheDiagnostics, ContextPoint, Filter,
    LeaderboardRow, MemoryStats, ProjectCompareRow, ProviderHealth, QuotaStatus, RequestRow,
    SeriesPoint, ToolCallRow, ToolStats, Totals, UsageLimits,
};
use tauri::{AppHandle, Manager, State};

use super::{Res, blocking};
use crate::AppState;

/// Activity intervals (tasks, main-thread sessions) overlapping `[from, to)` unix ms.
#[tauri::command]
pub async fn stats_calendar(
    state: State<'_, AppState>,
    from: i64,
    to: i64,
) -> Res<Vec<crate::calendar::Interval>> {
    blocking(&state, move |core| {
        crate::calendar::calendar(core, from, to)
    })
    .await
}

/// Activity heatmap cells between consecutive `edges` (unix ms); `filter` attributes, not its range.
#[tauri::command]
pub async fn stats_heatmap(
    state: State<'_, AppState>,
    filter: Filter,
    edges: Vec<i64>,
) -> Res<Vec<crate::heatmap::Cell>> {
    blocking(&state, move |core| {
        crate::heatmap::heatmap(core, &filter, &edges)
    })
    .await
}

#[tauri::command]
pub async fn stats_overview(state: State<'_, AppState>, filter: Filter) -> Res<Totals> {
    blocking(&state, move |core| stats::overview(core, &filter)).await
}

#[tauri::command]
pub async fn stats_time_series(
    state: State<'_, AppState>,
    filter: Filter,
    bucket_ms: i64,
) -> Res<Vec<SeriesPoint>> {
    blocking(&state, move |core| {
        stats::time_series(core, &filter, bucket_ms)
    })
    .await
}

/// `by`: model | provider | project | bot | thread_kind
#[tauri::command]
pub async fn stats_breakdown(
    state: State<'_, AppState>,
    filter: Filter,
    by: String,
) -> Res<Vec<BreakdownRow>> {
    blocking(&state, move |core| stats::breakdown(core, &filter, &by)).await
}

/// `stats_breakdown` per `stats_time_series` bucket.
#[tauri::command]
pub async fn stats_breakdown_series(
    state: State<'_, AppState>,
    filter: Filter,
    by: String,
    bucket_ms: i64,
) -> Res<Vec<BreakdownPoint>> {
    blocking(&state, move |core| {
        stats::breakdown_series(core, &filter, &by, bucket_ms)
    })
    .await
}

#[tauri::command]
pub async fn stats_tools(state: State<'_, AppState>, filter: Filter) -> Res<Vec<ToolStats>> {
    blocking(&state, move |core| stats::tools(core, &filter)).await
}

/// The load tab: memory, agents and tool calls at once, command waits, from `from` (unix ms) by `bucket_ms`.
#[tauri::command]
pub async fn stats_load(
    state: State<'_, AppState>,
    from: Option<i64>,
    bucket_ms: i64,
) -> Res<crate::load::Load> {
    blocking(&state, move |core| crate::load::load(core, from, bucket_ms)).await
}

/// Finished tasks per model and effort.
#[tauri::command]
pub async fn stats_leaderboard(
    state: State<'_, AppState>,
    filter: Filter,
) -> Res<Vec<LeaderboardRow>> {
    blocking(&state, move |core| stats::leaderboard(core, &filter)).await
}

/// Projects side by side, then task threads without a project, then the bots' own work.
#[tauri::command]
pub async fn stats_projects(
    state: State<'_, AppState>,
    filter: Filter,
) -> Res<Vec<ProjectCompareRow>> {
    blocking(&state, move |core| stats::project_compare(core, &filter)).await
}

#[tauri::command]
pub async fn stats_cache(state: State<'_, AppState>, filter: Filter) -> Res<CacheDiagnostics> {
    blocking(&state, move |core| stats::cache_diagnostics(core, &filter)).await
}

#[tauri::command]
pub async fn stats_context(
    state: State<'_, AppState>,
    thread_id: i64,
    filter: Filter,
) -> Res<Vec<ContextPoint>> {
    blocking(&state, move |core| {
        stats::context_composition(core, thread_id, &filter)
    })
    .await
}

#[tauri::command]
pub async fn stats_provider_health(
    state: State<'_, AppState>,
    filter: Filter,
) -> Res<Vec<ProviderHealth>> {
    blocking(&state, move |core| stats::provider_health(core, &filter)).await
}

/// Subscription quota windows plus the latest rate-limit headers per provider/model.
#[tauri::command]
pub async fn stats_usage_limits(state: State<'_, AppState>) -> Res<UsageLimits> {
    blocking(&state, |core| stats::usage_limits(core)).await
}

/// Cargo `target` directories over the size limit at the last check (an in-app alert).
#[tauri::command]
pub async fn target_size_over(state: State<'_, AppState>) -> Res<Vec<crate::target_size::Over>> {
    blocking(&state, |core| crate::target_size::over(core)).await
}

#[tauri::command]
pub async fn stats_budgets(state: State<'_, AppState>) -> Res<Vec<BudgetStatus>> {
    blocking(&state, |core| stats::budgets(core)).await
}

#[tauri::command]
pub async fn stats_memory(state: State<'_, AppState>, filter: Filter) -> Res<MemoryStats> {
    blocking(&state, move |core| stats::memory(core, &filter)).await
}

#[tauri::command]
pub async fn stats_requests(
    state: State<'_, AppState>,
    filter: Filter,
    limit: i64,
    offset: i64,
) -> Res<Vec<RequestRow>> {
    blocking(&state, move |core| {
        stats::requests(core, &filter, limit, offset)
    })
    .await
}

#[tauri::command]
pub async fn stats_request_detail(
    state: State<'_, AppState>,
    id: i64,
) -> Res<Option<(RequestRow, Vec<ToolCallRow>)>> {
    blocking(&state, move |core| stats::request_detail(core, id)).await
}

/// Writes `requests` or `tool_calls` as CSV into the Downloads folder; returns the file path.
#[tauri::command]
pub async fn stats_export_csv(
    app: AppHandle,
    state: State<'_, AppState>,
    table: String,
    filter: Filter,
) -> Res<String> {
    blocking(&state, move |core| -> anyhow::Result<_> {
        let csv = stats::export_csv(core, &table, &filter)?;
        let dir = app
            .path()
            .download_dir()
            .or_else(|_| app.path().app_data_dir())?;
        let path = dir.join(format!("harness-{table}-{}.csv", ioti_core::now_ms()));
        std::fs::write(&path, csv)?;
        Ok(path.display().to_string())
    })
    .await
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
