//! Tauri commands. Names are flat (`area_action`) because Tauri keys commands by function name.

mod bots;
mod dev_servers;
mod discord;
mod embed;
mod fonts;
mod forget;
mod images;
mod mcp;
mod projects;
mod reports;
mod router;
mod settings;
mod skills;
pub mod stats;
mod tasks;

use serde::Serialize;

/// Command error: the anyhow chain rendered as one string for the UI.
pub struct Error(anyhow::Error);

impl<E: Into<anyhow::Error>> From<E> for Error {
    fn from(e: E) -> Self {
        Self(e.into())
    }
}

impl Serialize for Error {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&format!("{:#}", self.0))
    }
}

pub type Res<T> = Result<T, Error>;

/// Runs `f` with the core on the blocking pool. A sync command runs on the main thread, where a wait for
/// SQLite (a background task's write) would stall the window and typing.
async fn blocking<T, E>(
    state: &crate::AppState,
    f: impl FnOnce(&std::sync::Arc<ioti_core::Core>) -> Result<T, E> + Send + 'static,
) -> Res<T>
where
    T: Send + 'static,
    E: Send + 'static,
    Error: From<E>,
{
    let core = state.core.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || f(&core)).await??)
}

/// All commands, with a debug-level log line per invocation (command name only, never arguments).
pub fn handler() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    let inner: Box<dyn Fn(tauri::ipc::Invoke) -> bool + Send + Sync> =
        Box::new(tauri::generate_handler![
            fonts::font_families,
            embed::embed_file,
            router::catalog_search,
            router::catalog_get,
            router::catalog_providers,
            router::custom_models,
            router::custom_model_save,
            router::custom_model_remove,
            router::auth_status,
            router::auth_store_error,
            router::auth_oauth_providers,
            router::auth_set_api_key,
            router::auth_remove,
            router::auth_login,
            router::login_prompt_reply,
            bots::bots_list,
            bots::bots_reorder,
            bots::bot_get,
            bots::bot_create,
            bots::bot_update,
            bots::bot_patch,
            bots::bot_icon_redraw,
            bots::bot_delete,
            bots::bot_send,
            bots::bot_queued,
            bots::bot_unqueue,
            bots::bot_cancel,
            bots::bot_open,
            bots::draft_get,
            bots::draft_set,
            bots::bot_prewarm,
            bots::tool_names,
            bots::thread_events,
            images::tool_output_image,
            images::open_local_html,
            bots::memory_list,
            bots::memory_add,
            bots::memory_update,
            bots::memory_delete,
            bots::memory_search,
            bots::memory_consolidate,
            bots::memory_usage,
            bots::memory_triggers,
            bots::memory_trigger_add,
            bots::memory_trigger_delete,
            bots::soul_get,
            bots::soul_set,
            bots::user_md_get,
            bots::user_md_set,
            bots::routines_list,
            bots::routine_create,
            bots::routine_update,
            bots::routine_delete,
            bots::schedules_list,
            bots::schedule_cancel,
            discord::discord_status,
            discord::discord_token_set,
            discord::discord_token_remove,
            discord::discord_reconnect,
            tasks::tasks_list,
            tasks::task_get,
            tasks::task_team,
            tasks::task_send,
            tasks::task_cancel,
            reports::reports_list,
            reports::report_get,
            reports::report_dismiss,
            reports::form_answer,
            reports::form_explain,
            reports::form_get,
            reports::forms_list,
            reports::form_dismiss,
            projects::projects_list,
            projects::project_check,
            projects::project_create,
            projects::project_update,
            projects::project_delete,
            dev_servers::dev_servers_list,
            dev_servers::dev_server_configs,
            dev_servers::dev_server_save,
            dev_servers::dev_server_delete,
            dev_servers::dev_server_start,
            dev_servers::dev_server_stop,
            dev_servers::dev_server_restart,
            dev_servers::dev_server_log,
            mcp::mcp_default_discovery_path,
            mcp::mcp_config_get,
            mcp::mcp_config_set,
            mcp::mcp_bot_server_set,
            mcp::mcp_test,
            mcp::mcp_sign_in,
            mcp::mcp_sign_in_status,
            mcp::mcp_sign_out,
            mcp::mcp_approvals,
            mcp::mcp_approval_answer,
            forget::forget_start,
            forget::forget_list,
            forget::forget_get,
            forget::forget_preview,
            forget::forget_apply,
            forget::forget_discard,
            skills::skills_list,
            skills::slash_commands,
            skills::skill_set_disabled,
            skills::skill_set_pinned,
            skills::skill_set_locked,
            skills::skill_peek,
            skills::skill_open,
            skills::skills_settings,
            skills::skills_set_external,
            skills::skills_set_lock_new_external,
            skills::skill_create,
            skills::skill_move_to_shared,
            skills::skill_rename,
            skills::skill_purge,
            skills::skills_review_stats,
            skills::skills_project_switches,
            skills::skill_project_set_autofix,
            skills::skills_open_global,
            skills::skills_curation,
            skills::skills_curation_set_days,
            skills::skills_curate_now,
            skills::skill_restore,
            skills::skills_restore_pass,
            settings::settings_get,
            settings::settings_set,
            settings::open_link,
            stats::stats_overview,
            stats::stats_calendar,
            stats::stats_heatmap,
            stats::stats_time_series,
            stats::stats_breakdown,
            stats::stats_breakdown_series,
            stats::stats_tools,
            stats::stats_load,
            stats::stats_leaderboard,
            stats::stats_projects,
            stats::stats_cache,
            stats::stats_context,
            stats::stats_provider_health,
            stats::stats_usage_limits,
            stats::stats_budgets,
            stats::target_size_over,
            stats::stats_memory,
            stats::stats_requests,
            stats::stats_request_detail,
            stats::stats_export_csv,
            stats::export_otlp_now,
            stats::quota_fetch,
            stats::notify_test,
            stats::badge_test,
        ]);
    move |invoke| {
        tracing::debug!(cmd = invoke.message.command(), "ipc");
        inner(invoke)
    }
}
