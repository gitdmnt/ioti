//! Settings (JSON values in the `settings` table) restricted to the keys the UI edits.

use serde_json::Value;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use super::{Res, blocking};
use crate::AppState;

/// Keys read by core modules (owner in comments). The UI may not touch anything else.
const KEYS: &[&str] = &[
    // CoreBots (applied when saved, see tasks::apply_concurrency)
    "max_concurrent_tasks",
    // CoreBots letters between bots in a row without a user message (default 10), see tools::letters::MAX_KEY
    "letter_chain_max",
    // CoreProjects where task worktrees live (unset = `wt` in the app's cache directory), see worktree::ROOT_KEY
    "worktree_root",
    // TaskCore changes outside a task's scope hold the merge (bool, default false), see scope::CHECK_KEY
    "scope_check",
    // CoreProjects rustc processes of all tasks' builds together (unset = cores - 2), see build_env::JOBS_KEY
    "build_jobs",
    // CoreProjects commands agents run at most so many at a time (list of {name, limit}, default cargo 1), see
    // build_env::LIMITS_KEY
    "command_limits",
    // CoreBots memory budget (estimated tokens), see memory::BUDGET_KEYS
    "memory_budget_total",
    "memory_budget_pinned",
    "memory_budget_index",
    "memory_budget_ranked",
    "memory_budget_project",
    // CoreBots memory consolidation model ("provider/id"; unset = the bot's smol role; model only), see consolidate::model
    "memory_model",
    // CoreBots invalidate_note judgment interval in minutes (0 = off), see invalidate::INTERVAL_KEY
    "memory_invalidate_interval",
    // CoreBots USER.md size cap in characters, see persona::USER_MAX_KEY
    "user_md_max_chars",
    // Forget
    "forget_model",
    // StatsNotify
    "discord_webhook_url",
    "notify_routes",
    "quota_low_threshold",
    // Discord per bot: allowed user ids and server mentions, see ioti_discord::CONFIG_KEY (the token
    // is in the credential store, not here)
    "discord_bots",
    // Warn when a repo's target dir exceeds this many GB (default 20, 0 = off), see target_size
    "target_size_warn_gb",
    // Skills: the difficulty thresholds of the skill review (design-skills 6.2), see crate::skills::THRESHOLDS_KEY
    "skill_review_thresholds",
    // Subscription usage endpoint poll interval in minutes (default 10, 0 = at start only), see commands::stats::start_quota_poll
    "quota_poll_min",
    "budget_daily_usd",
    "budget_monthly_usd",
    "otlp_endpoint",
    // CoreTools execution backend of the bash tool (JSON object, unset = host), see ioti_core::sandbox::KEY
    "sandbox",
    // UI language ("ja", "en" or "system"; unset = system), read by the webview (src/i18n) and by
    // crate::i18n (notifications, Discord, the tray menu)
    "ui_language",
    // Bot ids left out of the sidebar (list of integers, unset = none); display only, read by the webview
    // (src/hiddenBots.ts)
    HIDDEN_BOTS_KEY,
    // The model fields a new bot's form starts with ({model, effort, model_roles}, unset = an empty form);
    // read by the webview (src/views/BotView.tsx)
    DEFAULT_BOT_MODEL_KEY,
];

const HIDDEN_BOTS_KEY: &str = "hidden_bots";
const DEFAULT_BOT_MODEL_KEY: &str = "default_bot_model";

/// The value of `default_bot_model`: the model fields of `bots::BotInput`.
#[derive(serde::Deserialize)]
#[allow(dead_code)]
struct BotModelDefault {
    model: String,
    #[serde(default)]
    effort: Option<ioti_router::Effort>,
    #[serde(default)]
    model_roles: crate::roles::Roles,
}

fn check(key: &str) -> anyhow::Result<()> {
    anyhow::ensure!(KEYS.contains(&key), "unknown setting {key:?}");
    Ok(())
}

/// Rejects values the core would silently ignore (it falls back to the host when `sandbox` does not parse).
fn validate(key: &str, value: &Value) -> anyhow::Result<()> {
    if key == HIDDEN_BOTS_KEY {
        serde_json::from_value::<Vec<i64>>(value.clone())
            .map_err(|e| anyhow::anyhow!("hidden bots must be a list of bot ids: {e}"))?;
        return Ok(());
    }
    if key == DEFAULT_BOT_MODEL_KEY {
        serde_json::from_value::<Option<BotModelDefault>>(value.clone())
            .map_err(|e| anyhow::anyhow!("invalid default bot model: {e}"))?;
        return Ok(());
    }
    if key == crate::build_env::LIMITS_KEY {
        let limits: Vec<crate::shim::CommandLimit> = serde_json::from_value(value.clone())
            .map_err(|e| {
                anyhow::anyhow!("command limits must be a list of names and limits: {e}")
            })?;
        for (i, l) in limits.iter().enumerate() {
            anyhow::ensure!(
                crate::shim::valid_name(&l.name),
                "{:?} is not a command name (letters, digits and ._+- only)",
                l.name
            );
            anyhow::ensure!(l.limit >= 1, "the limit of {} must be 1 or more", l.name);
            anyhow::ensure!(
                !limits[..i].iter().any(|o| o.name == l.name),
                "{} is listed twice",
                l.name
            );
        }
        return Ok(());
    }
    if key != ioti_core::sandbox::KEY {
        return Ok(());
    }
    let c: ioti_core::sandbox::Config = serde_json::from_value(value.clone())
        .map_err(|e| anyhow::anyhow!("invalid sandbox setting: {e}"))?;
    anyhow::ensure!(
        !c.podman.trim().is_empty(),
        "sandbox podman must not be empty"
    );
    anyhow::ensure!(
        !c.image.trim().is_empty(),
        "sandbox image must not be empty"
    );
    anyhow::ensure!(c.pids >= 1, "sandbox pids must be 1 or more");
    let mem = c.memory.trim_end_matches(['b', 'k', 'm', 'g']);
    anyhow::ensure!(
        !mem.is_empty() && mem.bytes().all(|b| b.is_ascii_digit()) && mem.parse::<u64>()? > 0,
        "sandbox memory must look like 512m"
    );
    anyhow::ensure!(
        c.cpus
            .parse::<f64>()
            .is_ok_and(|v| v.is_finite() && v > 0.0),
        "sandbox cpus must be a positive number"
    );
    Ok(())
}

#[tauri::command]
pub async fn settings_get(state: State<'_, AppState>, key: String) -> Res<Option<Value>> {
    check(&key)?;
    blocking(&state, move |core| core.db.setting(&key)).await
}

#[tauri::command]
pub async fn settings_set(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    value: Value,
) -> Res<()> {
    check(&key)?;
    validate(&key, &value)?;
    blocking(&state, move |core| {
        core.db.set_setting(&key, &value)?;
        if key == crate::i18n::LANG_KEY {
            crate::shell::refresh_tray(&app);
        }
        if key == crate::build_env::JOBS_KEY {
            crate::build_env::apply(core);
        }
        if key == crate::build_env::LIMITS_KEY {
            crate::build_env::apply_limits(core);
        }
        if key == "max_concurrent_tasks" {
            crate::tasks::apply_concurrency(core);
        }
        anyhow::Ok(())
    })
    .await
}

/// Opens an http(s) URL (PR links, provider dashboards) in the default browser.
#[tauri::command]
pub async fn open_link(app: AppHandle, url: String) -> Res<()> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(anyhow::anyhow!("not a web URL").into());
    }
    Ok(
        tauri::async_runtime::spawn_blocking(move || app.opener().open_url(url, None::<&str>))
            .await??,
    )
}

#[cfg(test)]
mod tests {
    #[test]
    fn memory_budget_keys_are_editable() {
        for k in ioti_core::memory::BUDGET_KEYS {
            assert!(super::KEYS.contains(&k), "{k} missing from KEYS");
        }
        assert!(super::KEYS.contains(&ioti_core::invalidate::INTERVAL_KEY));
        assert!(super::KEYS.contains(&ioti_core::persona::USER_MAX_KEY));
        assert!(super::KEYS.contains(&crate::i18n::LANG_KEY));
        assert!(super::KEYS.contains(&crate::worktree::ROOT_KEY));
        assert!(super::KEYS.contains(&crate::build_env::JOBS_KEY));
        assert!(super::KEYS.contains(&crate::build_env::LIMITS_KEY));
        assert!(super::KEYS.contains(&ioti_discord::CONFIG_KEY));
        assert!(super::KEYS.contains(&crate::scope::CHECK_KEY));
        assert!(super::KEYS.contains(&ioti_core::sandbox::KEY));
    }

    #[test]
    fn default_bot_model_values_are_validated() {
        use serde_json::json;
        let ok = |v| super::validate(super::DEFAULT_BOT_MODEL_KEY, &v).is_ok();
        assert!(ok(json!(null)));
        assert!(ok(json!({"model": "", "effort": null, "model_roles": {}})));
        assert!(ok(
            json!({"model": "anthropic/claude-opus-4", "effort": "high", "model_roles": {"smol": {"model": "openai/gpt-5-mini"}}})
        ));
        assert!(!ok(json!({"model": "a/b", "effort": "lots"})));
        assert!(!ok(json!("a/b")));
    }

    #[test]
    fn sandbox_values_are_validated() {
        use serde_json::json;
        let ok = |v| super::validate("sandbox", &v).is_ok();
        assert!(ok(json!({})));
        assert!(ok(
            json!({"backend": "podman", "memory": "1g", "cpus": "0.5", "pids": 64, "network": true})
        ));
        assert!(!ok(json!({"backend": "docker"})));
        assert!(!ok(json!({"memory": "lots"})));
        assert!(!ok(json!({"cpus": "0"})));
        assert!(!ok(json!({"pids": 0})));
        assert!(!ok(json!({"image": " "})));
        assert!(!ok(json!("podman")));
    }

    #[test]
    fn hidden_bots_are_validated() {
        use serde_json::json;
        let ok = |v| super::validate(super::HIDDEN_BOTS_KEY, &v).is_ok();
        assert!(ok(json!([])));
        assert!(ok(json!([3, 1])));
        assert!(!ok(json!(["3"])));
        assert!(!ok(json!(3)));
        assert!(!ok(json!(null)));
    }

    #[test]
    fn command_limits_are_validated() {
        use serde_json::json;
        let ok = |v| super::validate(crate::build_env::LIMITS_KEY, &v).is_ok();
        assert!(ok(
            json!([{"name": "cargo", "limit": 1}, {"name": "xcodebuild", "limit": 3}])
        ));
        assert!(ok(json!([])));
        assert!(!ok(json!([{"name": "../cargo", "limit": 1}])));
        assert!(!ok(json!([{"name": "a b", "limit": 1}])));
        assert!(!ok(json!([{"name": "cargo", "limit": 0}])));
        assert!(!ok(json!([{"name": "cargo"}])));
        assert!(!ok(
            json!([{"name": "cargo", "limit": 1}, {"name": "cargo", "limit": 2}])
        ));
        assert!(!ok(json!(["cargo"])));
    }
}
