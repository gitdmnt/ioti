//! Settings (JSON values in the `settings` table) restricted to the keys the UI edits.

use serde_json::Value;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use super::Res;
use crate::AppState;

/// Keys read by core modules (owner in comments). The UI may not touch anything else.
const KEYS: &[&str] = &[
    // CoreIssues
    "max_concurrent_issues",
    "fallback_models",
    "github_sync_interval_secs",
    // CoreBots
    "max_concurrent_tasks",
    // Forget
    "forget_model",
    // StatsNotify
    "discord_webhook_url",
    "notify_routes",
    "escalate_after_min",
    "quota_low_threshold",
    "budget_daily_usd",
    "budget_monthly_usd",
    "otlp_endpoint",
];

fn check(key: &str) -> anyhow::Result<()> {
    anyhow::ensure!(KEYS.contains(&key), "unknown setting {key:?}");
    Ok(())
}

#[tauri::command]
pub fn settings_get(state: State<'_, AppState>, key: String) -> Res<Option<Value>> {
    check(&key)?;
    Ok(state.core.db.setting(&key)?)
}

#[tauri::command]
pub fn settings_set(state: State<'_, AppState>, key: String, value: Value) -> Res<()> {
    check(&key)?;
    Ok(state.core.db.set_setting(&key, &value)?)
}

/// Opens an http(s) URL (PR links, provider dashboards) in the default browser.
#[tauri::command]
pub fn open_link(app: AppHandle, url: String) -> Res<()> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(anyhow::anyhow!("not a web URL").into());
    }
    Ok(app.opener().open_url(url, None::<&str>)?)
}
