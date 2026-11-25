mod commands;
mod login;
mod shell;

use std::sync::Arc;

use core_lib::Core;
use router::{AuthStore, Catalog, Router};
use tauri::{Manager, RunEvent};

pub struct AppState {
    pub core: Arc<Core>,
    pub auth: Arc<AuthStore>,
    /// Why the persistent credential store could not be opened; `auth` is in-memory when set.
    pub auth_error: Option<String>,
    pub catalog: Arc<Catalog>,
    pub prompts: login::Prompts,
}

fn open_state(app: &tauri::AppHandle) -> anyhow::Result<AppState> {
    let dir = app.path().app_data_dir()?;
    std::fs::create_dir_all(&dir)?;
    // A denied Keychain must not stop the app: run with an in-memory store and tell the user.
    let (auth, auth_error) = match AuthStore::open(&dir.join("auth.json")) {
        Ok(store) => (store, None),
        Err(e) => {
            tracing::error!("credential store unavailable, using in-memory store: {e:#}");
            (AuthStore::in_memory(), Some(format!("{e:#}")))
        }
    };
    let auth = Arc::new(auth);
    let catalog = Arc::new(Catalog::load(&dir.join("custom-models.json"))?);
    let llm = Arc::new(Router::new(catalog.clone(), auth.clone())?);
    let core = Core::open(dir, llm, catalog.clone(), auth.clone())?;
    Ok(AppState {
        core,
        auth,
        auth_error,
        catalog,
        prompts: Default::default(),
    })
}

/// Spawns every core background task (bots + tasks runtime, routines, scheduler, notify escalation + badge, OTLP export).
fn start_core(core: Arc<Core>) {
    tauri::async_runtime::spawn(async move {
        core_lib::bots::start(core.clone());
        core_lib::tasks::start(core.clone());
        core_lib::routines::start(core.clone());
        core_lib::scheduler::start(core.clone());
        core_lib::stats::start_otlp(core.clone());
        core_lib::target_size::start(core.clone());
        core_lib::notify::start(core);
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let state = open_state(&handle).map_err(|e| format!("{e:#}"))?;
            let core = state.core.clone();
            app.manage(state);
            shell::setup_tray(&handle)?;
            shell::forward_events(handle.clone(), core.clone());
            shell::setup_deep_links(&handle);
            if let Err(e) = core_lib::forget::recover(&core) {
                tracing::error!("forget recover: {e:#}");
            }
            #[cfg(debug_assertions)]
            shell::selftest(handle.clone(), core.clone());
            start_core(core);
            commands::stats::start_quota_poll(handle);
            Ok(())
        })
        .on_window_event(shell::on_window_event)
        .invoke_handler(commands::handler())
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app, event| {
        if let RunEvent::Reopen { .. } = event {
            shell::show_main(app);
        }
    });
}
