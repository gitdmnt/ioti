//! OWNER: CoreProjects. The shims that keep the agents' runs of a command to so many at a time
//! ([`crate::build_env`] puts them first on the `PATH` of every `bash` command and says why).
//!
//! The shim of `<name>` is the app's own executable under that name: `<build>/bin/<name>` (with the system's
//! suffix for programs), a hard link of the executable, or a copy where no link can be made ([`write`]). No shell,
//! no lock program: it runs the same way on every system. `main` calls [`run_if_shim`] before anything of the app
//! starts. A process whose executable is in a `bin` directory beside a `limits.json`, under another name than the
//! app's, is a shim: it takes one of the slots `<build>/<name>-lock.1` to `.<limit>` (a file lock, tried again each
//! second while all are taken), runs the next `<name>` on `PATH` with its own arguments, input and output, and
//! exits with its code. The names of [`NODE_FAMILY`] share the slots `node-lock.<i>`. The lock is on a file only the shim has open: killing the tree (timeout, cancel) kills the
//! shim and so frees the slot. The shim sets [`HELD_VAR`] for the command, so a command run under a shim that
//! holds a slot (a build script or a test under cargo, a node under npm) takes no slot, whatever its name: it
//! would wait for itself, or hold a second slot while its own waits for the first. A `run reload` takes no slot
//! ([`takes_no_slot`]) and sets the variable too. Each run that takes a slot is
//! appended to the file [`WAITS_FILE_VAR`] names, with the time it waited for it ([`record_wait`]); the app
//! moves the lines to `command_waits` ([`import_waits`]). The shim never opens the database: its write would
//! wait for the app's transactions and fail them (SQLITE_BUSY_SNAPSHOT).
//!
//! The command is started without a console window: the agents' commands have their output in pipes, and the app
//! of a release build has no console to share on Windows. cargo, and only cargo, is started at a lower priority
//! than the other programs ([`command_for`]); what it runs keeps that priority.

use std::env::consts::EXE_SUFFIX;
use std::fs::File;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use anyhow::Context as _;
use ioti_platform::{fs, process};

/// The name of the app's executable (`[[bin]]` in Cargo.toml): a file of this name is the app, never a shim.
const APP: &str = "ioti";
/// The limits as [`write`] leaves them for the shims, beside `bin`.
const LIMITS_FILE: &str = "limits.json";
/// The variable naming the file of waits (one JSON [`Wait`] per line) for [`record_wait`]; `build_env` sets it
/// for every `bash`.
pub const WAITS_FILE_VAR: &str = "IOTI_COMMAND_WAITS_FILE";
/// Set for everything that runs under a shim that holds a slot, or under a `run reload` ([`takes_no_slot`]).
pub const HELD_VAR: &str = "IOTI_COMMAND_SLOT_HELD";

/// The commands that share one set of slots, `node-lock.<i>`: npm and npx run node, and an `npm run`, an `npx` and
/// a `node` side by side would be three of them. Their one limit is the smallest among those listed
/// ([`limit_of`]); a name not listed has no shim, so it runs freely and counts for nothing.
const NODE_FAMILY: [&str; 5] = ["node", "npm", "npx", "bun", "bunx"];

/// One run that took a slot: a line of the file of [`WAITS_FILE_VAR`], a row of `command_waits`.
#[derive(Debug, PartialEq, serde::Serialize, serde::Deserialize)]
struct Wait {
    /// When the slot was taken, unix ms.
    ts: i64,
    command: String,
    wait_ms: i64,
}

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

fn in_node_family(name: &str) -> bool {
    NODE_FAMILY.iter().any(|n| n.eq_ignore_ascii_case(name))
}

/// The limit of `name` in `<dir>/limits.json`, for a name of [`NODE_FAMILY`] the smallest of those listed. None for a shim left behind after its name left the list (the
/// file of a running program cannot always be removed): it lets every run through.
fn limit_of(dir: &Path, name: &str) -> Option<CommandLimit> {
    let json = std::fs::read(dir.join(LIMITS_FILE)).ok()?;
    let limits: Vec<CommandLimit> = serde_json::from_slice(&json).ok()?;
    let mut own = limits
        .iter()
        .find(|l| l.name.eq_ignore_ascii_case(name))?
        .clone();
    if in_node_family(name) {
        let family = limits.iter().filter(|l| in_node_family(&l.name));
        own.limit = family.map(|l| l.limit).min()?;
    }
    Some(own)
}

/// One of the slots `<dir>/<name>-lock.<i>` (`node-lock.<i>` for [`NODE_FAMILY`]), locked, when one is free. The
/// system drops the lock when the file closes, which is also when this process is killed.
fn take_slot(dir: &Path, limit: &CommandLimit) -> Option<File> {
    let slots = if in_node_family(&limit.name) {
        "node"
    } else {
        &limit.name
    };
    (1..=limit.limit).find_map(|i| {
        let slot = File::options()
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join(format!("{slots}-lock.{i}")))
            .ok()?;
        slot.try_lock().is_ok().then_some(slot)
    })
}

/// A slot of `name` from `<dir>`, waited for while all are taken, and the run written with its wait
/// ([`record_wait`]). None, at once, when `nested` (the shim runs under one that holds a slot) or `name` has no
/// limit.
fn slot_for(dir: &Path, name: &str, nested: bool) -> Option<File> {
    if nested {
        return None;
    }
    let limit = limit_of(dir, name)?;
    let start = Instant::now();
    let mut waited = false;
    let slot = loop {
        if let Some(slot) = take_slot(dir, &limit) {
            break slot;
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
    Some(slot)
}

/// `<name> run reload …`, this repository's `bun run reload [web|rust]`: a request to the dev runner that is over
/// in a moment. Queued behind another task's tests or build it waited as long, and a `reload rust` of the main
/// agent that waited so left the app unrestarted for many minutes. It takes no slot, and nor does what it runs.
fn takes_no_slot(args: &[std::ffi::OsString]) -> bool {
    matches!(args, [run, script, ..] if run == "run" && script == "reload")
}

/// The shim of `name`, whose executable is `exe` in `<dir>/bin`: waits for a slot, runs the command, and returns
/// the exit code to end with.
fn run(exe: &Path, dir: &Path, name: &str) -> i32 {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let free = takes_no_slot(&args);
    // The slot is held until this process ends. The command below does not get the file: std opens files so that
    // no child inherits them (close-on-exec on Unix, a handle that is not inheritable on Windows). So the slot
    // is free as soon as the shim is gone, whatever the command left running.
    let slot = slot_for(dir, name, free || std::env::var_os(HELD_VAR).is_some());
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
    let mut command = command_for(name, &program);
    command.args(&args);
    if slot.is_some() || free {
        command.env(HELD_VAR, "1");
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

/// The niceness the shim gives cargo on Unix: that of `nice` without `-n`.
#[cfg(unix)]
const CARGO_NICE: libc::c_int = 10;

/// The command the shim of `name` runs `program` with. cargo's, and so every rustc, build script and test it runs
/// and the sccache server one of them starts, runs at a lower priority than the other programs: the agents'
/// builds take what the user and the app leave of the cores. Niceness [`CARGO_NICE`] on Unix (a higher one is
/// kept), the class below normal on Windows; not the background policy of macOS (`taskpolicy -b`), which keeps a
/// process on the efficiency cores.
fn command_for(name: &str, program: &Path) -> Command {
    let mut command = process::command(program);
    if name.eq_ignore_ascii_case("cargo") {
        lower_priority(&mut command);
    }
    command
}

/// On Unix the shim lowers its own priority, which the command inherits: the shim only waits for it.
#[cfg(unix)]
fn lower_priority(_command: &mut Command) {
    // SAFETY: system calls on this process, with no pointers. A -1 that is an error of getpriority sets the same
    // niceness.
    unsafe {
        if libc::getpriority(libc::PRIO_PROCESS as _, 0) < CARGO_NICE {
            libc::setpriority(libc::PRIO_PROCESS as _, 0, CARGO_NICE);
        }
    }
}

#[cfg(windows)]
fn lower_priority(command: &mut Command) {
    use std::os::windows::process::CommandExt as _;
    // `process::command` set CREATE_NO_WINDOW, which this call replaces, so it is given again.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
    command.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
}

/// Appends a run of `name` that waited `wait` for its slot to the file [`WAITS_FILE_VAR`] names. Nothing without
/// the variable; a failure is dropped rather than said, so the command's output stays its own. A run killed while
/// it waits is never written.
fn record_wait(name: &str, wait: Duration) {
    if let Some(file) = std::env::var_os(WAITS_FILE_VAR) {
        let _ = append_wait(Path::new(&file), name, wait);
    }
}

/// Appends the line of a run to `file`, made when missing, in one write to a file opened for appending: the
/// lines of shims that write at once do not mix.
fn append_wait(file: &Path, name: &str, wait: Duration) -> anyhow::Result<()> {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64);
    let mut line = serde_json::to_vec(&Wait {
        ts,
        command: name.into(),
        wait_ms: wait.as_millis() as i64,
    })?;
    line.push(b'\n');
    File::options()
        .append(true)
        .create(true)
        .open(file)?
        .write_all(&line)?;
    Ok(())
}

/// `<file>.importing`: the lines [`import_waits`] has taken from `file`.
fn taken_of(file: &Path) -> PathBuf {
    let mut taken = file.as_os_str().to_owned();
    taken.push(".importing");
    taken.into()
}

/// Moves the runs the shims appended to `file` into `command_waits` and returns how many. The file is renamed
/// before it is read, so a shim writing meanwhile makes a new one for the next import; the renamed file is
/// removed once its rows are committed. One an import left behind (a failure, the app ended) is read first, and
/// `file` the next time. Lines that are not a run are skipped.
pub fn import_waits(conn: &mut rusqlite::Connection, file: &Path) -> anyhow::Result<usize> {
    let taken = taken_of(file);
    if !taken.exists() {
        match std::fs::rename(file, &taken) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
            renamed => renamed?,
        }
    }
    let text = std::fs::read(&taken)?;
    let waits: Vec<Wait> = text
        .split(|b| *b == b'\n')
        .filter_map(|line| serde_json::from_slice(line).ok())
        .collect();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    {
        let mut insert =
            tx.prepare("INSERT INTO command_waits (ts, command, wait_ms) VALUES (?1, ?2, ?3)")?;
        for w in &waits {
            insert.execute(rusqlite::params![w.ts, w.command, w.wait_ms])?;
        }
    }
    tx.commit()?;
    std::fs::remove_file(&taken)?;
    Ok(waits.len())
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
    }

    #[test]
    fn a_command_under_a_held_slot_takes_none_whatever_its_name() {
        let tmp = tempfile::tempdir().unwrap();
        let (dir, exe) = (tmp.path().join("build"), tmp.path().join("app"));
        std::fs::write(&exe, "the app").unwrap();
        write(
            &dir,
            &limits(&[("npm", 1), ("node", 1), ("cargo", 1)]),
            &exe,
        )
        .unwrap();
        // npm takes the only slot of node: the node it runs goes on at once, without a slot of its own.
        let npm = slot_for(&dir, "npm", false);
        assert!(npm.is_some());
        let start = Instant::now();
        assert!(slot_for(&dir, "node", true).is_none());
        // Nor does a cargo under it, though the slot of cargo is taken by another task.
        let _other = slot_for(&dir, "cargo", false).unwrap();
        assert!(slot_for(&dir, "cargo", true).is_none());
        assert!(start.elapsed() < Duration::from_millis(500));
    }

    /// A slot of `name` under the limits written to `dir`, if one is free now.
    fn try_slot(dir: &Path, name: &str) -> Option<File> {
        take_slot(dir, &limit_of(dir, name).unwrap())
    }

    #[test]
    fn the_node_family_shares_one_slot_and_other_names_keep_their_own() {
        let tmp = tempfile::tempdir().unwrap();
        let exe = tmp.path().join("app");
        std::fs::write(&exe, "the app").unwrap();
        let mut all: Vec<_> = NODE_FAMILY.iter().map(|n| (*n, 1)).collect();
        all.extend([("cargo", 1), ("docker", 1)]);
        for first in NODE_FAMILY {
            // A directory of its own each round: a child another test forks meanwhile can hold the lock of the
            // slot dropped last round until it execs.
            let dir = tmp.path().join(first);
            write(&dir, &limits(&all), &exe).unwrap();
            let held = try_slot(&dir, first);
            assert!(held.is_some(), "{first}");
            for second in NODE_FAMILY {
                assert!(try_slot(&dir, second).is_none(), "{second} beside {first}");
            }
            let cargo = try_slot(&dir, "cargo");
            assert!(cargo.is_some() && try_slot(&dir, "docker").is_some());
            assert!(try_slot(&dir, "cargo").is_none());
        }
    }

    #[test]
    fn the_node_family_goes_by_the_smallest_limit_listed() {
        let tmp = tempfile::tempdir().unwrap();
        let (dir, exe) = (tmp.path().join("build"), tmp.path().join("app"));
        std::fs::write(&exe, "the app").unwrap();
        // bunx and npx are not listed: no shim, no limit. The 1 of cargo is no limit of the family.
        let list = [("node", 4), ("npm", 2), ("bun", 3), ("cargo", 1)];
        write(&dir, &limits(&list), &exe).unwrap();
        for name in ["node", "npm", "bun"] {
            assert_eq!(limit_of(&dir, name), Some(limits(&[(name, 2)]).remove(0)));
        }
        assert_eq!(limit_of(&dir, "npx"), None);
        assert!(slot_for(&dir, "bunx", false).is_none());
        let _two = [try_slot(&dir, "node"), try_slot(&dir, "bun")].map(Option::unwrap);
        assert!(try_slot(&dir, "npm").is_none() && try_slot(&dir, "node").is_none());
        // One of them alone in the list, not node: its own limit.
        write(&dir, &limits(&[("bun", 3), ("cargo", 1)]), &exe).unwrap();
        assert_eq!(limit_of(&dir, "bun"), Some(limits(&[("bun", 3)]).remove(0)));
        assert_eq!(limit_of(&dir, "node"), None);
    }

    #[test]
    fn a_reload_of_the_dev_runner_takes_no_slot() {
        let args = |a: &[&str]| {
            a.iter()
                .map(Into::into)
                .collect::<Vec<std::ffi::OsString>>()
        };
        assert!(takes_no_slot(&args(&["run", "reload", "rust"])));
        assert!(takes_no_slot(&args(&["run", "reload"])));
        assert!(!takes_no_slot(&args(&["run", "build"])));
        assert!(!takes_no_slot(&args(&["test", "reload"])));
        assert!(!takes_no_slot(&args(&["run"])));
        assert!(!takes_no_slot(&args(&[])));
    }

    #[test]
    fn the_waits_appended_reach_command_waits_once() {
        let (core, _llm, data) = crate::testutil::core(vec![], 100_000);
        let file = data.path().join("command-waits.jsonl");
        let rows = || {
            core.db
                .with(|c| {
                    let mut s =
                        c.prepare("SELECT command, wait_ms FROM command_waits ORDER BY rowid")?;
                    let rows = s
                        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(rows)
                })
                .unwrap()
        };
        let import = || core.db.with(|c| import_waits(c, &file)).unwrap();
        assert_eq!(import(), 0);
        append_wait(&file, "cargo", Duration::ZERO).unwrap();
        append_wait(&file, "node", Duration::from_millis(1500)).unwrap();
        // A line cut short (a shim killed as it wrote) is skipped.
        File::options()
            .append(true)
            .open(&file)
            .unwrap()
            .write_all(b"{\"ts\":1,\"comm\n")
            .unwrap();
        assert_eq!(import(), 2);
        assert!(!file.exists() && !taken_of(&file).exists());
        assert_eq!(rows(), [("cargo".into(), 0), ("node".into(), 1500)]);
        assert_eq!(import(), 0);

        // What an import left behind goes first; the file appended since, the next time.
        append_wait(&file, "cargo", Duration::from_millis(7)).unwrap();
        std::fs::rename(&file, taken_of(&file)).unwrap();
        append_wait(&file, "bun", Duration::ZERO).unwrap();
        assert_eq!(import(), 1);
        assert_eq!(import(), 1);
        assert_eq!(rows().len(), 4);
        assert_eq!(rows()[2..], [("cargo".into(), 7), ("bun".into(), 0)]);
    }
}
