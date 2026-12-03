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
//! - One run at a time of each command named in [`SERIAL_KEY`] (default `cargo`): `PATH` starts with
//!   `<build>/bin`, where [`write_shims`] puts for each name a shim that takes `<build>/<name>-lock` with
//!   `/usr/bin/lockf` and execs the next `<name>` on `PATH`: with the jobserver alone, the cargos of parallel
//!   tasks still ran side by side and made the machine heavy. Each name has a lock of its own. The wait counts
//!   in the command's timeout; killing the group kills `lockf` and so frees the lock. The shim sets
//!   `IOTI_<NAME>_LOCK_HELD`, so a cargo run under a cargo (a build script, a test) does not wait for itself.
//!   Dev servers and the user's `tauri dev` do not get this `PATH`.
//!
//! A command killed on timeout or cancel loses the tokens its processes held. No command running means no
//! token is in use, so the pool is filled again each time the last one ends.
//!
//! Settings: `build_jobs`, number of tokens; unset = cores - 2. Read at start and when saved ([`apply`]).
//! `serial_commands`, the names run one at a time; written at start and when saved ([`apply_serial`]).
//! Nothing is set before [`init`] (tests).

use std::ffi::OsString;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use ioti_core::Core;

pub const JOBS_KEY: &str = "build_jobs";
pub const SERIAL_KEY: &str = "serial_commands";
const SCCACHE_SIZE: &str = "4G";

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

/// Makes the jobserver, the shims of [`SERIAL_KEY`] and finds sccache. Called once at app start.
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
    apply_serial(core);
    let path = std::env::var_os("PATH").unwrap_or_default();
    match std::env::join_paths(std::iter::once(dir.join("bin")).chain(std::env::split_paths(&path)))
    {
        Ok(path) => pool.vars.push(("PATH", path)),
        Err(e) => tracing::warn!("serial commands: {e}"),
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

/// Writes the shims of the names in [`SERIAL_KEY`] and removes the others.
pub fn apply_serial(core: &Core) {
    let names = core
        .db
        .setting::<Vec<String>>(SERIAL_KEY)
        .ok()
        .flatten()
        .unwrap_or_else(|| vec!["cargo".into()]);
    if let Err(e) = write_shims(&build_dir(core), &names) {
        tracing::warn!("serial commands: {e:#}");
    }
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

/// The shim of one name. `@NAME@`, `@SHIM@` and `@LOCK@` are the name, its path and the lock file's, quoted;
/// `@VAR@` is the name's `IOTI_<NAME>_LOCK_HELD`: `since:<epoch>` from the shim waiting at `lockf` to the one
/// it runs, then `1` for every run below.
const SHIM: &str = r#"#!/bin/sh
# Written by IOTI (src-tauri/src/build_env.rs): its agents run one @NAME@ at a time.
name=@NAME@
shim=@SHIM@
case $@VAR@ in
'') @VAR@=since:$(date +%s) exec /usr/bin/lockf -k @LOCK@ "$shim" "$@" ;;
since:*)
    waited=$(( $(date +%s) - ${@VAR@#since:} ))
    [ "$waited" -gt 0 ] && echo "$name のロックを $waited 秒待った" >&2 ;;
esac
export @VAR@=1
set -f
IFS=:
for dir in $PATH; do
    if [ -n "$dir" ] && [ -f "$dir/$name" ] && [ -x "$dir/$name" ] && ! [ "$dir/$name" -ef "$shim" ]; then
        exec "$dir/$name" "$@"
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

/// Writes `<dir>/bin/<name>` for each of `names`, each taking `<dir>/<name>-lock`, and removes every other
/// file of `<dir>/bin`. Invalid names are left out.
fn write_shims(dir: &Path, names: &[String]) -> anyhow::Result<()> {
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
    let names: Vec<&str> = names
        .iter()
        .map(|n| n.as_str())
        .filter(|n| valid_name(n))
        .collect();
    for name in &names {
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
            .replace("@VAR@", &format!("IOTI_{var}_LOCK_HELD"));
        // Renamed into place: a command starting now runs the old shim or the new one, never half of one.
        let tmp = bin.join(format!(".{name}.tmp"));
        std::fs::write(&tmp, script)?;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
        std::fs::rename(&tmp, &shim)?;
    }
    for entry in std::fs::read_dir(&bin)? {
        let entry = entry?;
        if !names.iter().any(|n| entry.file_name() == **n) {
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

    /// The shims of `cargo` and `xcodebuild` at `<dir>/build/bin`, put before fakes at `<dir>/real` that print
    /// their arguments, make a file then sleep (`sleep <file> <s>`) or run a cargo below them (`nest`).
    /// Returns the `PATH`.
    fn shim(dir: &Path) -> OsString {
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
        write_shims(&dir.join("build"), &["cargo".into(), "xcodebuild".into()]).unwrap();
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

    /// The output of `child`, which must end within 20 s.
    fn output(mut child: std::process::Child) -> (String, String, bool) {
        let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while child.try_wait().unwrap().is_none() {
            if std::time::Instant::now() > end {
                unsafe { libc::killpg(child.id() as libc::pid_t, libc::SIGKILL) };
                panic!("the command did not end");
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let out = child.wait_with_output().unwrap();
        let text = |b: Vec<u8>| String::from_utf8(b).unwrap();
        (text(out.stdout), text(out.stderr), out.status.success())
    }

    fn run(path: &OsStr, command: &str) -> (String, String, bool) {
        output(
            bash(path, command)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        )
    }

    fn until_exists(file: &Path) {
        let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while !file.exists() {
            assert!(std::time::Instant::now() < end, "{file:?} never came");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    #[test]
    fn agents_find_the_shim_and_dev_servers_do_not() {
        let dir = tempfile::tempdir().unwrap();
        let before = std::env::var_os("PATH");
        let path = shim(dir.path());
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
        let path = shim(dir.path());
        assert_eq!(
            run(&path, "cargo fmt --all 'a b'"),
            ("real fmt --all a b\n".into(), String::new(), true)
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
    fn a_second_cargo_waits_and_says_how_long() {
        let dir = tempfile::tempdir().unwrap();
        let path = shim(dir.path());
        let held = dir.path().join("held");
        let first = bash(&path, &format!("cargo sleep {} 3", held.display()))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        until_exists(&held);
        let start = std::time::Instant::now();
        let (out, err, ok) = run(&path, "cargo test");
        assert!(
            start.elapsed() >= std::time::Duration::from_secs(1),
            "{err}"
        );
        assert!(ok);
        assert_eq!(out, "real test\n");
        assert!(
            err.starts_with("cargo のロックを ")
                && err.ends_with(" 秒待った\n")
                && err.lines().count() == 1,
            "{err}"
        );
        // The first did not wait: nothing said.
        assert_eq!(output(first), (String::new(), String::new(), true));
    }

    #[test]
    fn a_cargo_under_a_cargo_does_not_wait_for_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = shim(dir.path());
        assert_eq!(
            run(&path, "cargo nest"),
            ("real echo inner\n".into(), String::new(), true)
        );
    }

    #[test]
    fn killing_the_group_frees_the_lock() {
        let dir = tempfile::tempdir().unwrap();
        let path = shim(dir.path());
        let held = dir.path().join("held");
        let mut first = bash(&path, &format!("cargo sleep {} 60", held.display()))
            .spawn()
            .unwrap();
        until_exists(&held);
        // What `bash` does on timeout or cancel.
        unsafe { libc::killpg(first.id() as libc::pid_t, libc::SIGKILL) };
        first.wait().unwrap();
        let start = std::time::Instant::now();
        let (out, err, ok) = run(&path, "cargo build");
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
        assert_eq!((out.as_str(), err.as_str(), ok), ("real build\n", "", true));
    }

    #[test]
    fn each_name_has_a_lock_of_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let path = shim(dir.path());
        let held = dir.path().join("held");
        let mut first = bash(&path, &format!("cargo sleep {} 60", held.display()))
            .spawn()
            .unwrap();
        until_exists(&held);
        let start = std::time::Instant::now();
        let ran = run(&path, "xcodebuild -scheme x");
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
        unsafe { libc::killpg(first.id() as libc::pid_t, libc::SIGKILL) };
        first.wait().unwrap();
        assert_eq!(ran, ("real -scheme x\n".into(), String::new(), true));
    }

    #[test]
    fn a_changed_list_rewrites_the_shims_and_drops_the_others() {
        let dir = tempfile::tempdir().unwrap();
        let names = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        write_shims(dir.path(), &names(&["cargo", "xcodebuild"])).unwrap();
        write_shims(
            dir.path(),
            &names(&["xcodebuild", "../up", ".hidden", "a b", ""]),
        )
        .unwrap();
        let left: Vec<_> = std::fs::read_dir(dir.path().join("bin"))
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(left, ["xcodebuild"]);
        assert!(!dir.path().join("up").exists());
        assert!(valid_name("rustc") && valid_name("g++") && valid_name("swift-build"));
    }
}
