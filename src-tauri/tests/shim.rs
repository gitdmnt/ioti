//! The shims of `app_lib::shim` as the agents' commands meet them: the real `ioti` executable under the names of
//! the commands it stands for, first on the `PATH` of a `bash`, in front of stand-ins that only print.

use std::env::consts::EXE_SUFFIX;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use app_lib::shim::{self, CommandLimit};
use ioti_platform::process::{self, Tree};

/// What stands for the real `cargo` and `xcodebuild`: prints its arguments, makes a file then sleeps
/// (`sleep <file> <s>`), or runs a cargo or an xcodebuild below it (`nest`, `nest-xcodebuild`, and `run`, as
/// `bun run reload` runs `bun scripts/reload.ts`; `nest-node`, as npm runs node), or prints its niceness and that of
/// a program it runs (`nice`).
const STAND_IN: &str = r#"case $1 in
nice) ps -o nice= -p $$; sh -c 'ps -o nice= -p $$' ;;
sleep) touch "$2"; sleep "$3" ;;
nest|run) cargo echo inner ;;
nest-xcodebuild) xcodebuild echo inner ;;
nest-node) node echo inner ;;
*) echo "real $*" ;;
esac"#;

/// The shims of the limited commands at `<dir>/build/bin`, the stand-ins at `<dir>/real`.
struct Shims {
    dir: tempfile::TempDir,
    /// The `PATH` an agent's command gets: the shims, the stand-ins, then the test's own.
    path: OsString,
    /// The file the shims append their waits to.
    waits: PathBuf,
    /// The database [`Shims::waits`] moves them to (`command_waits`), as the app does.
    db: PathBuf,
    runs: AtomicUsize,
}

/// A command started in the background, its output in files.
struct Run {
    tree: Tree,
    out: PathBuf,
    err: PathBuf,
}

impl Shims {
    /// At most `cargo` runs of cargo at a time, and one of xcodebuild.
    fn new(cargo: usize) -> Self {
        Self::of(&[("cargo", cargo), ("xcodebuild", 1)])
    }

    /// The shims of the names of `limits`.
    fn of(limits: &[(&str, usize)]) -> Self {
        // Beside the executable, so that the shims are links of it and not copies.
        let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
        let real = dir.path().join("real");
        std::fs::create_dir_all(&real).unwrap();
        for (name, _) in limits {
            process::script(&real.join(name), STAND_IN).unwrap();
        }
        let limits: Vec<_> = limits
            .iter()
            .map(|(name, limit)| CommandLimit {
                name: (*name).into(),
                limit: *limit,
            })
            .collect();
        let exe = Path::new(env!("CARGO_BIN_EXE_ioti"));
        shim::write(&dir.path().join("build"), &limits, exe).unwrap();
        let db = dir.path().join("harness.db");
        rusqlite::Connection::open(&db)
            .unwrap()
            .execute_batch(include_str!("../schema/36_command_waits.sql"))
            .unwrap();
        let rest = std::env::var_os("PATH").unwrap_or_default();
        let first = [dir.path().join("build").join("bin"), real];
        let path =
            std::env::join_paths(first.into_iter().chain(std::env::split_paths(&rest))).unwrap();
        Self {
            waits: dir.path().join("command-waits.jsonl"),
            dir,
            path,
            db,
            runs: AtomicUsize::new(0),
        }
    }

    fn file(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn bin(&self) -> PathBuf {
        self.dir.path().join("build").join("bin")
    }

    fn shim(&self, name: &str) -> PathBuf {
        self.bin().join(format!("{name}{EXE_SUFFIX}"))
    }

    /// `command` in bash with the `PATH` of an agent's command. The tests may themselves run under a shim, whose
    /// variable would let every command through.
    fn bash(&self, command: &str) -> Command {
        let mut c = process::command(process::bash());
        c.arg("-c")
            .arg(command)
            .env("PATH", &self.path)
            .env(shim::WAITS_FILE_VAR, &self.waits)
            .env_remove(shim::HELD_VAR);
        c
    }

    /// Starts `command` as an agent's `bash` starts one: at the head of a process tree of its own.
    fn start(&self, mut command: Command) -> Run {
        let n = self.runs.fetch_add(1, Ordering::Relaxed);
        let (out, err) = (
            self.file(&format!("out.{n}")),
            self.file(&format!("err.{n}")),
        );
        command
            .stdin(Stdio::null())
            .stdout(std::fs::File::create(&out).unwrap())
            .stderr(std::fs::File::create(&err).unwrap());
        Run {
            tree: Tree::spawn(command).unwrap(),
            out,
            err,
        }
    }

    fn spawn(&self, command: &str) -> Run {
        self.start(self.bash(command))
    }

    /// A cargo that makes `file` once it runs, then sleeps.
    fn sleep(&self, file: &Path, seconds: u32) -> Run {
        self.sleep_as("cargo", file, seconds)
    }

    /// A `name` that makes `file` once it runs, then sleeps.
    fn sleep_as(&self, name: &str, file: &Path, seconds: u32) -> Run {
        // The path goes by the environment: written into the command, bash would read its `\` on Windows.
        let mut c = self.bash(&format!("{name} sleep \"$FILE\" {seconds}"));
        c.env("FILE", file);
        self.start(c)
    }

    fn run(&self, command: &str) -> (String, String, bool) {
        self.spawn(command).output()
    }

    /// (command, wait ms) of each run the shims wrote, in order, once moved from their file to the database.
    fn waits(&self) -> Vec<(String, i64)> {
        let mut c = rusqlite::Connection::open(&self.db).unwrap();
        shim::import_waits(&mut c, &self.waits).unwrap();
        assert!(!self.waits.exists());
        let mut st = c
            .prepare("SELECT command, wait_ms FROM command_waits ORDER BY ts, rowid")
            .unwrap();
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }
}

impl Run {
    /// Kills the whole tree, as `bash` does on timeout or cancel.
    fn kill(&self) {
        self.tree.handle().kill();
    }

    /// What it wrote to stdout and stderr and whether it succeeded. It must end within 20 s.
    fn output(mut self) -> (String, String, bool) {
        let (ended, wait) = mpsc::channel::<()>();
        let tree = self.tree.handle();
        let watchdog = std::thread::spawn(move || {
            let late =
                wait.recv_timeout(Duration::from_secs(20)) == Err(mpsc::RecvTimeoutError::Timeout);
            if late {
                tree.kill();
            }
            late
        });
        let status = self.tree.wait().unwrap();
        drop(ended);
        assert!(!watchdog.join().unwrap(), "the command did not end");
        let text = |file: &Path| std::fs::read_to_string(file).unwrap();
        (text(&self.out), text(&self.err), status.success())
    }
}

fn until_exists(file: &Path) {
    let end = Instant::now() + Duration::from_secs(20);
    while !file.exists() {
        assert!(Instant::now() < end, "{file:?} never came");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn is_wait_line(err: &str, name: &str) -> bool {
    err.starts_with(&format!("{name} のロックを "))
        && err.ends_with(" 秒待った\n")
        && err.lines().count() == 1
}

#[test]
fn an_agent_s_bash_finds_the_shim_first() {
    let shims = Shims::new(1);
    let mut c = shims.bash(r#"[ "$(command -v cargo)" -ef "$SHIM" ] && echo the shim"#);
    c.env("SHIM", shims.shim("cargo"));
    assert_eq!(
        shims.start(c).output(),
        ("the shim\n".into(), String::new(), true)
    );
}

#[test]
fn the_shim_runs_the_next_cargo_on_path_and_never_itself() {
    let shims = Shims::new(1);
    // Taking a free slot says nothing, however slow the machine is.
    assert_eq!(
        shims.run("cargo fmt --all 'a b'; echo $?"),
        ("real fmt --all a b\n0\n".into(), String::new(), true)
    );
    assert_eq!(
        shims.run("cargo; echo $?; cargo nest; exit 3"),
        ("real \n0\nreal echo inner\n".into(), String::new(), false)
    );
    // Its own directory twice and (where links can be made) a link to it, but no other cargo: an error and the
    // exit code of a command that is not there, not a loop.
    let mut dirs = vec![shims.bin(), shims.bin()];
    if ioti_platform::fs::symlinks_allowed(shims.dir.path()) {
        let link = shims.file("link");
        std::fs::create_dir_all(&link).unwrap();
        let name = shims.shim("cargo");
        ioti_platform::fs::symlink(&name, link.join(name.file_name().unwrap())).unwrap();
        dirs.push(link);
    }
    let mut alone = process::command(shims.shim("cargo"));
    alone
        .arg("build")
        .env("PATH", std::env::join_paths(dirs).unwrap())
        .env_remove(shim::HELD_VAR);
    let out = alone.output().unwrap();
    assert_eq!(out.status.code(), Some(127));
    assert_eq!(
        String::from_utf8(out.stderr).unwrap(),
        "cargo: not found on PATH\n"
    );
}

#[test]
fn the_exit_status_of_the_command_comes_back() {
    let shims = Shims::new(1);
    process::script(&shims.file("real").join("cargo"), "echo \"$@\"; exit 75").unwrap();
    assert_eq!(
        shims.run("cargo a 'b c'; echo $?"),
        ("a b c\n75\n".into(), String::new(), true)
    );
}

#[test]
fn a_second_cargo_waits_and_says_how_long() {
    let shims = Shims::new(1);
    let held = shims.file("held");
    let first = shims.sleep(&held, 3);
    until_exists(&held);
    let start = Instant::now();
    let (out, err, ok) = shims.run("cargo test");
    assert!(start.elapsed() >= Duration::from_secs(1), "{err}");
    assert!(ok);
    assert_eq!(out, "real test\n");
    assert!(is_wait_line(&err, "cargo"), "{err}");
    // The first did not wait: nothing said.
    assert_eq!(first.output(), (String::new(), String::new(), true));
}

#[test]
fn each_run_records_how_long_it_waited_for_its_slot() {
    let shims = Shims::new(1);
    let held = shims.file("held");
    let first = shims.sleep(&held, 2);
    until_exists(&held);
    assert_eq!(shims.run("cargo test").1.lines().count(), 1);
    assert!(first.output().2);
    // A cargo under a cargo holds no slot of its own; another name keeps its own slots.
    assert!(shims.run("cargo nest").2);
    assert!(shims.run("xcodebuild -scheme x").2);
    let waits = shims.waits();
    let names: Vec<&str> = waits.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(
        names,
        ["cargo", "cargo", "cargo", "xcodebuild"],
        "{waits:?}"
    );
    // The first and the later ones found a slot free; the second waited for the first, a second at least.
    assert_eq!((waits[0].1, waits[2].1, waits[3].1), (0, 0, 0));
    assert!(waits[1].1 >= 1000, "{waits:?}");
}

#[test]
fn a_limit_of_two_runs_two_and_the_third_waits_for_a_freed_slot() {
    let shims = Shims::new(2);
    let (a, b) = (
        shims.sleep(&shims.file("a"), 60),
        shims.sleep(&shims.file("b"), 60),
    );
    // Both run at once.
    until_exists(&shims.file("a"));
    until_exists(&shims.file("b"));
    let c = shims.sleep(&shims.file("c"), 60);
    std::thread::sleep(Duration::from_millis(2500));
    assert!(!shims.file("c").exists(), "a third cargo ran beside two");
    // Killing one frees its slot for the third.
    a.kill();
    until_exists(&shims.file("c"));
    for run in [&b, &c] {
        run.kill();
    }
    assert!(!a.output().2);
    assert_eq!(b.output().1, "");
    let (_, err, _) = c.output();
    assert!(is_wait_line(&err, "cargo"), "{err}");
}

#[test]
fn a_cargo_under_a_cargo_does_not_wait_for_it() {
    let shims = Shims::new(1);
    assert_eq!(
        shims.run("cargo nest"),
        ("real echo inner\n".into(), String::new(), true)
    );
}

#[test]
fn a_command_under_a_shim_with_a_slot_takes_none_whatever_its_name() {
    let shims = Shims::new(1);
    // Another task's xcodebuild holds the only slot of xcodebuild: an xcodebuild under a cargo that holds its slot
    // runs at once all the same.
    let held = shims.file("held");
    let other = shims.sleep_as("xcodebuild", &held, 60);
    until_exists(&held);
    let start = Instant::now();
    let ran = shims.run("cargo nest-xcodebuild");
    assert!(start.elapsed() < Duration::from_secs(5));
    other.kill();
    other.output();
    assert_eq!(ran, ("real echo inner\n".into(), String::new(), true));
    // Only the outer runs took a slot.
    assert_eq!(
        shims.waits(),
        [("xcodebuild".into(), 0), ("cargo".into(), 0)]
    );
}

#[test]
fn node_waits_for_npm_but_not_under_it_nor_for_cargo() {
    let shims = Shims::of(&[("npm", 1), ("node", 1), ("cargo", 1)]);
    // The node of an npm does not wait for the slot its npm holds.
    assert_eq!(
        shims.run("npm nest-node"),
        ("real echo inner\n".into(), String::new(), true)
    );
    let cargo_runs = shims.file("cargo-runs");
    let cargo = shims.sleep(&cargo_runs, 60);
    until_exists(&cargo_runs);
    let npm_runs = shims.file("npm-runs");
    let npm = shims.sleep_as("npm", &npm_runs, 2);
    until_exists(&npm_runs);
    let (out, err, ok) = shims.run("node x.js");
    assert_eq!((out.as_str(), ok), ("real x.js\n", true));
    assert!(is_wait_line(&err, "node"), "{err}");
    assert!(npm.output().2);
    cargo.kill();
    cargo.output();
    // Each run is recorded under the name it was called by.
    let waits = shims.waits();
    let names: Vec<&str> = waits.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(names, ["npm", "cargo", "npm", "node"], "{waits:?}");
    assert!(waits[3].1 >= 1000, "{waits:?}");
}

#[test]
fn killing_the_tree_frees_the_lock() {
    let shims = Shims::new(1);
    let held = shims.file("held");
    let first = shims.sleep(&held, 60);
    until_exists(&held);
    first.kill();
    first.output();
    let start = Instant::now();
    let (out, err, ok) = shims.run("cargo build");
    assert!(start.elapsed() < Duration::from_secs(5));
    assert_eq!((out.as_str(), err.as_str(), ok), ("real build\n", "", true));
}

#[test]
fn a_run_reload_takes_no_slot_and_nor_does_what_it_runs() {
    let shims = Shims::new(1);
    // Another task's tests hold the only slot: the dev runner's reload goes through at once all the same.
    let held = shims.file("held");
    let other = shims.sleep(&held, 60);
    until_exists(&held);
    let start = Instant::now();
    let ran = shims.run("cargo run reload rust");
    assert!(start.elapsed() < Duration::from_secs(5));
    other.kill();
    other.output();
    assert_eq!(ran, ("real echo inner\n".into(), String::new(), true));
    assert_eq!(shims.waits(), [("cargo".into(), 0)]);
}

#[test]
fn each_name_has_a_lock_of_its_own() {
    let shims = Shims::new(1);
    let held = shims.file("held");
    let first = shims.sleep(&held, 60);
    until_exists(&held);
    let start = Instant::now();
    let ran = shims.run("xcodebuild -scheme x");
    assert!(start.elapsed() < Duration::from_secs(5));
    first.kill();
    first.output();
    assert_eq!(ran, ("real -scheme x\n".into(), String::new(), true));
}

/// cargo and what it runs get a lower priority; another name keeps its own, and so does the bash that ran them.
/// Under a niceness of 10 or more (`nice -n 19 cargo test`) it is seen kept: run the test at 0 to see it lowered.
#[cfg(unix)]
#[test]
fn cargo_and_what_it_runs_get_a_lower_priority_and_other_commands_keep_theirs() {
    let shims = Shims::new(1);
    let (out, err, ok) =
        shims.run("ps -o nice= -p $$; cargo nice; xcodebuild nice; ps -o nice= -p $$");
    assert!(ok, "{err}");
    let nice: Vec<i32> = out.split_whitespace().map(|n| n.parse().unwrap()).collect();
    let own = nice[0];
    let low = own.max(10);
    assert_eq!(nice, [own, low, low, own, own, own], "{out}");
}
