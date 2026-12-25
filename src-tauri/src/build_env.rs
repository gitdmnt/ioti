//! OWNER: CoreProjects. The environment every `bash` command gets so that the builds of all tasks share the
//! machine instead of each taking all of it.
//!
//! - One jobserver for every build. cargo starts one rustc per core, so three tasks building at once ran 30
//!   on 10 cores. `CARGO_MAKEFLAGS` names a jobserver of [`JOBS_KEY`] tokens (the GNU make protocol: a fifo, on
//!   Windows a named semaphore; `ioti_platform::jobserver`); cargo, rustc (codegen threads, the link runs inside
//!   a token) and sccache take them from there, so the count holds for all tasks together. Each cargo also owns
//!   one token of its own, so n builds run up to `tokens + n`. `MAKEFLAGS` is left alone: the make of macOS
//!   (3.81) does not know `fifo:`.
//! - sccache as `RUSTC_WRAPPER`, when it is installed, with its cache and server under the app's cache
//!   directory (the server is found by a socket there, on Windows by a port made from the directory's path;
//!   `ioti_platform::sccache`). A task's worktree builds check and test artifacts the main checkout never made;
//!   the dependencies among them come from the cache after the first task. Workspace crates stay incremental and
//!   uncached (`SCCACHE_ALLOW_INCREMENTAL=1`). No `SCCACHE_BASEDIRS`: dependencies hit without it (their
//!   paths are in `~/.cargo`), and it is fixed when the server starts while worktrees come and go.
//!   No `SCCACHE_CLIENT_SIDE` either: a full clippy of a fresh worktree took 3 times the CPU with it.
//!   The server compiles with a pool of its own, but each of its clients waits holding a cargo token, so
//!   the count above holds but for the server's short dep-info runs (15 rustc seen with 8 tokens, 3 builds).
//! - At most `limit` runs at a time of each command in [`LIMITS_KEY`] (default `cargo`, 1): `PATH` starts with
//!   `<build>/bin`, where [`apply_limits`] puts for each name a shim ([`crate::shim`]: the app's own executable
//!   under that name) that takes one of the slots `<build>/<name>-lock.1` to `.<limit>` and runs the next
//!   `<name>` on `PATH`: with the jobserver alone, the cargos of parallel tasks still ran side by side and made
//!   the machine heavy. Each name has slots of its own, but node, npm, npx, bun and bunx share theirs
//!   (`node-lock.<i>`, as many as the smallest limit among those listed). The shim holds its slot on a file of its own and waits
//!   for the command, which does not get the file: killing the command's process tree (timeout, cancel) kills the
//!   shim and so frees the slot. The wait counts in the command's timeout. The shim sets
//!   `IOTI_COMMAND_SLOT_HELD`, so a command under a shim that holds a slot (cargo under cargo, node under npm)
//!   takes none. It appends each run's wait to the file `IOTI_COMMAND_WAITS_FILE` names ([`WAITS_FILE`] in the
//!   data directory), which [`start`] moves to `command_waits` (the stats view's load tab) at start and every
//!   [`IMPORT_EVERY`]. Dev servers and the user's `tauri dev` do not get this `PATH`.
//! - Builds below the other programs: the shim of `cargo` starts it at a lower priority (niceness 10, on Windows
//!   the class below normal), which every rustc, build script and test under it keeps, and so does the sccache
//!   server when one of them starts it (a server started otherwise keeps its own until it ends idle). The
//!   tokens and the slots are as above. The app, its dev servers and the user's `tauri dev` start from no shim,
//!   so they keep the normal priority.
//!
//! A command killed on timeout or cancel loses the tokens its processes held. No command running means no
//! token is in use, so the pool is filled again each time the last one ends.
//!
//! Settings: `build_jobs`, number of tokens; unset = cores - 2. Read at start and when saved ([`apply`]).
//! `command_limits`, the names and their limits; written at start and when saved ([`apply_limits`]).
//! Nothing is set before [`init`] (tests).

use std::env::consts::EXE_SUFFIX;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ioti_core::Core;
use ioti_platform::jobserver::{self, Jobserver};

use crate::shim::{self, CommandLimit};

pub const JOBS_KEY: &str = "build_jobs";
pub const LIMITS_KEY: &str = "command_limits";
/// The setting [`LIMITS_KEY`] replaced: a list of names, each run one at a time ([`migrate_serial`]).
const SERIAL_KEY: &str = "serial_commands";
const SCCACHE_SIZE: &str = "4G";
/// The file the shims append their waits to, in the data directory.
const WAITS_FILE: &str = "command-waits.jsonl";
const IMPORT_EVERY: Duration = Duration::from_secs(30);

struct Pool {
    jobs: usize,
    running: usize,
    /// Holding it keeps the tokens while no build has the jobserver open.
    jobserver: Option<Jobserver>,
    vars: Vec<(&'static str, OsString)>,
}

static POOL: Mutex<Option<Pool>> = Mutex::new(None);

fn jobs(core: &Core) -> usize {
    let cores = std::thread::available_parallelism().map_or(4, |n| n.get());
    core.db
        .setting::<usize>(JOBS_KEY)
        .ok()
        .flatten()
        .filter(|n| *n > 0)
        .unwrap_or(cores.saturating_sub(2))
        .clamp(1, jobserver::MAX_TOKENS)
}

/// Makes the jobserver, the shims of [`LIMITS_KEY`] and finds sccache. Called once at app start.
pub fn init(core: &Core) {
    let dir = build_dir(core);
    let mut pool = Pool {
        jobs: jobs(core),
        running: 0,
        jobserver: None,
        vars: Vec::new(),
    };
    match Jobserver::open(&dir) {
        Ok(jobserver) => {
            pool.vars
                .push(("CARGO_MAKEFLAGS", jobserver.makeflags().into()));
            pool.jobserver = Some(jobserver);
            pool.refill();
        }
        Err(e) => tracing::warn!("build jobserver: {e:#}"),
    }
    apply_limits(core);
    let path = std::env::var_os("PATH").unwrap_or_default();
    match std::env::join_paths(std::iter::once(dir.join("bin")).chain(std::env::split_paths(&path)))
    {
        Ok(path) => pool.vars.push(("PATH", path)),
        Err(e) => tracing::warn!("command limits: {e}"),
    }
    pool.vars.push((
        shim::WAITS_FILE_VAR,
        core.data_dir.join(WAITS_FILE).into_os_string(),
    ));
    match find_sccache(core.home.as_deref()) {
        Some(sccache) => pool.vars.extend([
            ("RUSTC_WRAPPER", sccache.into_os_string()),
            ("SCCACHE_DIR", dir.join("sccache").into_os_string()),
            ioti_platform::sccache::server(&dir),
            ("SCCACHE_CACHE_SIZE", SCCACHE_SIZE.into()),
            ("SCCACHE_ALLOW_INCREMENTAL", "1".into()),
        ]),
        None => tracing::info!("sccache not found: builds are not cached across worktrees"),
    }
    *POOL.lock().unwrap() = Some(pool);
    ioti_core::tools::shell::set_command_env(|| {
        let r = enter();
        (r.vars.clone(), Box::new(r))
    });
}

fn build_dir(core: &Core) -> PathBuf {
    ioti_platform::dirs::cache_for(&core.data_dir).join("build")
}

/// Moves the waits the shims appended to [`WAITS_FILE`] into `command_waits`: now and every [`IMPORT_EVERY`].
pub fn start(core: Arc<Core>) {
    let file = core.data_dir.join(WAITS_FILE);
    core.clone().spawn(async move {
        let mut interval = tokio::time::interval(IMPORT_EVERY);
        loop {
            interval.tick().await;
            if let Err(e) = core.db.with(|c| shim::import_waits(c, &file)) {
                tracing::warn!("command waits: {e:#}");
            }
        }
    });
}

/// Writes the shims of [`LIMITS_KEY`] (links of this executable, `shim::write`) and removes the others.
pub fn apply_limits(core: &Core) {
    let limits = core
        .db
        .setting::<Vec<CommandLimit>>(LIMITS_KEY)
        .ok()
        .flatten()
        .unwrap_or_else(|| {
            vec![CommandLimit {
                name: "cargo".into(),
                limit: 1,
            }]
        });
    let written = std::env::current_exe()
        .map_err(anyhow::Error::from)
        .and_then(|exe| shim::write(&build_dir(core), &limits, &exe));
    if let Err(e) = written {
        tracing::warn!("command limits: {e:#}");
    }
}

/// Moves the names of [`SERIAL_KEY`] into [`LIMITS_KEY`] with a limit of 1 each, unless that is set already,
/// then deletes [`SERIAL_KEY`].
pub(crate) fn migrate_serial(conn: &rusqlite::Connection) -> anyhow::Result<()> {
    use rusqlite::OptionalExtension;
    let get = |key: &str| {
        conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| {
            r.get::<_, String>(0)
        })
        .optional()
    };
    let Some(json) = get(SERIAL_KEY)? else {
        return Ok(());
    };
    if get(LIMITS_KEY)?.is_none() {
        match serde_json::from_str::<Vec<String>>(&json) {
            Ok(names) => {
                let limits: Vec<CommandLimit> = names
                    .into_iter()
                    .map(|name| CommandLimit { name, limit: 1 })
                    .collect();
                conn.execute(
                    "INSERT INTO settings(key, value) VALUES (?1, ?2)",
                    (LIMITS_KEY, serde_json::to_string(&limits)?),
                )?;
            }
            Err(e) => tracing::warn!("setting {SERIAL_KEY} is invalid, dropped: {e}"),
        }
    }
    conn.execute("DELETE FROM settings WHERE key = ?1", [SERIAL_KEY])?;
    Ok(())
}

/// Applies a changed `build_jobs`: at once when no command runs, else when the last one ends.
pub fn apply(core: &Core) {
    if let Some(pool) = POOL.lock().unwrap().as_mut() {
        pool.jobs = jobs(core);
        if pool.running == 0 {
            pool.refill();
        }
    }
}

impl Pool {
    /// Leaves exactly `jobs` tokens in the jobserver, whatever killed builds took with them.
    fn refill(&mut self) {
        if let Some(jobserver) = self.jobserver.as_mut()
            && let Err(e) = jobserver.refill(self.jobs)
        {
            tracing::warn!("build jobserver: refill: {e}");
        }
    }
}

/// `sccache` on `PATH`, or where the system's package manager (`dirs::extra_bin_dirs`: an app started from the
/// desktop may have a short `PATH`) and cargo install it.
fn find_sccache(home: Option<&Path>) -> Option<PathBuf> {
    ioti_platform::process::find("sccache").or_else(|| {
        ioti_platform::dirs::extra_bin_dirs()
            .into_iter()
            .chain(home.map(|h| h.join(".cargo").join("bin")))
            .map(|dir| dir.join(format!("sccache{EXE_SUFFIX}")))
            .find(|p| p.is_file())
    })
}

/// One running `bash` command. Dropping the last one refills the pool.
pub(crate) struct Running {
    counted: bool,
    pub vars: Vec<(&'static str, OsString)>,
}

pub(crate) fn enter() -> Running {
    match POOL.lock().unwrap().as_mut() {
        Some(pool) => {
            pool.running += 1;
            Running {
                counted: true,
                vars: pool.vars.clone(),
            }
        }
        None => Running {
            counted: false,
            vars: Vec::new(),
        },
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        if !self.counted {
            return;
        }
        if let Some(pool) = POOL.lock().unwrap().as_mut() {
            pool.running -= 1;
            if pool.running == 0 {
                pool.refill();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sccache_is_found_where_cargo_installs_it() {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".cargo").join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let installed = bin.join(format!("sccache{EXE_SUFFIX}"));
        std::fs::write(&installed, "").unwrap();
        // One found without the home (on `PATH`, from the package manager) comes first.
        assert_eq!(
            find_sccache(Some(home.path())),
            Some(find_sccache(None).unwrap_or(installed))
        );
    }

    #[test]
    fn serial_commands_become_limits_of_one() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            .unwrap();
        let set = |k: &str, v: &str| {
            conn.execute(
                "INSERT OR REPLACE INTO settings(key, value) VALUES (?1, ?2)",
                (k, v),
            )
            .unwrap();
        };
        let get = |k: &str| -> Option<String> {
            use rusqlite::OptionalExtension;
            conn.query_row("SELECT value FROM settings WHERE key = ?1", [k], |r| {
                r.get(0)
            })
            .optional()
            .unwrap()
        };
        // Nothing to move: the default stays.
        migrate_serial(&conn).unwrap();
        assert_eq!(get(LIMITS_KEY), None);
        set(SERIAL_KEY, r#"["cargo","xcodebuild"]"#);
        migrate_serial(&conn).unwrap();
        let moved: Vec<CommandLimit> = serde_json::from_str(&get(LIMITS_KEY).unwrap()).unwrap();
        let cargo_and_xcodebuild = ["cargo", "xcodebuild"].map(|name| CommandLimit {
            name: name.into(),
            limit: 1,
        });
        assert_eq!(moved, cargo_and_xcodebuild);
        assert_eq!(get(SERIAL_KEY), None);
        // A value set since is kept; the old key goes anyway.
        set(SERIAL_KEY, r#"["swift"]"#);
        migrate_serial(&conn).unwrap();
        let kept: Vec<CommandLimit> = serde_json::from_str(&get(LIMITS_KEY).unwrap()).unwrap();
        assert_eq!(kept, moved);
        assert_eq!(get(SERIAL_KEY), None);
    }
}
