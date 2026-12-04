//! OWNER: CoreProjects. The environment every `bash` command gets so that the builds of all tasks share the
//! machine instead of each taking all of it.
//!
//! - One jobserver for every build. cargo starts one rustc per core, so three tasks building at once ran 30
//!   on 10 cores. `CARGO_MAKEFLAGS` names a fifo of [`JOBS_KEY`] tokens (the GNU make protocol); cargo, rustc
//!   (codegen threads, the link runs inside a token) and sccache take them from there, so the count holds for
//!   all tasks together. Each cargo also owns one token of its own, so n builds run up to `tokens + n`.
//!   `MAKEFLAGS` is left alone: the make of macOS (3.81) does not know `fifo:`.
//! - sccache as `RUSTC_WRAPPER`, when it is installed, with its cache and server under the app's cache
//!   directory. A task's worktree builds check and test artifacts the main checkout never made; the
//!   dependencies among them come from the cache after the first task. Workspace crates stay incremental and
//!   uncached (`SCCACHE_ALLOW_INCREMENTAL=1`). No `SCCACHE_BASEDIRS`: dependencies hit without it (their
//!   paths are in `~/.cargo`), and it is fixed when the server starts while worktrees come and go.
//!   No `SCCACHE_CLIENT_SIDE` either: a full clippy of a fresh worktree took 3 times the CPU with it.
//!   The server compiles with a pool of its own, but each of its clients waits holding a cargo token, so
//!   the count above holds but for the server's short dep-info runs (15 rustc seen with 8 tokens, 3 builds).
//! - At most `limit` runs at a time of each command in [`LIMITS_KEY`] (default `cargo`, 1): `PATH` starts with
//!   `<build>/bin`, where [`write_shims`] puts for each name a shim that takes one of the slots
//!   `<build>/<name>-lock.1` to `.<limit>` with `/usr/bin/lockf` and runs the next `<name>` on `PATH`: with the
//!   jobserver alone, the cargos of parallel tasks still ran side by side and made the machine heavy. Each name
//!   has slots of its own. The shim holds its slot on a descriptor of its own and waits for the command, which
//!   does not get the descriptor: killing the group (timeout, cancel) kills the shim and so frees the slot. The
//!   wait counts in the command's timeout. The shim sets `IOTI_<NAME>_LOCK_HELD`, so a cargo run under a cargo
//!   (a build script, a test) does not wait for itself. Dev servers and the user's `tauri dev` do not get this
//!   `PATH`.
//!
//! A command killed on timeout or cancel loses the tokens its processes held. No command running means no
//! token is in use, so the pool is filled again each time the last one ends.
//!
//! Settings: `build_jobs`, number of tokens; unset = cores - 2. Read at start and when saved ([`apply`]).
//! `command_limits`, the names and their limits; written at start and when saved ([`apply_limits`]).
//! Nothing is set before [`init`] (tests).

use std::ffi::OsString;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use ioti_core::Core;

pub const JOBS_KEY: &str = "build_jobs";
pub const LIMITS_KEY: &str = "command_limits";
/// The setting [`LIMITS_KEY`] replaced: a list of names, each run one at a time ([`migrate_serial`]).
const SERIAL_KEY: &str = "serial_commands";
const SCCACHE_SIZE: &str = "4G";

/// One entry of [`LIMITS_KEY`]: at most `limit` runs of `name` at a time.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct CommandLimit {
    pub name: String,
    pub limit: usize,
}

struct Pool {
    jobs: usize,
    running: usize,
    /// Read-write and non-blocking: holding it keeps the tokens in the fifo while no build has it open.
    fifo: Option<File>,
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
        .clamp(1, 256)
}

/// Makes the jobserver, the shims of [`LIMITS_KEY`] and finds sccache. Called once at app start.
pub fn init(core: &Core) {
    let dir = build_dir(core);
    let mut pool = Pool {
        jobs: jobs(core),
        running: 0,
        fifo: None,
        vars: Vec::new(),
    };
    match open_fifo(&dir.join("jobserver")) {
        Ok((fifo, flags)) => {
            pool.fifo = Some(fifo);
            pool.vars.push(("CARGO_MAKEFLAGS", flags.into()));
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
    match find_sccache(core.home.as_deref()) {
        Some(sccache) => pool.vars.extend([
            ("RUSTC_WRAPPER", sccache.into_os_string()),
            ("SCCACHE_DIR", dir.join("sccache").into_os_string()),
            ("SCCACHE_SERVER_UDS", dir.join("sccache.sock").into()),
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
    crate::worktree::cache_dir(&core.data_dir).join("build")
}

/// Writes the shims of [`LIMITS_KEY`] and removes the others.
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
    if let Err(e) = write_shims(&build_dir(core), &limits) {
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

/// The fifo at `path` and the `CARGO_MAKEFLAGS` value naming it.
fn open_fifo(path: &Path) -> anyhow::Result<(File, String)> {
    use std::os::unix::fs::{FileTypeExt, OpenOptionsExt};
    let name = path.to_str().unwrap_or_default();
    // The flags are split at whitespace.
    anyhow::ensure!(
        !name.is_empty() && !name.contains(char::is_whitespace),
        "unusable fifo path {path:?}"
    );
    if !std::fs::metadata(path).is_ok_and(|m| m.file_type().is_fifo()) {
        std::fs::create_dir_all(path.parent().unwrap_or(Path::new("/")))?;
        let _ = std::fs::remove_file(path);
        let made = std::process::Command::new("mkfifo").arg(path).status()?;
        anyhow::ensure!(made.success(), "mkfifo {path:?} failed");
    }
    let fifo = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)?;
    Ok((fifo, format!("--jobserver-auth=fifo:{name}")))
}

impl Pool {
    /// Empties the fifo and puts `jobs` tokens in.
    fn refill(&mut self) {
        let Some(fifo) = self.fifo.as_mut() else {
            return;
        };
        let mut buf = [0u8; 256];
        while matches!(fifo.read(&mut buf), Ok(n) if n > 0) {}
        if let Err(e) = fifo.write_all(&vec![b'+'; self.jobs]) {
            tracing::warn!("build jobserver: refill: {e}");
        }
    }
}

/// `sccache` on PATH or where Homebrew and cargo install it (an app started from the Dock has a short PATH).
fn find_sccache(home: Option<&Path>) -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .chain(["/opt/homebrew/bin".into(), "/usr/local/bin".into()])
        .chain(home.map(|h| h.join(".cargo/bin")))
        .map(|dir| dir.join("sccache"))
        .find(|p| p.is_file())
}

/// The shim of one name. `@NAME@`, `@SHIM@` and `@LOCK@` are the name, its path and the prefix of its slots'
/// files, quoted; `@LIMIT@` is the number of slots and `@VAR@` the name's `IOTI_<NAME>_LOCK_HELD`, set for every
/// run below. It tries each slot without waiting (`lockf -t 0` on descriptor 9, which keeps the lock after
/// `lockf` exits), then again each second while all are taken, and runs the command without descriptor 9.
const SHIM: &str = r#"#!/bin/sh
# Written by IOTI (src-tauri/src/build_env.rs): its agents run at most @LIMIT@ @NAME@ at a time.
name=@NAME@
shim=@SHIM@
held=
if [ -z "$@VAR@" ]; then
    start=$(date +%s)
    waited=
    while [ -z "$held" ]; do
        i=1
        while [ "$i" -le @LIMIT@ ]; do
            exec 9>>@LOCK@.$i
            if /usr/bin/lockf -s -t 0 9; then
                held=1
                break
            fi
            i=$((i + 1))
        done
        if [ -z "$held" ]; then
            exec 9>&-
            waited=1
            sleep 1
        fi
    done
    [ -n "$waited" ] && echo "$name のロックを $(( $(date +%s) - start )) 秒待った" >&2
    export @VAR@=1
fi
set -f
IFS=:
for dir in $PATH; do
    if [ -n "$dir" ] && [ -f "$dir/$name" ] && [ -x "$dir/$name" ] && ! [ "$dir/$name" -ef "$shim" ]; then
        [ -n "$held" ] || exec "$dir/$name" "$@"
        "$dir/$name" "$@" 9>&-
        exit
    fi
done
echo "$name: not found on PATH" >&2
exit 127
"#;

/// A command name a shim can stand for: a file name of letters, digits and `._+-`, not hidden.
pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._+-".contains(c))
}

/// Writes `<dir>/bin/<name>` for each of `limits`, taking the slots `<dir>/<name>-lock.<i>`, and removes every
/// other file of `<dir>/bin`. Invalid names and limits of 0 are left out.
fn write_shims(dir: &Path, limits: &[CommandLimit]) -> anyhow::Result<()> {
    use anyhow::Context;
    use std::os::unix::fs::PermissionsExt;
    let quote = |s: &str| format!("'{}'", s.replace('\'', r"'\''"));
    let path = |p: &Path| {
        let s = p
            .to_str()
            .with_context(|| format!("non-UTF-8 path {p:?}"))?;
        anyhow::Ok(quote(s))
    };
    let bin = dir.join("bin");
    std::fs::create_dir_all(&bin)?;
    let limits: Vec<&CommandLimit> = limits
        .iter()
        .filter(|l| valid_name(&l.name) && l.limit > 0)
        .collect();
    for CommandLimit { name, limit } in &limits {
        let shim = bin.join(name);
        let var: String = name
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() {
                    c.to_ascii_uppercase()
                } else {
                    '_'
                }
            })
            .collect();
        let script = SHIM
            .replace("@NAME@", &quote(name))
            .replace("@SHIM@", &path(&shim)?)
            .replace("@LOCK@", &path(&dir.join(format!("{name}-lock")))?)
            .replace("@LIMIT@", &limit.to_string())
            .replace("@VAR@", &format!("IOTI_{var}_LOCK_HELD"));
        // Renamed into place: a command starting now runs the old shim or the new one, never half of one.
        let tmp = bin.join(format!(".{name}.tmp"));
        std::fs::write(&tmp, script)?;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
        std::fs::rename(&tmp, &shim)?;
    }
    for entry in std::fs::read_dir(&bin)? {
        let entry = entry?;
        if !limits.iter().any(|l| entry.file_name() == *l.name) {
            std::fs::remove_file(entry.path())?;
        }
    }
    Ok(())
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
    use std::ffi::OsStr;
    use std::process::Stdio;

    #[test]
    fn refill_leaves_exactly_jobs_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let (fifo, flags) = open_fifo(&dir.path().join("js")).unwrap();
        assert!(flags.starts_with("--jobserver-auth=fifo:/"));
        let mut pool = Pool {
            jobs: 3,
            running: 0,
            fifo: Some(fifo),
            vars: Vec::new(),
        };
        pool.refill();
        // A killed build took two tokens with it; the next refill restores three, not four.
        let mut two = [0u8; 2];
        pool.fifo.as_mut().unwrap().read_exact(&mut two).unwrap();
        pool.refill();
        let mut buf = [0u8; 16];
        assert_eq!(pool.fifo.as_mut().unwrap().read(&mut buf).unwrap(), 3);
    }

    #[test]
    fn a_path_with_a_space_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        assert!(open_fifo(&dir.path().join("Application Support/js")).is_err());
    }

    fn limits(l: &[(&str, usize)]) -> Vec<CommandLimit> {
        l.iter()
            .map(|(name, limit)| CommandLimit {
                name: name.to_string(),
                limit: *limit,
            })
            .collect()
    }

    /// The shims of `cargo` (at most `cargo` at a time) and `xcodebuild` (1) at `<dir>/build/bin`, put before
    /// fakes at `<dir>/real` that print their arguments, make a file then sleep (`sleep <file> <s>`) or run a
    /// cargo below them (`nest`). Returns the `PATH`.
    fn shim(dir: &Path, cargo: usize) -> OsString {
        use std::os::unix::fs::PermissionsExt;
        let real = dir.join("real");
        std::fs::create_dir_all(&real).unwrap();
        let fake = "#!/bin/sh\ncase $1 in\nsleep) touch \"$2\"; sleep \"$3\" ;;\nnest) cargo echo inner ;;\n\
                    *) echo \"real $*\" ;;\nesac\n";
        for name in ["cargo", "xcodebuild"] {
            std::fs::write(real.join(name), fake).unwrap();
            std::fs::set_permissions(real.join(name), std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
        write_shims(
            &dir.join("build"),
            &limits(&[("cargo", cargo), ("xcodebuild", 1)]),
        )
        .unwrap();
        let rest = std::env::var_os("PATH").unwrap_or_default();
        let first = [dir.join("build/bin"), real];
        std::env::join_paths(first.into_iter().chain(std::env::split_paths(&rest))).unwrap()
    }

    /// `command` in bash as an agent's `bash` runs it: in a group of its own, with `PATH`. The tests may
    /// themselves run under the shim, whose variable would let every cargo through.
    fn bash(path: &OsStr, command: &str) -> std::process::Command {
        use std::os::unix::process::CommandExt;
        let mut c = std::process::Command::new("bash");
        c.arg("-c")
            .arg(command)
            .env("PATH", path)
            .env_remove("IOTI_CARGO_LOCK_HELD")
            .env_remove("IOTI_XCODEBUILD_LOCK_HELD")
            .process_group(0);
        c
    }

    /// `command` started in the background with its output piped.
    fn spawn(path: &OsStr, command: &str) -> std::process::Child {
        bash(path, command)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    }

    /// Kills the group of `child`, as `bash` does on timeout or cancel.
    fn kill(child: &std::process::Child) {
        unsafe { libc::killpg(child.id() as libc::pid_t, libc::SIGKILL) };
    }

    /// The output of `child`, which must end within 20 s.
    fn output(mut child: std::process::Child) -> (String, String, bool) {
        let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while child.try_wait().unwrap().is_none() {
            if std::time::Instant::now() > end {
                kill(&child);
                panic!("the command did not end");
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let out = child.wait_with_output().unwrap();
        let text = |b: Vec<u8>| String::from_utf8(b).unwrap();
        (text(out.stdout), text(out.stderr), out.status.success())
    }

    fn run(path: &OsStr, command: &str) -> (String, String, bool) {
        output(spawn(path, command))
    }

    fn until_exists(file: &Path) {
        let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while !file.exists() {
            assert!(std::time::Instant::now() < end, "{file:?} never came");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    fn is_wait_line(err: &str, name: &str) -> bool {
        err.starts_with(&format!("{name} のロックを "))
            && err.ends_with(" 秒待った\n")
            && err.lines().count() == 1
    }

    #[test]
    fn agents_find_the_shim_and_dev_servers_do_not() {
        let dir = tempfile::tempdir().unwrap();
        let before = std::env::var_os("PATH");
        let path = shim(dir.path(), 1);
        let shim = dir.path().join("build/bin/cargo");
        assert_eq!(
            run(&path, "command -v cargo").0.trim(),
            shim.to_str().unwrap()
        );
        // A dev server runs bash with the app's own environment (and its own variables), left as it was.
        assert_eq!(std::env::var_os("PATH"), before);
        let out = std::process::Command::new("bash")
            .args(["-c", "command -v cargo"])
            .output()
            .unwrap();
        assert_ne!(
            String::from_utf8(out.stdout).unwrap().trim(),
            shim.to_str().unwrap()
        );
    }

    #[test]
    fn the_shim_runs_the_next_cargo_on_path_and_never_itself() {
        let dir = tempfile::tempdir().unwrap();
        let path = shim(dir.path(), 1);
        // Taking a free slot says nothing, however slow the machine is.
        assert_eq!(
            run(&path, "cargo fmt --all 'a b'; echo $?"),
            ("real fmt --all a b\n0\n".into(), String::new(), true)
        );
        assert_eq!(
            run(&path, "cargo; echo $?; cargo nest; exit 3"),
            ("real \n0\nreal echo inner\n".into(), String::new(), false)
        );
        // Its own directory twice and a link to it, but no other cargo: an error, not a loop.
        let bin = dir.path().join("build/bin");
        let link = dir.path().join("link");
        std::fs::create_dir_all(&link).unwrap();
        std::os::unix::fs::symlink(bin.join("cargo"), link.join("cargo")).unwrap();
        let path =
            std::env::join_paths([&bin, &bin, &link, Path::new("/usr/bin"), Path::new("/bin")])
                .unwrap();
        let (_, err, ok) = run(&path, "cargo build");
        assert!(!ok);
        assert_eq!(err, "cargo: not found on PATH\n");
    }

    #[test]
    fn the_exit_status_of_the_command_comes_back() {
        let dir = tempfile::tempdir().unwrap();
        let path = shim(dir.path(), 1);
        std::fs::write(
            dir.path().join("real/cargo"),
            "#!/bin/sh\necho \"$@\"; exit 75\n",
        )
        .unwrap();
        assert_eq!(
            run(&path, "cargo a 'b c'; echo $?"),
            ("a b c\n75\n".into(), String::new(), true)
        );
    }

    #[test]
    fn a_second_cargo_waits_and_says_how_long() {
        let dir = tempfile::tempdir().unwrap();
        let path = shim(dir.path(), 1);
        let held = dir.path().join("held");
        let first = spawn(&path, &format!("cargo sleep {} 3", held.display()));
        until_exists(&held);
        let start = std::time::Instant::now();
        let (out, err, ok) = run(&path, "cargo test");
        assert!(
            start.elapsed() >= std::time::Duration::from_secs(1),
            "{err}"
        );
        assert!(ok);
        assert_eq!(out, "real test\n");
        assert!(is_wait_line(&err, "cargo"), "{err}");
        // The first did not wait: nothing said.
        assert_eq!(output(first), (String::new(), String::new(), true));
    }

    #[test]
    fn a_limit_of_two_runs_two_and_the_third_waits_for_a_freed_slot() {
        let dir = tempfile::tempdir().unwrap();
        let path = shim(dir.path(), 2);
        let file = |name: &str| dir.path().join(name);
        let sleep = |name: &str| spawn(&path, &format!("cargo sleep {} 60", file(name).display()));
        let a = sleep("a");
        let b = sleep("b");
        // Both run at once.
        until_exists(&file("a"));
        until_exists(&file("b"));
        let c = sleep("c");
        std::thread::sleep(std::time::Duration::from_millis(2500));
        assert!(!file("c").exists(), "a third cargo ran beside two");
        // Killing one frees its slot for the third.
        kill(&a);
        until_exists(&file("c"));
        for child in [&b, &c] {
            kill(child);
        }
        assert!(!output(a).2);
        assert_eq!(output(b).1, "");
        let (_, err, _) = output(c);
        assert!(is_wait_line(&err, "cargo"), "{err}");
    }

    #[test]
    fn a_cargo_under_a_cargo_does_not_wait_for_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = shim(dir.path(), 1);
        assert_eq!(
            run(&path, "cargo nest"),
            ("real echo inner\n".into(), String::new(), true)
        );
    }

    #[test]
    fn killing_the_group_frees_the_lock() {
        let dir = tempfile::tempdir().unwrap();
        let path = shim(dir.path(), 1);
        let held = dir.path().join("held");
        let first = spawn(&path, &format!("cargo sleep {} 60", held.display()));
        until_exists(&held);
        kill(&first);
        output(first);
        let start = std::time::Instant::now();
        let (out, err, ok) = run(&path, "cargo build");
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
        assert_eq!((out.as_str(), err.as_str(), ok), ("real build\n", "", true));
    }

    #[test]
    fn each_name_has_a_lock_of_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let path = shim(dir.path(), 1);
        let held = dir.path().join("held");
        let first = spawn(&path, &format!("cargo sleep {} 60", held.display()));
        until_exists(&held);
        let start = std::time::Instant::now();
        let ran = run(&path, "xcodebuild -scheme x");
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
        kill(&first);
        output(first);
        assert_eq!(ran, ("real -scheme x\n".into(), String::new(), true));
    }

    #[test]
    fn a_changed_list_rewrites_the_shims_and_drops_the_others() {
        let dir = tempfile::tempdir().unwrap();
        write_shims(dir.path(), &limits(&[("cargo", 1), ("xcodebuild", 1)])).unwrap();
        write_shims(
            dir.path(),
            &limits(&[
                ("xcodebuild", 3),
                ("rustc", 0),
                ("../up", 1),
                (".hidden", 1),
                ("a b", 1),
                ("", 1),
            ]),
        )
        .unwrap();
        let left: Vec<_> = std::fs::read_dir(dir.path().join("bin"))
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(left, ["xcodebuild"]);
        assert!(!dir.path().join("up").exists());
        let script = std::fs::read_to_string(dir.path().join("bin/xcodebuild")).unwrap();
        assert!(script.contains("-le 3 ]"), "{script}");
        assert!(valid_name("rustc") && valid_name("g++") && valid_name("swift-build"));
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
        assert_eq!(moved, limits(&[("cargo", 1), ("xcodebuild", 1)]));
        assert_eq!(get(SERIAL_KEY), None);
        // A value set since is kept; the old key goes anyway.
        set(SERIAL_KEY, r#"["swift"]"#);
        migrate_serial(&conn).unwrap();
        let kept: Vec<CommandLimit> = serde_json::from_str(&get(LIMITS_KEY).unwrap()).unwrap();
        assert_eq!(kept, moved);
        assert_eq!(get(SERIAL_KEY), None);
    }
}
