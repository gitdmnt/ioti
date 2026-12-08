//! OWNER: CoreProjects. The shims that keep the agents' runs of a command to so many at a time
//! ([`crate::build_env`] puts them first on the `PATH` of every `bash` command and says why).
//!
//! The shim of `<name>` is the app's own executable under that name: `<build>/bin/<name>` (with the system's
//! suffix for programs), a hard link of the executable, or a copy where no link can be made ([`write`]). No shell,
//! no lock program: it runs the same way on every system. `main` calls [`run_if_shim`] before anything of the app
//! starts. A process whose executable is in a `bin` directory beside a `limits.json`, under another name than the
//! app's, is a shim: it takes one of the slots `<build>/<name>-lock.1` to `.<limit>` (a file lock, tried again each
//! second while all are taken), runs the next `<name>` on `PATH` with its own arguments, input and output, and
//! exits with its code. The lock is on a file only the shim has open: killing the tree (timeout, cancel) kills the
//! shim and so frees the slot. The shim sets `IOTI_<NAME>_LOCK_HELD` for the command, so a cargo run under a cargo
//! (a build script, a test) does not wait for itself. Each run that takes a slot is written to `command_waits` of the
//! database [`WAITS_DB_VAR`] names, with the time it waited for it ([`record_wait`]).
//!
//! The command is started without a console window: the agents' commands have their output in pipes, and the app
//! of a release build has no console to share on Windows.

use std::env::consts::EXE_SUFFIX;
use std::fs::File;
use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::Context as _;
use ioti_platform::{fs, process};

/// The name of the app's executable (`[[bin]]` in Cargo.toml): a file of this name is the app, never a shim.
const APP: &str = "ioti";
/// The limits as [`write`] leaves them for the shims, beside `bin`.
const LIMITS_FILE: &str = "limits.json";
/// The variable naming the app's database (`harness.db`) for [`record_wait`]; `build_env` sets it for every `bash`.
pub const WAITS_DB_VAR: &str = "IOTI_COMMAND_WAITS_DB";

/// At most `limit` runs of the command `name` at a time.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct CommandLimit {
    pub name: String,
    pub limit: usize,
}

/// A command name a shim can stand for: a file name of letters, digits and `._+-`, not hidden.
pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._+-".contains(c))
}

fn file_name(name: &str) -> String {
    format!("{name}{EXE_SUFFIX}")
}

/// Whether `shim` is the executable `exe` as it is now: a link of it, or a copy of it (`clone_tree` keeps the
/// length and the time).
fn is_current(shim: &Path, exe: &Path) -> bool {
    if let (Ok(a), Ok(b)) = (fs::file_id(shim), fs::file_id(exe))
        && a == b
    {
        return true;
    }
    match (std::fs::metadata(shim), std::fs::metadata(exe)) {
        (Ok(a), Ok(b)) => a.len() == b.len() && a.modified().ok() == b.modified().ok(),
        _ => false,
    }
}

/// Makes `<dir>/bin/<name>` a shim for each of `limits`, a hard link of `exe` (the app's executable) or a copy
/// where the file system makes no link, writes the limits to `<dir>/limits.json` and removes every other file of
/// `<dir>/bin`. Invalid names, the app's own name and limits of 0 are left out. A shim that is `exe` already is
/// left alone: Windows does not replace the file of a program that runs.
pub fn write(dir: &Path, limits: &[CommandLimit], exe: &Path) -> anyhow::Result<()> {
    let bin = dir.join("bin");
    std::fs::create_dir_all(&bin)?;
    let limits: Vec<&CommandLimit> = limits
        .iter()
        .filter(|l| valid_name(&l.name) && !l.name.eq_ignore_ascii_case(APP) && l.limit > 0)
        .collect();
    // Renamed into place: a shim starting now reads the old limits or the new ones, never half a file. Before
    // the links, so a new shim finds its limit.
    let tmp = dir.join(format!(".{LIMITS_FILE}.tmp"));
    std::fs::write(&tmp, serde_json::to_vec(&limits)?)?;
    std::fs::rename(&tmp, dir.join(LIMITS_FILE))?;
    for l in &limits {
        let shim = bin.join(file_name(&l.name));
        if is_current(&shim, exe) {
            continue;
        }
        // Renamed into place as well: a command starting now runs the old shim or the new one.
        let tmp = bin.join(format!(".{}.tmp", l.name));
        let _ = std::fs::remove_file(&tmp);
        if std::fs::hard_link(exe, &tmp).is_err() {
            fs::clone_tree(exe, &tmp)
                .with_context(|| format!("copying {} to {}", exe.display(), tmp.display()))?;
        }
        std::fs::rename(&tmp, &shim).with_context(|| format!("replacing {}", shim.display()))?;
    }
    for entry in std::fs::read_dir(&bin)? {
        let entry = entry?;
        if !limits
            .iter()
            .any(|l| entry.file_name() == *file_name(&l.name))
        {
            std::fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

/// The command name of the executable `exe`: its file name without the system's suffix for programs (`cargo` of
/// `cargo.exe`; not the file stem, which would cut `python3.12` short).
fn name_of(exe: &Path) -> Option<&str> {
    let file = exe.file_name()?.to_str()?;
    let cut = file.len().checked_sub(EXE_SUFFIX.len())?;
    let (name, suffix) = file.split_at_checked(cut)?;
    suffix.eq_ignore_ascii_case(EXE_SUFFIX).then_some(name)
}

/// `<dir>` and `<name>` when `exe` is a shim: `<dir>/bin/<name>` beside `<dir>/limits.json`, not named as the app.
fn shim_of(exe: &Path) -> Option<(&Path, &str)> {
    let name = name_of(exe)?;
    let bin = exe.parent()?;
    let dir = bin.parent()?;
    (!name.eq_ignore_ascii_case(APP)
        && bin.file_name()? == "bin"
        && dir.join(LIMITS_FILE).is_file())
    .then_some((dir, name))
}

/// In the app, returns at once. In a shim, runs the command the shim stands for and ends the process with its
/// code: nothing of the app starts.
pub fn run_if_shim() {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    if let Some((dir, name)) = shim_of(&exe) {
        std::process::exit(run(&exe, dir, name));
    }
}

/// The limit of `name` in `<dir>/limits.json`. None for a shim left behind after its name left the list (the
/// file of a running program cannot always be removed): it lets every run through.
fn limit_of(dir: &Path, name: &str) -> Option<CommandLimit> {
    let json = std::fs::read(dir.join(LIMITS_FILE)).ok()?;
    let limits: Vec<CommandLimit> = serde_json::from_slice(&json).ok()?;
    limits
        .into_iter()
        .find(|l| l.name.eq_ignore_ascii_case(name))
}

/// One of the slots `<dir>/<name>-lock.<i>`, locked, when one is free. The system drops the lock when the file
/// closes, which is also when this process is killed.
fn take_slot(dir: &Path, limit: &CommandLimit) -> Option<File> {
    (1..=limit.limit).find_map(|i| {
        let slot = File::options()
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join(format!("{}-lock.{i}", limit.name)))
            .ok()?;
        slot.try_lock().is_ok().then_some(slot)
    })
}

/// `IOTI_<NAME>_LOCK_HELD`: set for everything that runs under a shim of `name` that holds a slot.
fn held_var(name: &str) -> String {
    let name: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .collect();
    format!("IOTI_{name}_LOCK_HELD")
}

/// The shim of `name`, whose executable is `exe` in `<dir>/bin`: waits for a slot, runs the command, and returns
/// the exit code to end with.
fn run(exe: &Path, dir: &Path, name: &str) -> i32 {
    let var = held_var(name);
    // The slot is held until this process ends. The command below does not get the file: std opens files so that
    // no child inherits them (close-on-exec on Unix, a handle that is not inheritable on Windows). So the slot
    // is free as soon as the shim is gone, whatever the command left running.
    let mut slot = None;
    if std::env::var_os(&var).is_none()
        && let Some(limit) = limit_of(dir, name)
    {
        let start = Instant::now();
        let mut waited = false;
        slot = loop {
            if let Some(slot) = take_slot(dir, &limit) {
                break Some(slot);
            }
            waited = true;
            std::thread::sleep(Duration::from_secs(1));
        };
        let wait = if waited {
            start.elapsed()
        } else {
            Duration::ZERO
        };
        record_wait(&limit.name, wait);
        if waited {
            eprintln!("{} のロックを {} 秒待った", limit.name, wait.as_secs());
        }
    }
    // The next one on `PATH` that is not this executable under any of its names (the shim's directory twice on
    // `PATH`, a link to the shim).
    let next = fs::file_id(exe).ok().and_then(|own| {
        process::find_all(name)
            .into_iter()
            .find(|found| fs::file_id(found).is_ok_and(|id| id != own))
    });
    let Some(program) = next else {
        eprintln!("{name}: not found on PATH");
        return 127;
    };
    let mut command = process::command(&program);
    command.args(std::env::args_os().skip(1));
    if slot.is_some() {
        command.env(&var, "1");
    }
    match command.status() {
        // No code: a signal ended it, which a shell reports as 128 + the signal.
        Ok(status) => status
            .code()
            .unwrap_or_else(|| 128 + process::exit_signal(&status).unwrap_or(0)),
        Err(e) => {
            eprintln!("{name}: {}: {e}", program.display());
            126
        }
    }
}

/// Writes a run of `name` that waited `wait` for its slot to `command_waits` of the database [`WAITS_DB_VAR`]
/// names. Nothing without the variable; a failure (no such database or table, a lock held too long) is dropped
/// rather than said, so the command's output stays its own. A run killed while it waits is never written.
fn record_wait(name: &str, wait: Duration) {
    let Some(db) = std::env::var_os(WAITS_DB_VAR) else {
        return;
    };
    let insert = || -> rusqlite::Result<()> {
        // No create: a database that is not there is not made.
        let c =
            rusqlite::Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        c.busy_timeout(Duration::from_secs(2))?;
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64);
        c.execute(
            "INSERT INTO command_waits (ts, command, wait_ms) VALUES (?1, ?2, ?3)",
            rusqlite::params![ts, name, wait.as_millis() as i64],
        )?;
        Ok(())
    };
    let _ = insert();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limits(l: &[(&str, usize)]) -> Vec<CommandLimit> {
        l.iter()
            .map(|(name, limit)| CommandLimit {
                name: name.to_string(),
                limit: *limit,
            })
            .collect()
    }

    fn files(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_changed_list_rewrites_the_shims_and_drops_the_others() {
        let tmp = tempfile::tempdir().unwrap();
        let (dir, exe) = (tmp.path().join("build"), tmp.path().join("app"));
        std::fs::write(&exe, "the app").unwrap();
        write(&dir, &limits(&[("cargo", 1), ("xcodebuild", 1)]), &exe).unwrap();
        assert_eq!(
            files(&dir.join("bin")),
            [file_name("cargo"), file_name("xcodebuild")]
        );
        write(
            &dir,
            &limits(&[
                ("xcodebuild", 3),
                ("rustc", 0),
                ("../up", 1),
                (".hidden", 1),
                ("a b", 1),
                ("", 1),
                (APP, 1),
            ]),
            &exe,
        )
        .unwrap();
        assert_eq!(files(&dir.join("bin")), [file_name("xcodebuild")]);
        assert!(!dir.join("up").exists());
        let shim = dir.join("bin").join(file_name("xcodebuild"));
        assert_eq!(fs::file_id(&shim).unwrap(), fs::file_id(&exe).unwrap());
        assert_eq!(
            limit_of(&dir, "xcodebuild"),
            Some(limits(&[("xcodebuild", 3)]).remove(0))
        );
        assert_eq!(limit_of(&dir, "cargo"), None);
        assert!(valid_name("rustc") && valid_name("g++") && valid_name("swift-build"));

        // Another build of the app takes the place of the shim.
        let newer = tmp.path().join("newer");
        std::fs::write(&newer, "the app, built again").unwrap();
        write(&dir, &limits(&[("xcodebuild", 3)]), &newer).unwrap();
        assert_eq!(fs::file_id(&shim).unwrap(), fs::file_id(&newer).unwrap());
        assert_eq!(files(&dir.join("bin")), [file_name("xcodebuild")]);
        // Where no link can be made the shim is a copy, which is told by the length and the time it keeps.
        let copy = tmp.path().join("copy");
        fs::clone_tree(&newer, &copy).unwrap();
        assert!(is_current(&copy, &newer) && !is_current(&copy, &exe));
    }

    #[test]
    fn a_shim_is_told_by_its_place_and_its_name() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("build");
        let at = |name: &str| dir.join("bin").join(file_name(name));
        assert_eq!(name_of(&at("python3.12")), Some("python3.12"));
        // No list of limits beside `bin`: an app that happens to be installed in a `bin`.
        assert_eq!(shim_of(&at("cargo")), None);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(LIMITS_FILE), "[]").unwrap();
        assert_eq!(shim_of(&at("cargo")), Some((dir.as_path(), "cargo")));
        assert_eq!(shim_of(&at(APP)), None);
        assert_eq!(shim_of(&dir.join(file_name("cargo"))), None);
        assert_eq!(held_var("swift-build"), "IOTI_SWIFT_BUILD_LOCK_HELD");
    }
}
