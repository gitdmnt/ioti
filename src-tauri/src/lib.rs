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
mod load;
mod login;
mod mcp_input;
mod notify;
mod os;
mod project_backfill;
mod projects;
mod relocate;
mod report_images;
mod reports;
mod roles;
mod routines;
mod schedules;
mod scope;
mod shell;
pub mod shim;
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
        "webview data store {} (WebKit keeps it in <binary>/WebsiteDataStore/)",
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
/// unbundled build, in a directory of its own (`dirs::webview_data`; other webviews keep it in the app's data
/// directory, which `relocate` copies). Copies the old one when the new one does not exist yet; must run before
/// the webview exists.
fn carry_webview_data(identifier: &str) {
    let Some(webkit) = ioti_platform::dirs::webview_data() else {
        return;
    };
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
    let core = open_core(
        dir,
        llm,
        catalog.clone(),
        auth.clone(),
        tauri::async_runtime::handle().inner().clone(),
        &[&ioti_discord::SCHEMA, &app::SCHEMA],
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

/// `Core::open` with the app's registrations, on the schemas `hosts`. Another connection may write to the database
/// while the open migrates: the app before it, still quitting while its successor starts. The migration
/// transaction (ioti-core's `Db::init_with`) begins immediate and waits for that write; one that still fails with
/// SQLITE_BUSY (a lock held past the busy timeout) rolled back whole, and the steps before it leave what the next
/// open finishes, so the open is tried again.
fn open_core(
    dir: std::path::PathBuf,
    llm: Arc<dyn ioti_router::Llm>,
    catalog: Arc<Catalog>,
    auth: Arc<AuthStore>,
    rt: tokio::runtime::Handle,
    hosts: &[&ioti_core::db::Schema],
) -> anyhow::Result<Arc<Core>> {
    const TRIES: u32 = 10;
    let mut tries = 1;
    loop {
        let opened = Core::open(
            dir.clone(),
            llm.clone(),
            catalog.clone(),
            auth.clone(),
            rt.clone(),
            hosts,
            |core| {
                ioti_discord::register(core, Arc::new(bots::Connections));
                app::register(core);
            },
        );
        match opened {
            Err(e) if tries < TRIES && is_busy(&e) => {
                tracing::warn!("opening the database, try {tries}: {e:#}");
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
            opened => return opened,
        }
    }
}

/// Whether `e` is SQLite's SQLITE_BUSY, of any extended code (517 is BUSY_SNAPSHOT).
fn is_busy(e: &anyhow::Error) -> bool {
    e.chain().any(|c| {
        c.downcast_ref::<rusqlite::Error>()
            .and_then(rusqlite::Error::sqlite_error_code)
            == Some(rusqlite::ErrorCode::DatabaseBusy)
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
        crate::build_env::start(core.clone());
        ioti_discord::start(core.clone());
        crate::notify::start(core);
    });
}

/// A request to quit from the system (`ioti_platform::signal`: INT, TERM and HUP, on Windows Ctrl+C and a closed
/// console; `bun run reload rust` sends INT to the dev runner's group) quits the app as the menu does, so
/// `RunEvent::Exit` stops the development servers, which run in process trees of their own and get no signal. A
/// second request ends the process at once; the servers' trees then end with it (`Tree::spawn_tied`).
fn quit_on_signals(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut requests = match ioti_platform::signal::Quit::new() {
            Ok(requests) => requests,
            Err(e) => {
                tracing::warn!("signal handler: {e}");
                return;
            }
        };
        let mut quitting = false;
        loop {
            requests.recv().await;
            if quitting {
                // A second request: the quit hangs.
                std::process::exit(130);
            }
            tracing::info!("quitting on a signal");
            quitting = true;
            app.exit(0);
        }
    });
}

/// Where a failed start leaves its reason, in the app's data dir. A start that gets through removes it.
const START_ERROR: &str = "start-error.txt";

/// The app's start, after which the event loop runs. Its error goes to `start_failed`.
fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let state = open_state(&handle).map_err(|e| format!("{e:#}"))?;
    if let Ok(dir) = handle.path().app_data_dir() {
        let _ = std::fs::remove_file(dir.join(START_ERROR));
    }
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
}

/// Writes why the start failed to `START_ERROR` and the log, then exits with 1. An error returned to tauri would
/// panic instead; on macOS setup runs inside the launch Apple Event, which turns that panic into an abort whose
/// crash report names no Rust frame, and the reason only reaches the terminal.
fn start_failed(app: &tauri::AppHandle, e: &dyn std::error::Error) -> ! {
    tracing::error!("the app could not start: {e}");
    if let Ok(dir) = app.path().app_data_dir() {
        let path = dir.join(START_ERROR);
        let text = format!(
            "{} the app could not start: {e}\n",
            chrono::Local::now().to_rfc3339()
        );
        if let Err(w) = std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&path, text)) {
            tracing::error!("writing {}: {w}", path.display());
        }
    }
    std::process::exit(1);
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
            if let Err(e) = setup(app) {
                start_failed(app.handle(), &*e);
            }
            Ok(())
        })
        .on_window_event(shell::on_window_event)
        .invoke_handler(commands::handler())
        .build(context)
        .expect("error while building tauri application");

    app.run(|app, event| match event {
        event if os::asks_to_reopen(&event) => shell::show_main(app),
        // Quitting (the menu, or a signal below) ends the development servers with their process trees.
        RunEvent::Exit => {
            if let Some(state) = app.try_state::<AppState>() {
                crate::dev_servers::stop_all(&state.core);
            }
            // What bots' and tasks' `bash` commands left running ends with the app.
            ioti_core::tools::shell::kill_all(std::time::Duration::from_secs(2));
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

    /// How many times `ANOTHER_WRITER` ran: the first time another connection writes on a thread of its own.
    static WRITER_RUNS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    static WRITER: std::sync::Mutex<Option<std::thread::JoinHandle<rusqlite::Result<usize>>>> =
        std::sync::Mutex::new(None);

    /// In the open's migration transaction, which has read and not yet written, another connection writes once
    /// (the app before that, still quitting). The migration begins immediate, so that write waits for its commit
    /// instead of failing the migration with SQLITE_BUSY_SNAPSHOT (517).
    fn write_from_another_connection(conn: &rusqlite::Connection) -> anyhow::Result<()> {
        if WRITER_RUNS.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
            let path = conn.path().expect("a file database").to_owned();
            *WRITER.lock().unwrap() = Some(std::thread::spawn(move || {
                rusqlite::Connection::open(path)?.execute(
                    "INSERT INTO settings (key, value) VALUES ('another_writer', '\"1\"')",
                    [],
                )
            }));
        }
        Ok(())
    }

    const ANOTHER_WRITER: ioti_core::db::Schema = ioti_core::db::Schema {
        name: "another writer",
        before: |_| Ok(()),
        sql: &[],
        added_columns: &[],
        migrate: write_from_another_connection,
    };

    #[test]
    fn the_start_outlasts_a_write_of_another_connection_during_the_migration() {
        let dir = tempfile::tempdir().unwrap();
        let hosts: [&ioti_core::db::Schema; 2] = [&ioti_discord::SCHEMA, &app::SCHEMA];
        // A database of an earlier start: the migration then only reads until its last steps.
        drop(ioti_core::db::Db::open_with(&dir.path().join("harness.db"), &hosts).unwrap());
        let rt = tokio::runtime::Runtime::new().unwrap();
        let core = open_core(
            dir.path().to_path_buf(),
            Arc::new(ioti_router::ScriptedLlm::new([])),
            Arc::new(Catalog::from_models(vec![])),
            Arc::new(AuthStore::in_memory()),
            rt.handle().clone(),
            &[&ANOTHER_WRITER, hosts[0], hosts[1]],
        )
        .unwrap();
        // The first try opened; the other write landed after its commit.
        assert_eq!(WRITER_RUNS.load(std::sync::atomic::Ordering::SeqCst), 1);
        let writer = WRITER.lock().unwrap().take().expect("the other writer ran");
        assert_eq!(writer.join().unwrap().unwrap(), 1);
        assert_eq!(
            core.db.setting::<String>("another_writer").unwrap(),
            Some("1".into())
        );
    }
}
