mod app;
mod bot_icon;
mod bots;
mod build_env;
mod calendar;
mod commands;
mod dev_servers;
mod drafts;
mod forget;
mod forms;
mod heatmap;
mod i18n;
mod legwork;
mod login;
mod notify;
mod project_backfill;
mod projects;
mod relocate;
mod report_images;
mod reports;
mod roles;
mod routines;
mod scope;
mod shell;
mod skills;
mod skills_curate;
mod skills_review;
mod slash;
mod stats;
mod target_size;
mod tasks;
#[cfg(test)]
mod testutil;
mod tools;
mod transcript;
mod unread;
mod worktree;

use std::sync::Arc;

use ioti_core::Core;
use ioti_router::{AuthStore, Catalog, Router};
use tauri::{Manager, RunEvent};

pub struct AppState {
    pub core: Arc<Core>,
    pub auth: Arc<AuthStore>,
    /// Why the persistent credential store could not be opened; `auth` is in-memory when set.
    pub auth_error: Option<String>,
    /// Why the data of the old identifier could not be copied; the app then runs on the old data dir.
    pub data_error: Option<String>,
    pub catalog: Arc<Catalog>,
    pub prompts: login::Prompts,
}

/// The identifier before the app became IOTI. Its data dir, Keychain service and WebKit data are copied
/// to the current identifier's on the first start (see `crate::relocate`); the originals stay.
const OLD_IDENTIFIER: &str = "com.naot.myharness";
/// The identifier that took it over. A build run under any other identifier (a test instance started
/// with `--config`) starts on its own data and copies nothing.
const IDENTIFIER: &str = "net.udama.ioti";
/// Binary name of that time: unbundled (dev) builds key their WebKit data by it.
const OLD_BINARY: &str = "my-harness";

/// The data dir and Keychain service to run on. Normally the current identifier's, after copying the
/// old identifier's data there once. When that copy fails the app keeps running on the old data
/// (read-write) and tries again on the next start; the error is returned to be shown.
fn data_home(
    app: &tauri::AppHandle,
) -> anyhow::Result<(std::path::PathBuf, String, Option<String>)> {
    let new = app.path().app_data_dir()?;
    let id = app.config().identifier.clone();
    if id != IDENTIFIER {
        return Ok((new, id, None));
    }
    let old = new.with_file_name(OLD_IDENTIFIER);
    let keychain = || {
        let copied = AuthStore::copy_keychain(&old.join("auth.json"), OLD_IDENTIFIER, &id)?;
        Ok(copied
            .into_iter()
            .map(|a| format!("keychain item {a}"))
            .collect())
    };
    Ok(match crate::relocate::run(&old, &new, keychain) {
        Ok(None) => (new, id, None),
        Ok(Some(s)) => {
            tracing::info!(
                "app data copied from {} to {}: {} files, {} bytes; left behind: {:?}; paths rewritten: {:?}; {:?}",
                s.from.display(),
                s.to.display(),
                s.files,
                s.bytes,
                s.skipped,
                s.rewritten,
                s.extra
            );
            (new, id, None)
        }
        Err(e) => {
            let msg = format!(
                "Could not copy the app data to {}: {e:#}. Still using {}; the copy is tried again on the next start.",
                new.display(),
                old.display()
            );
            tracing::error!("{msg}");
            (old, OLD_IDENTIFIER.into(), Some(msg))
        }
    })
}

/// An unbundled build keeps its WebKit data per binary name, so every `target/debug/ioti` would share the
/// user's app's local storage; writes from two apps there fail with `database is locked`. A build under any
/// other identifier than `IDENTIFIER` (a test instance, see `data_home`) gets a WebKit data store of its own,
/// named after its identifier so a restart finds it again. The user's app keeps the default store and its values.
fn own_webview_store(config: &mut tauri::Config) {
    if config.identifier == IDENTIFIER {
        return;
    }
    let store = webview_store_id(&config.identifier);
    for w in &mut config.app.windows {
        w.data_store_identifier = Some(store);
    }
    tracing::info!(
        "webview data store {} (~/Library/WebKit/<binary>/WebsiteDataStore/)",
        format_uuid(store)
    );
}

/// FNV-1a over the identifier, 128 bits: the same on every build and Rust version.
fn webview_store_id(identifier: &str) -> [u8; 16] {
    let mut h: u128 = 0x6c62272e07bb014262b821756295c58d;
    for b in identifier.bytes() {
        h ^= u128::from(b);
        h = h.wrapping_mul(0x0000000001000000000000000000013b);
    }
    h.to_be_bytes()
}

/// The store's directory name, as `NSUUID` prints it.
fn format_uuid(b: [u8; 16]) -> String {
    let hex: String = b.iter().map(|x| format!("{x:02X}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

/// WebKit keeps the webview's local storage (UI state) per identifier, or per binary name in an
/// unbundled build. Copies the old one when the new one does not exist yet; must run before the webview exists.
fn carry_webview_data(identifier: &str) {
    let Some(home) = std::env::var_os("HOME").filter(|_| cfg!(target_os = "macos")) else {
        return;
    };
    let webkit = std::path::Path::new(&home).join("Library/WebKit");
    let exe = std::env::current_exe().ok();
    let binary = exe.as_deref().and_then(|p| p.file_name()?.to_str());
    if identifier != IDENTIFIER {
        return;
    }
    for (old, new) in [(OLD_IDENTIFIER, Some(identifier)), (OLD_BINARY, binary)] {
        let Some(new) = new else { continue };
        let (old, new) = (webkit.join(old), webkit.join(new));
        if old.is_dir() && !new.exists() {
            match crate::relocate::copy_tree(&old, &new) {
                Ok(_) => tracing::info!(
                    "webview data copied from {} to {}",
                    old.display(),
                    new.display()
                ),
                Err(e) => tracing::warn!("copying webview data from {}: {e:#}", old.display()),
            }
        }
    }
}

fn open_state(app: &tauri::AppHandle) -> anyhow::Result<AppState> {
    let (dir, keychain_service, data_error) = data_home(app)?;
    std::fs::create_dir_all(&dir)?;
    ioti_router::auth::codex_version::init(&dir);
    // A denied Keychain must not stop the app: run with an in-memory store and tell the user.
    let (auth, auth_error) = match AuthStore::open(&dir.join("auth.json"), &keychain_service) {
        Ok(store) => (store, None),
        Err(e) => {
            tracing::error!("credential store unavailable, using in-memory store: {e:#}");
            (AuthStore::in_memory(), Some(format!("{e:#}")))
        }
    };
    let auth = Arc::new(auth);
    let catalog = Arc::new(Catalog::load(&dir.join("custom-models.json"))?);
    let llm = Arc::new(Router::new(catalog.clone(), auth.clone())?);
    let core = Core::open(
        dir,
        llm,
        catalog.clone(),
        auth.clone(),
        tauri::async_runtime::handle().inner().clone(),
        &[&ioti_discord::SCHEMA, &app::SCHEMA],
        |core| {
            ioti_discord::register(core, Arc::new(bots::Connections));
            app::register(core);
        },
    )?;
    build_env::init(&core);
    Ok(AppState {
        core,
        auth,
        auth_error,
        data_error,
        catalog,
        prompts: Default::default(),
    })
}

/// Spawns every core background task (bots + tasks runtime, routines, Discord, notify alerts + badge, OTLP export).
/// The one-time project backfill runs first, so no task reopens on a stale project.
fn start_core(core: Arc<Core>) {
    tauri::async_runtime::spawn(async move {
        let c = core.clone();
        match tauri::async_runtime::spawn_blocking(move || crate::project_backfill::run_once(&c))
            .await
        {
            Ok(Ok(Some(done))) => tracing::info!(
                "project backfill applied: {} tasks, {} requests, by project {:?}, left without a project {:?}",
                done.tasks_rewritten,
                done.requests_rewritten,
                done.by_project,
                done.unattributed
            ),
            Ok(Ok(None)) => {}
            Ok(Err(e)) => tracing::error!("project backfill: {e:#}"),
            Err(e) => tracing::error!("project backfill: {e}"),
        }
        crate::bots::start(core.clone());
        crate::tasks::start(core.clone());
        crate::routines::start(core.clone());
        crate::stats::start_otlp(core.clone());
        crate::target_size::start(core.clone());
        ioti_discord::start(core.clone());
        crate::notify::start(core);
    });
}

/// INT, TERM and HUP (`bun run reload rust` sends INT to the dev runner's group) quit the app as the menu does, so
/// `RunEvent::Exit` stops the development servers, which run in process groups of their own and get no signal. A second
/// signal ends the process at once; the servers' watchers then end their groups (`dev_servers::watch`).
fn quit_on_signals(app: tauri::AppHandle) {
    use tokio::signal::unix::{SignalKind, signal};
    tauri::async_runtime::spawn(async move {
        let kinds = [
            SignalKind::interrupt(),
            SignalKind::terminate(),
            SignalKind::hangup(),
        ];
        let mut streams = Vec::new();
        for kind in kinds {
            match signal(kind) {
                Ok(s) => streams.push(s),
                Err(e) => tracing::warn!("signal handler: {e}"),
            }
        }
        if streams.is_empty() {
            return;
        }
        let mut quitting = false;
        loop {
            futures::future::select_all(streams.iter_mut().map(|s| Box::pin(s.recv()))).await;
            if quitting {
                // A second signal: the quit hangs.
                std::process::exit(130);
            }
            tracing::info!("quitting on a signal");
            quitting = true;
            app.exit(0);
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let mut context = tauri::generate_context!();
    carry_webview_data(&context.config().identifier);
    own_webview_store(context.config_mut());
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let state = open_state(&handle).map_err(|e| format!("{e:#}"))?;
            let core = state.core.clone();
            if let Some(msg) = &state.data_error {
                use tauri_plugin_notification::NotificationExt;
                let _ = handle
                    .notification()
                    .builder()
                    .title("IOTI")
                    .body(msg)
                    .show();
            }
            app.manage(state);
            // Focus events before `manage` found no state.
            if let Err(e) = crate::unread::set_focused(&core, shell::window_focused(&handle)) {
                tracing::warn!("unread focus: {e:#}");
            }
            shell::setup_tray(&handle)?;
            shell::forward_events(handle.clone(), core.clone());
            shell::setup_deep_links(&handle);
            shell::setup_notification_clicks(&handle);
            if let Err(e) = crate::forget::recover(&core) {
                tracing::error!("forget recover: {e:#}");
            }
            #[cfg(debug_assertions)]
            shell::selftest(handle.clone(), core.clone());
            start_core(core);
            quit_on_signals(handle.clone());
            commands::stats::start_quota_poll(handle);
            Ok(())
        })
        .on_window_event(shell::on_window_event)
        .invoke_handler(commands::handler())
        .build(context)
        .expect("error while building tauri application");

    app.run(|app, event| match event {
        RunEvent::Reopen { .. } => shell::show_main(app),
        // Quitting (the menu, or a signal below) ends the development servers with their process groups.
        RunEvent::Exit => {
            if let Some(state) = app.try_state::<AppState>() {
                crate::dev_servers::stop_all(&state.core);
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_instances_get_their_own_webview_store() {
        let mut config: tauri::Config =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        own_webview_store(&mut config);
        assert_eq!(config.app.windows[0].data_store_identifier, None);
        let store = |id: &str| {
            let mut c = config.clone();
            c.identifier = id.into();
            own_webview_store(&mut c);
            c.app.windows[0].data_store_identifier.unwrap()
        };
        assert_ne!(store("net.udama.ioti.t72"), store("net.udama.ioti.t722"));
        assert_eq!(store("net.udama.ioti.t722"), store("net.udama.ioti.t722"));
        assert_eq!(format_uuid([0xab; 16]).len(), 36);
    }
}
