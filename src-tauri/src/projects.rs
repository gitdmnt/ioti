//! OWNER: CoreProjects. A project is a named place to work: a git repository, its default branch, how tasks
//! are integrated into it, and what a new worktree carries over (docs/design-projects.md).

use std::path::{Component, Path, PathBuf};

use anyhow::{Context as _, bail};
use rusqlite::{OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use crate::tools::Turn;
use crate::worktree::git;
use ioti_core::scopes::{ScopeKind, ScopeRef, Section, Use, Visible};
use ioti_core::{Core, now_ms};

pub const INTEGRATE: [&str; 2] = ["local", "pr"];

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Project {
    pub id: i64,
    pub name: String,
    /// Canonical git toplevel.
    pub path: String,
    pub default_branch: String,
    /// Default way to integrate a task: `local` (rebase and fast-forward) or `pr`.
    pub integrate: String,
    /// Remote to push to (`origin` when it existed at registration).
    pub remote: Option<String>,
    /// `owner/name`, detected from the remote URL.
    pub github_repo: Option<String>,
    /// Relative paths cloned into a new worktree; empty = detected.
    pub carry: Vec<String>,
    /// The bot that holds the project memory.
    pub bot_id: Option<i64>,
    pub archived_at: Option<i64>,
    pub created_at: i64,
}

/// A project with the counts the settings list shows.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ProjectRow {
    #[serde(flatten)]
    pub project: Project,
    /// Tasks that are queued, thinking or working.
    pub running_tasks: i64,
    /// Tasks not started yet (`waiting`).
    pub waiting_tasks: i64,
    /// Tasks that hold a worktree.
    pub worktrees: i64,
    /// Branches left behind: tasks whose worktree is gone but whose branch is not.
    pub branches: i64,
}

/// What `check` found at a path, without registering it.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Check {
    /// `ok`: registers as it is. `init`: registers after `git init`. `refused`: see `reason`.
    pub status: String,
    pub reason: Option<String>,
    /// The path that would be registered (the git toplevel, or the directory `git init` runs in).
    pub path: Option<String>,
    /// The name it would get.
    pub name: Option<String>,
    /// `init` only: the files and bytes the first commit would hold (ignored names left out).
    #[serde(default)]
    pub files: Option<u64>,
    #[serde(default)]
    pub bytes: Option<u64>,
    /// `init` only: the directory does not exist yet and is made first.
    #[serde(default)]
    pub create_dir: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Created {
    pub project: Project,
    /// True when the directory was not a repository and `git init` ran.
    pub initialized: bool,
    /// True when the repository was registered before; `project` is that row, unchanged.
    #[serde(default)]
    pub existed: bool,
}

/// Fields `update` changes; `None` leaves the field as it is.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Patch {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub default_branch: Option<String>,
    #[serde(default)]
    pub integrate: Option<String>,
    #[serde(default)]
    pub carry: Option<Vec<String>>,
    /// Sets or clears `archived_at`.
    #[serde(default)]
    pub archived: Option<bool>,
}

const COLUMNS: &str = "id, name, path, default_branch, integrate, remote, github_repo, carry, bot_id, archived_at, created_at";

fn from_row(r: &Row) -> rusqlite::Result<Project> {
    let carry: String = r.get(7)?;
    Ok(Project {
        id: r.get(0)?,
        name: r.get(1)?,
        path: r.get(2)?,
        default_branch: r.get(3)?,
        integrate: r.get(4)?,
        remote: r.get(5)?,
        github_repo: r.get(6)?,
        carry: serde_json::from_str(&carry).unwrap_or_default(),
        bot_id: r.get(8)?,
        archived_at: r.get(9)?,
        created_at: r.get(10)?,
    })
}

/// The id and main checkout of every project not archived.
pub fn live_paths(core: &Core) -> anyhow::Result<Vec<(i64, PathBuf)>> {
    core.db.with(|c| {
        let mut st = c.prepare("SELECT id, path FROM projects WHERE archived_at IS NULL")?;
        let rows = st
            .query_map([], |r| {
                Ok((r.get::<_, i64>(0)?, PathBuf::from(r.get::<_, String>(1)?)))
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    })
}

/// Every project, archived ones included.
pub fn list(core: &Core) -> anyhow::Result<Vec<Project>> {
    core.db.with(|c| {
        let mut st = c.prepare(&format!("SELECT {COLUMNS} FROM projects ORDER BY id"))?;
        Ok(st
            .query_map([], from_row)?
            .collect::<rusqlite::Result<_>>()?)
    })
}

/// `list` with the task and worktree counts.
/// ponytail: the counts come from the tasks table; branches made outside the harness are not counted.
pub fn rows(core: &Core) -> anyhow::Result<Vec<ProjectRow>> {
    let projects = list(core)?;
    core.db.with(|c| {
        let mut st = c.prepare(
            "SELECT COALESCE(SUM(status IN ('queued', 'thinking', 'working')), 0),
                    COALESCE(SUM(status = 'waiting'), 0),
                    COALESCE(SUM(worktree IS NOT NULL), 0),
                    COALESCE(SUM(worktree IS NULL AND branch IS NOT NULL), 0)
             FROM tasks WHERE project_id = ?1",
        )?;
        projects
            .into_iter()
            .map(|project| {
                let (running_tasks, waiting_tasks, worktrees, branches) = st
                    .query_row([project.id], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
                    })?;
                Ok(ProjectRow {
                    project,
                    running_tasks,
                    waiting_tasks,
                    worktrees,
                    branches,
                })
            })
            .collect()
    })
}

pub fn get(core: &Core, id: i64) -> anyhow::Result<Project> {
    core.db
        .with(|c| {
            Ok(c.query_row(
                &format!("SELECT {COLUMNS} FROM projects WHERE id = ?1"),
                [id],
                from_row,
            )?)
        })
        .with_context(|| format!("project {id}"))
}

fn by_path(core: &Core, path: &str) -> anyhow::Result<Option<Project>> {
    core.db.with(|c| {
        Ok(c.query_row(
            &format!("SELECT {COLUMNS} FROM projects WHERE path = ?1"),
            [path],
            from_row,
        )
        .optional()?)
    })
}

/// A repository as found on disk.
struct Found {
    toplevel: PathBuf,
    default_branch: String,
    remote: Option<String>,
    github_repo: Option<String>,
}

/// `owner/name` of a GitHub remote URL (https, ssh or scp form).
pub fn github_repo_of(url: &str) -> Option<String> {
    let url = url.trim();
    let rest = [
        "https://github.com/",
        "http://github.com/",
        "ssh://git@github.com/",
        "git://github.com/",
        "git@github.com:",
    ]
    .iter()
    .find_map(|p| url.strip_prefix(p))?;
    let rest = rest.trim_end_matches('/');
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let (owner, name) = rest.split_once('/')?;
    (!owner.is_empty() && !name.is_empty() && !name.contains('/'))
        .then(|| format!("{owner}/{name}"))
}

/// Directories right under the home that hold things rather than one project (design 4.3): `git init` refuses
/// them, but not their subdirectories. Compared ignoring case, like the file system. The names of every system
/// together (`Movies` on macOS is `Videos` on Windows and Linux).
pub const STORAGE_DIRS: [&str; 9] = [
    "Desktop",
    "Documents",
    "Downloads",
    "Pictures",
    "Movies",
    "Videos",
    "Music",
    "Public",
    "Applications",
];
/// Directories under the home where the system and applications keep their own files, on macOS and on Windows:
/// no project is registered in them (design 4.1), like under a name starting with `.`. The app's data directory
/// and the worktrees are in one of them on every system.
const SYSTEM_DIRS: [&str; 2] = ["Library", "AppData"];
/// Directories right under the root of a drive (of any drive) where Windows and installed programs keep their
/// files, and `Users`, which holds every user's home. Outside the home, no project is registered in them or below
/// them (design 4.1). Compared ignoring case.
#[cfg(windows)]
const ROOT_SYSTEM_DIRS: &[&str] = &[
    "Windows",
    "Program Files",
    "Program Files (x86)",
    "ProgramData",
    "Users",
    "$Recycle.Bin",
    "$WinREAgent",
    "System Volume Information",
    "Recovery",
    "PerfLogs",
    "Boot",
    "Config.Msi",
    "Documents and Settings",
    "MSOCache",
];
/// Directories right under `/` where Linux and macOS keep the system, installed software and the users' homes.
/// Outside the home, no project is registered in them or below them (design 4.1). Compared ignoring case, as the
/// macOS file system does. Places for the user's own data (`/srv`, `/mnt/<disk>`, `/media/<disk>`,
/// `/Volumes/<disk>`, `/data`) are not in it.
#[cfg(not(windows))]
const ROOT_SYSTEM_DIRS: &[&str] = &[
    "bin",
    "sbin",
    "lib",
    "lib32",
    "lib64",
    "libx32",
    "usr",
    "etc",
    "var",
    "boot",
    "dev",
    "proc",
    "sys",
    "run",
    "opt",
    "root",
    "home",
    "Users",
    "snap",
    "nix",
    "lost+found",
    "System",
    "Library",
    "Applications",
    "private",
    "cores",
];
/// Names `git init` neither counts nor commits: they go into the new `.gitignore` when present.
pub const IGNORED: [&str; 9] = [
    "node_modules",
    "target",
    "dist",
    "build",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    ".DS_Store",
];
const MB: u64 = 1024 * 1024;
/// `git init` refuses a directory with more files than this, ignored names left out.
pub const INIT_MAX_FILES: u64 = 5_000;
/// Or with more bytes than this in total.
pub const INIT_MAX_BYTES: u64 = 200 * MB;
/// Or with one file larger than this.
pub const INIT_MAX_FILE_BYTES: u64 = 50 * MB;
/// How deep `git init` looks for repositories inside the directory.
const NESTED_GIT_DEPTH: usize = 4;
/// Nested repositories named in a refusal.
const NESTED_SHOWN: usize = 5;
/// Said with every refusal of `git init`.
const INIT_YOURSELF: &str = "If it should still be a project, run `git init` and make a first commit there yourself, then register it (a repository only needs the location rules)";

/// What registering a path does.
enum Plan {
    /// A git repository: register its toplevel.
    Repo(Found),
    /// Not in any repository: `git init` there first.
    Init(Init),
}

struct Init {
    dir: PathBuf,
    /// The directory does not exist and is made (one level).
    create_dir: bool,
    files: u64,
    bytes: u64,
    /// `.gitignore` lines for the ignored names present (`name/` for a directory).
    ignore: Vec<String>,
}

/// The user's home, canonical. Registration under it follows the home's rules, elsewhere the system's (design 4.1).
#[cfg(not(test))]
fn home(core: &Core) -> anyhow::Result<Option<PathBuf>> {
    let home = core
        .home
        .as_deref()
        .context("the system does not tell the home directory")?;
    Ok(Some(ioti_platform::fs::canonicalize(home)?))
}

/// Tests put their home at `<data_dir>/home`.
/// ponytail: a test that makes no such directory skips the location rules, so temp repos (under a `.tmp`
/// name) still register.
#[cfg(test)]
fn home(core: &Core) -> anyhow::Result<Option<PathBuf>> {
    Ok(ioti_platform::fs::canonicalize(core.data_dir.join("home")).ok())
}

/// `~` and `~/x` against the home.
fn expand(path: &str, home: Option<&Path>) -> PathBuf {
    use std::path::is_separator;
    match (home, path.strip_prefix('~')) {
        (Some(home), Some("")) => home.to_path_buf(),
        (Some(home), Some(rest)) if rest.starts_with(is_separator) => {
            home.join(rest.trim_start_matches(is_separator))
        }
        _ => PathBuf::from(path),
    }
}

fn is_named(name: &std::ffi::OsStr, wanted: &str) -> bool {
    name.to_string_lossy().eq_ignore_ascii_case(wanted)
}

/// Design 4.1 items 2 and 3. Under the home: not the home, no `.` name or system directory on the way. Outside
/// it: [`check_outside`].
fn check_place(dir: &Path, home: &Path) -> anyhow::Result<()> {
    let Ok(rel) = dir.strip_prefix(home) else {
        let temp = ioti_platform::fs::canonicalize(std::env::temp_dir()).ok();
        return check_outside(dir, temp.as_deref());
    };
    if rel.as_os_str().is_empty() {
        bail!(
            "{} is your home directory itself. Register a directory under it",
            dir.display()
        );
    }
    if let Some(c) = rel.components().find(|c| {
        let name = c.as_os_str();
        name.to_string_lossy().starts_with('.') || SYSTEM_DIRS.iter().any(|s| is_named(name, s))
    }) {
        bail!(
            "{} is inside {}, a hidden or system directory (names starting with `.`, `Library` and `AppData` are refused under the home). Pick a directory elsewhere",
            dir.display(),
            c.as_os_str().to_string_lossy()
        );
    }
    Ok(())
}

/// Design 4.1 item 2, outside the home: not the root of a drive or of the file system, not in or below one of the
/// [`ROOT_SYSTEM_DIRS`] (on any drive), no `.` name on the way. The system's temporary directory is let through
/// the list: it belongs to the user, and macOS keeps it under `/private/var`.
fn check_outside(dir: &Path, temp: Option<&Path>) -> anyhow::Result<()> {
    let mut names = dir.components().filter_map(|c| match c {
        Component::Normal(name) => Some(name),
        _ => None,
    });
    let Some(first) = names.next() else {
        bail!(
            "{} is the root of a drive or of the file system. Register a directory inside it",
            dir.display()
        );
    };
    if let Some(name) = std::iter::once(first)
        .chain(names)
        .find(|name| name.to_string_lossy().starts_with('.'))
    {
        bail!(
            "{} is inside {}, a hidden directory (names starting with `.` are refused). Pick another directory",
            dir.display(),
            name.to_string_lossy()
        );
    }
    let in_temp = temp.is_some_and(|t| dir.starts_with(t));
    if !in_temp && ROOT_SYSTEM_DIRS.iter().any(|s| is_named(first, s)) {
        bail!(
            "{} is inside {}, where the system, installed programs or the users' homes are kept. Outside your home, a project may be anywhere but in these directories right under the root of a drive ({}), at a drive's root itself, or under a name starting with `.`. Pick a directory of your own, under your home or on a data drive",
            dir.display(),
            first.to_string_lossy(),
            ROOT_SYSTEM_DIRS.join(", ")
        );
    }
    Ok(())
}

/// Design 4.3: not one of the storage folders right under the home.
fn check_storage(dir: &Path, home: &Path) -> anyhow::Result<()> {
    let rel = dir.strip_prefix(home).unwrap_or(dir);
    let mut parts = rel.components();
    if let (Some(first), None) = (parts.next(), parts.next())
        && let Some(name) = STORAGE_DIRS.iter().find(|s| is_named(first.as_os_str(), s))
    {
        bail!(
            "{} is your {name} folder itself; `git init` there would make everything in it one repository. Register a directory inside it instead. {INIT_YOURSELF}",
            dir.display()
        );
    }
    Ok(())
}

/// Owned by the user and writable (where directories have permission bits).
fn check_owner(dir: &Path) -> anyhow::Result<()> {
    if !ioti_platform::fs::owned_by_user(dir)? {
        bail!("{} belongs to another user. {INIT_YOURSELF}", dir.display());
    }
    let writable = ioti_platform::fs::mode(&std::fs::metadata(dir)?).is_none_or(|m| m & 0o200 != 0);
    if !writable {
        bail!("{} is not writable. {INIT_YOURSELF}", dir.display());
    }
    Ok(())
}

/// Directories below `dir` (down to `NESTED_GIT_DEPTH`) that hold a `.git`. Ignored names and symlinks are skipped.
fn nested_repos(dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut level = vec![dir.to_path_buf()];
    for _ in 0..NESTED_GIT_DEPTH {
        let mut next = Vec::new();
        for d in &level {
            let Ok(entries) = std::fs::read_dir(d) else {
                continue;
            };
            let mut subdirs: Vec<PathBuf> = entries
                .flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .filter(|e| !IGNORED.iter().any(|i| e.file_name() == *i) && e.file_name() != ".git")
                .map(|e| e.path())
                .collect();
            subdirs.sort();
            for sub in subdirs {
                if sub.join(".git").symlink_metadata().is_ok() {
                    found.push(sub);
                } else {
                    next.push(sub);
                }
            }
        }
        level = next;
    }
    found.sort();
    found
}

/// Counts what the first commit would hold and refuses past the limits. Symlinks count as files of no size.
fn measure(dir: &Path) -> anyhow::Result<Init> {
    let mut plan = Init {
        dir: dir.to_path_buf(),
        create_dir: false,
        files: 0,
        bytes: 0,
        ignore: Vec::new(),
    };
    let mut seen: Vec<(&'static str, bool)> = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let entries =
            std::fs::read_dir(&d).with_context(|| format!("cannot read {}", d.display()))?;
        for e in entries {
            let e = e?;
            let t = e.file_type()?;
            if let Some(&name) = IGNORED.iter().find(|i| e.file_name() == **i) {
                if !seen.iter().any(|(n, _)| *n == name) {
                    seen.push((name, t.is_dir()));
                }
                continue;
            }
            if t.is_dir() {
                stack.push(e.path());
                continue;
            }
            let len = if t.is_symlink() {
                0
            } else {
                e.metadata()?.len()
            };
            if len > INIT_MAX_FILE_BYTES {
                bail!(
                    "{} is {} MB; `git init` does not commit files over {} MB. {INIT_YOURSELF}",
                    e.path().display(),
                    len / MB,
                    INIT_MAX_FILE_BYTES / MB
                );
            }
            plan.files += 1;
            plan.bytes += len;
            if plan.files > INIT_MAX_FILES || plan.bytes > INIT_MAX_BYTES {
                bail!(
                    "{} holds more than {INIT_MAX_FILES} files or {} MB (counting stopped there), too much for `git init` to commit as it is. {INIT_YOURSELF}",
                    dir.display(),
                    INIT_MAX_BYTES / MB
                );
            }
        }
    }
    plan.ignore = IGNORED
        .iter()
        .filter_map(|name| {
            let (_, is_dir) = seen.iter().find(|(n, _)| n == name)?;
            Some(if *is_dir {
                format!("{name}/")
            } else {
                name.to_string()
            })
        })
        .collect();
    Ok(plan)
}

/// Looks at `path` and decides what registering it does. The error says why it cannot be a project.
/// `home` is `None` only in tests that skip the location rules.
fn inspect(path: &str, home: Option<&Path>) -> anyhow::Result<Plan> {
    let path = path.trim();
    if path.is_empty() {
        bail!("the path is empty");
    }
    let typed = expand(path, home);
    if !typed.is_absolute() {
        bail!("{path} is not an absolute path. Give the full path (or one starting with ~/)");
    }
    let (dir, create_dir) = match ioti_platform::fs::canonicalize(&typed) {
        Ok(dir) => (dir, false),
        Err(_) if typed.symlink_metadata().is_ok() => {
            bail!("{path} is a symbolic link that leads nowhere")
        }
        Err(_) => {
            // A missing directory is made, one level only, when its parent exists (design 4.3).
            let parent = typed
                .parent()
                .and_then(|p| ioti_platform::fs::canonicalize(p).ok())
                .filter(|p| p.is_dir());
            match (parent, typed.file_name()) {
                (Some(parent), Some(name)) => (parent.join(name), true),
                _ => bail!("{path} does not exist, and neither does its parent directory"),
            }
        }
    };
    if !create_dir && !dir.is_dir() {
        bail!("{} is not a directory", dir.display());
    }
    if let Some(home) = home {
        check_place(&dir, home)?;
    }
    if create_dir {
        let parent = dir.parent().unwrap_or(&dir);
        if let Ok(top) = git(parent, &["rev-parse", "--show-toplevel"]) {
            bail!(
                "{} does not exist and would be made inside the repository {top}. Register {top}, or pick a place outside it",
                dir.display()
            );
        }
        if let Some(home) = home {
            check_storage(&dir, home)?;
        }
        check_owner(parent)?;
        return Ok(Plan::Init(Init {
            dir,
            create_dir: true,
            files: 0,
            bytes: 0,
            ignore: Vec::new(),
        }));
    }
    if let Ok(toplevel) = git(&dir, &["rev-parse", "--show-toplevel"]) {
        let found = inspect_repo(ioti_platform::fs::canonicalize(toplevel)?)?;
        if let Some(home) = home {
            check_place(&found.toplevel, home)?;
        }
        return Ok(Plan::Repo(found));
    }
    // Not in a work tree. A bare repository or a git directory is no place for `git init`.
    if let Ok(bare) = git(&dir, &["rev-parse", "--is-bare-repository"]) {
        if bare == "true" {
            bail!("{} is a bare repository", dir.display());
        }
        bail!("{} is inside a git directory", dir.display());
    }
    if dir.join(".git").symlink_metadata().is_ok() {
        bail!(
            "{} has a .git that git does not read as a repository. Repair or remove it first",
            dir.display()
        );
    }
    if let Some(home) = home {
        check_storage(&dir, home)?;
    }
    let nested = nested_repos(&dir);
    if !nested.is_empty() {
        let shown: Vec<String> = nested
            .iter()
            .take(NESTED_SHOWN)
            .map(|p| p.display().to_string())
            .collect();
        let more = nested.len().saturating_sub(NESTED_SHOWN);
        bail!(
            "{} is no repository but holds git repositories: {}{}. Register one of them instead of the whole directory",
            dir.display(),
            shown.join(", "),
            if more > 0 {
                format!(" and {more} more")
            } else {
                String::new()
            }
        );
    }
    check_owner(&dir)?;
    Ok(Plan::Init(measure(&dir)?))
}

/// Design 4.1 items 5 to 7 for the repository at `toplevel` (canonical).
fn inspect_repo(toplevel: PathBuf) -> anyhow::Result<Found> {
    if git(&toplevel, &["rev-parse", "--is-bare-repository"])? == "true" {
        bail!("{} is a bare repository", toplevel.display());
    }
    // A linked worktree shares the `.git` of its main checkout.
    let common = git(
        &toplevel,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )?;
    let common = ioti_platform::fs::canonicalize(common)?;
    if common != toplevel.join(".git") {
        let main = common.parent().unwrap_or(&common);
        bail!(
            "{} is a linked worktree. Register its main checkout instead: {}",
            toplevel.display(),
            main.display()
        );
    }
    let (remote, github_repo) = read_remote(&toplevel)?;
    let origin_head = git(
        &toplevel,
        &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    )
    .ok()
    .and_then(|h| h.strip_prefix("origin/").map(str::to_string));
    let default_branch = match origin_head {
        Some(b) => b,
        None => git(&toplevel, &["symbolic-ref", "--short", "HEAD"]).map_err(|_| {
            anyhow::anyhow!(
                "{} has a detached HEAD and no origin/HEAD, so its default branch is unknown. Check out the default branch first",
                toplevel.display()
            )
        })?,
    };
    Ok(Found {
        toplevel,
        default_branch,
        remote,
        github_repo,
    })
}

/// The `origin` remote of a repository and its GitHub `owner/name`, as the repository has them now.
fn read_remote(dir: &Path) -> anyhow::Result<(Option<String>, Option<String>)> {
    let remote = git(dir, &["remote"])?
        .lines()
        .any(|r| r == "origin")
        .then(|| "origin".to_string());
    let github_repo = remote
        .as_deref()
        .and_then(|r| git(dir, &["remote", "get-url", r]).ok())
        .and_then(|url| github_repo_of(&url));
    Ok((remote, github_repo))
}

/// The directory name, with a number appended while another project has the name.
fn free_name(core: &Core, wanted: &str) -> anyhow::Result<String> {
    let taken = |name: &str| -> anyhow::Result<bool> {
        core.db.with(|c| {
            Ok(
                c.query_row("SELECT 1 FROM projects WHERE name = ?1", [name], |_| Ok(()))
                    .optional()?
                    .is_some(),
            )
        })
    };
    if !taken(wanted)? {
        return Ok(wanted.to_string());
    }
    for n in 2.. {
        let name = format!("{wanted}-{n}");
        if !taken(&name)? {
            return Ok(name);
        }
    }
    unreachable!()
}

fn dir_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "project".into())
}

/// Validates `path` without registering it (and without making anything).
pub fn check(core: &Core, path: &str) -> anyhow::Result<Check> {
    let home = home(core)?;
    Ok(match inspect(path, home.as_deref()) {
        Ok(Plan::Repo(found)) => {
            let path = found.toplevel.to_string_lossy().into_owned();
            let name = match by_path(core, &path)? {
                Some(p) => p.name,
                None => free_name(core, &dir_name(&found.toplevel))?,
            };
            Check {
                status: "ok".into(),
                path: Some(path),
                name: Some(name),
                ..Default::default()
            }
        }
        Ok(Plan::Init(init)) => Check {
            status: "init".into(),
            path: Some(init.dir.to_string_lossy().into_owned()),
            name: Some(free_name(core, &dir_name(&init.dir))?),
            files: Some(init.files),
            bytes: Some(init.bytes),
            create_dir: init.create_dir,
            ..Default::default()
        },
        Err(e) => Check {
            status: "refused".into(),
            reason: Some(format!("{e:#}")),
            ..Default::default()
        },
    })
}

/// The name a new project gets: `wanted` when free (taken is an error), else the directory name with a number.
fn new_name(core: &Core, wanted: Option<&str>, dir: &Path) -> anyhow::Result<String> {
    match wanted.map(str::trim).filter(|n| !n.is_empty()) {
        Some(n) => {
            if free_name(core, n)? != n {
                bail!("another project is already named {n}");
            }
            Ok(n.to_string())
        }
        None => free_name(core, &dir_name(dir)),
    }
}

/// What `git_init` made, so a failure can take it back.
#[derive(Default)]
struct Made {
    dir: bool,
    git: bool,
    gitignore: bool,
}

impl Made {
    /// Removes what was made, newest first. Best effort: the caller reports the first error.
    fn undo(&self, dir: &Path) {
        if self.git {
            let _ = std::fs::remove_dir_all(dir.join(".git"));
        }
        if self.gitignore {
            let _ = std::fs::remove_file(dir.join(".gitignore"));
        }
        if self.dir {
            // Only empty: anything someone put there meanwhile stays.
            let _ = std::fs::remove_dir(dir);
        }
    }
}

/// Design 4.3: (make the directory,) `git init -b main`, a `.gitignore` when there is none, and a first
/// commit of everything. On failure everything made here is removed again.
fn git_init(init: &Init, made: &mut Made) -> anyhow::Result<()> {
    let dir = &init.dir;
    if init.create_dir {
        std::fs::create_dir(dir).with_context(|| format!("cannot make {}", dir.display()))?;
        made.dir = true;
    }
    made.git = true;
    git(dir, &["init", "-q", "-b", "main"])?;
    let gitignore = dir.join(".gitignore");
    if gitignore.symlink_metadata().is_err() {
        let mut lines = vec![".DS_Store".to_string(), ".env".into(), ".env.*".into()];
        lines.extend(init.ignore.iter().filter(|l| *l != ".DS_Store").cloned());
        std::fs::write(&gitignore, lines.join("\n") + "\n")?;
        made.gitignore = true;
    }
    git(dir, &["add", "-A"])?;
    let mut args: Vec<&str> = Vec::new();
    let named = ["user.name", "user.email"]
        .iter()
        .all(|k| git(dir, &["config", k]).is_ok_and(|v| !v.is_empty()));
    if !named {
        args.extend(["-c", "user.name=IOTI", "-c", "user.email=harness@localhost"]);
    }
    // A signing prompt or a commit hook must not stop the first commit (the hooks would be the user's
    // global ones; the repository has none yet).
    args.extend([
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "--no-verify",
        "--allow-empty",
        "-m",
        "Initial commit",
    ]);
    git(dir, &args)?;
    Ok(())
}

fn insert(core: &Core, name: &str, found: &Found, bot_id: Option<i64>) -> anyhow::Result<Project> {
    let id = core.db.with(|c| {
        c.execute(
            "INSERT INTO projects (name, path, default_branch, remote, github_repo, bot_id, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![
                name,
                found.toplevel.to_string_lossy(),
                found.default_branch,
                found.remote,
                found.github_repo,
                bot_id,
                now_ms()
            ],
        )?;
        Ok(c.last_insert_rowid())
    })?;
    get(core, id)
}

/// Registers the repository at `path` (a subdirectory registers its toplevel); a directory in no repository
/// gets `git init` first (design 4.3). A repository that is already registered is returned as it is, so
/// calling this again is safe. `bot_id` holds the project memory. Sends no notification (see `register`).
pub fn create(
    core: &Core,
    path: &str,
    name: Option<&str>,
    bot_id: Option<i64>,
) -> anyhow::Result<Created> {
    let home = home(core)?;
    match inspect(path, home.as_deref())? {
        Plan::Repo(found) => {
            if let Some(project) = by_path(core, &found.toplevel.to_string_lossy())? {
                return Ok(Created {
                    project,
                    initialized: false,
                    existed: true,
                });
            }
            let name = new_name(core, name, &found.toplevel)?;
            Ok(Created {
                project: insert(core, &name, &found, bot_id)?,
                initialized: false,
                existed: false,
            })
        }
        Plan::Init(init) => {
            // The name is settled first, so a taken one does not leave a fresh repository behind.
            let name = new_name(core, name, &init.dir)?;
            let mut made = Made::default();
            let project = git_init(&init, &mut made)
                .and_then(|()| inspect_repo(init.dir.clone()))
                .and_then(|found| insert(core, &name, &found, bot_id));
            match project {
                Ok(project) => Ok(Created {
                    project,
                    initialized: true,
                    existed: false,
                }),
                Err(e) => {
                    made.undo(&init.dir);
                    Err(e.context(format!(
                        "git init in {} failed and was undone",
                        init.dir.display()
                    )))
                }
            }
        }
    }
}

/// `create` for a bot: a new project is announced (OS notification, design 4.1).
pub async fn register(
    core: &Core,
    path: &str,
    name: Option<&str>,
    bot_id: i64,
) -> anyhow::Result<Created> {
    let made = create(core, path, name, Some(bot_id))?;
    if !made.existed {
        crate::notify::project_registered(core, &made.project, made.initialized, bot_id).await;
    }
    Ok(made)
}

/// A carried path stays inside the repository.
fn check_carry(paths: &[String]) -> anyhow::Result<Vec<String>> {
    paths
        .iter()
        .map(|p| {
            p.trim()
                .trim_end_matches(std::path::is_separator)
                .to_string()
        })
        .filter(|p| !p.is_empty())
        .map(|p| {
            let inside = Path::new(&p)
                .components()
                .all(|c| matches!(c, Component::Normal(_)));
            if !inside {
                bail!("carry path {p:?} must be relative and stay inside the repository");
            }
            Ok(p)
        })
        .collect()
}

/// `pr` needs a GitHub remote and a logged-in `gh`.
fn check_pr(p: &Project) -> anyhow::Result<()> {
    if p.github_repo.is_none() {
        bail!(
            "project {} has no GitHub remote, so it cannot integrate by pull request",
            p.name
        );
    }
    let ok = ioti_platform::process::command("gh")
        .args(["auth", "status"])
        .output()
        .is_ok_and(|o| o.status.success());
    if !ok {
        bail!("`gh auth status` failed. Install the GitHub CLI and run `gh auth login` first");
    }
    Ok(())
}

/// Changes the given fields. The path cannot change.
pub fn update(core: &Core, id: i64, patch: &Patch) -> anyhow::Result<Project> {
    let mut p = get(core, id)?;
    // The remote follows the repository: one added or changed after registration counts.
    (p.remote, p.github_repo) = read_remote(Path::new(&p.path))?;
    if let Some(name) = &patch.name {
        let name = name.trim();
        if name.is_empty() {
            bail!("project name is empty");
        }
        if name != p.name && free_name(core, name)? != name {
            bail!("another project is already named {name}");
        }
        p.name = name.to_string();
    }
    if let Some(branch) = &patch.default_branch {
        let branch = branch.trim();
        let full = format!("refs/heads/{branch}");
        if git(
            Path::new(&p.path),
            &["rev-parse", "--verify", "--quiet", &full],
        )
        .is_err()
        {
            bail!("branch {branch} does not exist in {}", p.path);
        }
        p.default_branch = branch.to_string();
    }
    if let Some(integrate) = &patch.integrate {
        if !INTEGRATE.contains(&integrate.as_str()) {
            bail!("integrate must be local or pr");
        }
        if integrate == "pr" && p.integrate != "pr" {
            check_pr(&p)?;
        }
        p.integrate = integrate.clone();
    }
    if let Some(carry) = &patch.carry {
        p.carry = check_carry(carry)?;
    }
    match patch.archived {
        Some(true) if p.archived_at.is_none() => p.archived_at = Some(now_ms()),
        Some(false) => p.archived_at = None,
        _ => {}
    }
    core.db.with(|c| {
        c.execute(
            "UPDATE projects SET name = ?2, default_branch = ?3, integrate = ?4, carry = ?5, archived_at = ?6, remote = ?7, github_repo = ?8 WHERE id = ?1",
            rusqlite::params![
                id,
                p.name,
                p.default_branch,
                p.integrate,
                serde_json::to_string(&p.carry)?,
                p.archived_at,
                p.remote,
                p.github_repo
            ],
        )?;
        Ok(())
    })?;
    get(core, id)
}

/// Refuses while a task of the project is unfinished or still holds a worktree. The project's memories,
/// hooks and development servers go with it; finished tasks stay and lose their project.
pub fn delete(core: &Core, id: i64) -> anyhow::Result<()> {
    core.db.with(|c| {
        let (open, worktrees): (i64, i64) = c.query_row(
            "SELECT COALESCE(SUM(status IN ('waiting', 'queued', 'thinking', 'working')), 0),
                    COALESCE(SUM(worktree IS NOT NULL), 0)
             FROM tasks WHERE project_id = ?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if open > 0 {
            bail!("project {id} has {open} unfinished tasks; cancel them first");
        }
        if worktrees > 0 {
            bail!("project {id} has {worktrees} task worktrees; remove them first");
        }
        c.execute("DELETE FROM projects WHERE id = ?1", [id])?;
        Ok(())
    })?;
    ioti_core::scopes::forget(core, scope(id))?;
    crate::dev_servers::forget_project(core, id);
    Ok(())
}

/// The scope kind of a project (design-crate-split 5.3): its memory (seen by its lead bot), its skills and its tool
/// list (seen by the turns of its tasks).
pub const KIND: &str = ioti_core::scopes::PROJECT;

/// The project's scope.
pub fn scope(project_id: i64) -> ScopeRef {
    ScopeRef::new(KIND, project_id)
}

/// Projects whose lead bot is `bot_id`: (id, name).
pub fn led(core: &Core, bot_id: i64) -> anyhow::Result<Vec<(i64, String)>> {
    core.db.with(|c| {
        let mut stmt = c.prepare("SELECT id, name FROM projects WHERE bot_id = ?1 ORDER BY id")?;
        let rows = stmt.query_map([bot_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    })
}

pub(crate) struct ProjectScope;

impl ScopeKind for ProjectScope {
    fn name(&self) -> &'static str {
        KIND
    }

    /// Memory: the projects the turn's bot leads. Skills and tools: the project of the task whose thread it is.
    fn visible(&self, core: &Core, turn: &Turn<'_>, use_: Use) -> anyhow::Result<Vec<Visible>> {
        if use_ == Use::Memory {
            let Some(bot) = crate::bots::of_thread(core, turn.thread_id) else {
                return Ok(Vec::new());
            };
            return Ok(led(core, bot)?
                .into_iter()
                .map(|(id, name)| Visible::new(id, name))
                .collect());
        }
        let project: Option<(i64, String)> = core.db.with(|c| {
            Ok(c.query_row(
                "SELECT p.id, p.name FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.thread_id = ?1",
                [turn.thread_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
        })?;
        Ok(project
            .into_iter()
            .map(|(id, name)| Visible::new(id, name))
            .collect())
    }

    fn section(&self) -> Section {
        Section {
            order: 30,
            heading: "a project you lead (id: the project's)",
            prefix: false,
        }
    }

    /// The skill directories of every live project's main checkout.
    fn skill_roots(&self, core: &Core) -> anyhow::Result<Vec<crate::skills::Root>> {
        let projects = live_paths(core)?;
        Ok(crate::skills::project_roots(&projects))
    }

    fn check(&self, core: &Core, id: i64) -> anyhow::Result<()> {
        get(core, id).map(drop)
    }

    /// The worktree of the task whose thread it is (`skills::thread_tree`).
    fn worktree(&self, core: &Core, thread_id: i64) -> anyhow::Result<Option<crate::skills::Tree>> {
        core.db.with(|c| crate::skills::thread_tree(c, thread_id))
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::path::Path;
    use std::sync::Arc;

    use ioti_router::{Catalog, Llm, Model, ModelCost, ScriptedLlm};

    use super::*;
    use crate::worktree::tests::{sh, temp_repo};

    pub fn test_model() -> Model {
        Model {
            provider: "test".into(),
            id: "m".into(),
            name: "m".into(),
            api: "anthropic-messages".into(),
            base_url: String::new(),
            reasoning: false,
            input: vec!["text".into()],
            cost: ModelCost::default(),
            context_window: 200_000,
            max_tokens: 8_000,
            headers: Default::default(),
            kind: None,
        }
    }

    pub fn core_with(llm: Arc<dyn Llm>, data_dir: &Path) -> Arc<Core> {
        crate::testutil::open(
            data_dir.to_path_buf(),
            llm,
            Arc::new(Catalog::from_models(vec![test_model()])),
        )
        .unwrap()
    }

    fn core() -> (Arc<Core>, tempfile::TempDir) {
        let tmp = tempfile::tempdir().unwrap();
        (core_with(Arc::new(ScriptedLlm::default()), tmp.path()), tmp)
    }

    #[test]
    fn create_registers_the_toplevel_once() {
        let (core, _tmp) = core();
        let repo = temp_repo();
        sh(repo.path(), "mkdir -p sub/dir");
        let top = ioti_platform::fs::canonicalize(repo.path()).unwrap();

        let made = create(
            &core,
            &repo.path().join("sub/dir").to_string_lossy(),
            None,
            None,
        )
        .unwrap();
        let p = made.project;
        assert!(!made.initialized);
        assert_eq!(p.path, top.to_string_lossy());
        assert_eq!(p.name, top.file_name().unwrap().to_string_lossy());
        assert_eq!(
            (p.default_branch.as_str(), p.integrate.as_str()),
            ("main", "local")
        );
        assert_eq!((p.remote.clone(), p.github_repo.clone()), (None, None));
        assert!(p.carry.is_empty() && p.archived_at.is_none());

        // Registering the same repository again returns the project it already is.
        let again = create(&core, &top.to_string_lossy(), Some("other"), None).unwrap();
        assert_eq!(again.project, p);
        assert_eq!(list(&core).unwrap().len(), 1);
        assert_eq!(
            check(&core, &top.to_string_lossy()).unwrap(),
            Check {
                status: "ok".into(),
                path: Some(p.path.clone()),
                name: Some(p.name.clone()),
                ..Default::default()
            }
        );
    }

    #[test]
    fn create_detects_remote_and_names() {
        let (core, _tmp) = core();
        let (a, b) = (temp_repo(), temp_repo());
        sh(
            a.path(),
            "git remote add origin git@github.com:me/thing.git",
        );
        let pa = create(&core, &a.path().to_string_lossy(), Some("thing"), None)
            .unwrap()
            .project;
        assert_eq!(pa.remote.as_deref(), Some("origin"));
        assert_eq!(pa.github_repo.as_deref(), Some("me/thing"));
        // An explicit name that is taken is refused; a derived one gets a number.
        assert!(create(&core, &b.path().to_string_lossy(), Some("thing"), None).is_err());
        let dir = dir_name(&ioti_platform::fs::canonicalize(b.path()).unwrap());
        core.db
            .with(|c| {
                c.execute("UPDATE projects SET name = ?1", [&dir])?;
                Ok(())
            })
            .unwrap();
        let pb = create(&core, &b.path().to_string_lossy(), None, None)
            .unwrap()
            .project;
        assert_eq!(pb.name, format!("{dir}-2"));
    }

    #[test]
    fn github_urls() {
        for url in [
            "https://github.com/me/thing.git",
            "https://github.com/me/thing",
            "git@github.com:me/thing.git",
            "ssh://git@github.com/me/thing.git",
        ] {
            assert_eq!(github_repo_of(url).as_deref(), Some("me/thing"), "{url}");
        }
        assert_eq!(github_repo_of("https://gitlab.com/me/thing.git"), None);
        assert_eq!(github_repo_of("/srv/git/thing.git"), None);
    }

    #[test]
    fn refuses_what_is_not_a_main_checkout() {
        let (core, tmp) = core();
        let refused = |path: &Path| {
            let c = check(&core, &path.to_string_lossy()).unwrap();
            assert_eq!(c.status, "refused", "{path:?}");
            assert!(create(&core, &path.to_string_lossy(), None, None).is_err());
            c.reason.unwrap()
        };
        assert!(refused(&tmp.path().join("missing/deeper")).contains("does not exist"));
        assert!(refused(Path::new("relative/path")).contains("not an absolute path"));
        let bare = tmp.path().join("bare");
        sh(tmp.path(), "git init -q --bare bare");
        assert!(refused(&bare).contains("bare repository"));
        assert!(refused(&temp_repo().path().join(".git")).contains("git directory"));

        let repo = temp_repo();
        let wt = tmp.path().join("wt");
        sh(
            repo.path(),
            &format!("git worktree add -q -b side '{}'", wt.display()),
        );
        let reason = refused(&wt);
        assert!(
            reason.contains("linked worktree")
                && reason.contains(
                    &*ioti_platform::fs::canonicalize(repo.path())
                        .unwrap()
                        .to_string_lossy()
                ),
            "{reason}"
        );

        sh(repo.path(), "git checkout -q --detach");
        assert!(refused(repo.path()).contains("detached HEAD"));
        assert!(list(&core).unwrap().is_empty());
    }

    #[test]
    fn update_changes_only_the_given_fields() {
        let (core, _tmp) = core();
        let repo = temp_repo();
        sh(repo.path(), "git branch dev");
        let p = create(&core, &repo.path().to_string_lossy(), Some("p"), None)
            .unwrap()
            .project;
        let patch = |f: fn(&mut Patch)| {
            let mut patch = Patch::default();
            f(&mut patch);
            update(&core, p.id, &patch)
        };

        let q = patch(|x| x.default_branch = Some("dev".into())).unwrap();
        assert_eq!((q.name.as_str(), q.default_branch.as_str()), ("p", "dev"));
        assert!(patch(|x| x.default_branch = Some("nope".into())).is_err());
        assert!(patch(|x| x.name = Some(" ".into())).is_err());
        assert!(patch(|x| x.integrate = Some("merge".into())).is_err());
        // No GitHub remote: pull requests are not possible.
        assert!(patch(|x| x.integrate = Some("pr".into())).is_err());
        // A GitHub remote added after registration is picked up (gh may be missing, so only the stored repo is checked).
        sh(
            repo.path(),
            "git remote add origin https://github.com/me/late.git",
        );
        let q = patch(|x| x.carry = Some(vec![])).unwrap();
        assert_eq!(q.remote.as_deref(), Some("origin"));
        assert_eq!(q.github_repo.as_deref(), Some("me/late"));
        assert_eq!(
            get(&core, p.id).unwrap().github_repo.as_deref(),
            Some("me/late")
        );
        let err = patch(|x| x.integrate = Some("pr".into())).err();
        assert!(err.is_none_or(|e| !e.to_string().contains("no GitHub remote")));

        let q = patch(|x| x.carry = Some(vec!["target/".into(), " node_modules ".into()])).unwrap();
        assert_eq!(q.carry, ["target", "node_modules"]);
        assert!(patch(|x| x.carry = Some(vec!["../out".into()])).is_err());
        assert!(patch(|x| x.carry = Some(vec!["/abs".into()])).is_err());

        let q = patch(|x| x.archived = Some(true)).unwrap();
        assert!(q.archived_at.is_some());
        assert_eq!(
            patch(|x| x.name = Some("q".into())).unwrap().archived_at,
            q.archived_at
        );
        let q = patch(|x| x.archived = Some(false)).unwrap();
        assert_eq!(
            (q.name.as_str(), q.archived_at, q.carry.len()),
            ("q", None, 2)
        );
    }

    #[test]
    fn rows_count_tasks_and_delete_waits_for_them() {
        let (core, _tmp) = core();
        let repo = temp_repo();
        let p = create(&core, &repo.path().to_string_lossy(), None, None)
            .unwrap()
            .project;
        core.db
            .with(|c| {
                c.execute_batch(
                    "INSERT INTO bots(id, name, model, created_at) VALUES (1, 'b', 'test/m', 0);
                     INSERT INTO threads(id, bot_id, created_at) VALUES (1, 1, 0);
                     INSERT INTO memories(scope_kind, scope_id, visibility, text, created_at, updated_at) VALUES ('project', 1, 'pinned', 'm', 0, 0);
                     INSERT INTO project_hooks(project_id, point, name, command, created_at) VALUES (1, 'pre_merge', 'test', 'true', 0);
                     INSERT INTO tasks(bot_id, thread_id, project_id, title, model, status, worktree, branch, created_at, updated_at) VALUES
                       (1, 1, 1, 'a', 'test/m', 'working', '/wt/1', 'harness/task-1', 0, 0),
                       (1, 1, 1, 'b', 'test/m', 'waiting', NULL, NULL, 0, 0),
                       (1, 1, 1, 'c', 'test/m', 'done', NULL, 'harness/task-3', 0, 0),
                       (1, 1, NULL, 'd', 'test/m', 'queued', NULL, NULL, 0, 0);",
                )?;
                Ok(())
            })
            .unwrap();
        let rows = rows(&core).unwrap();
        let r = &rows[0];
        assert_eq!(r.project, p);
        assert_eq!(
            (r.running_tasks, r.waiting_tasks, r.worktrees, r.branches),
            (1, 1, 1, 1)
        );
        // The counts sit beside the project's own fields.
        let json = serde_json::to_value(r).unwrap();
        assert_eq!(
            (&json["name"], &json["running_tasks"]),
            (&serde_json::json!(p.name), &serde_json::json!(1))
        );

        assert!(delete(&core, p.id).is_err(), "unfinished tasks");
        core.db
            .with(|c| Ok(c.execute("UPDATE tasks SET status = 'done' WHERE project_id = 1", [])?))
            .unwrap();
        assert!(delete(&core, p.id).is_err(), "a worktree is left");
        core.db
            .with(|c| Ok(c.execute("UPDATE tasks SET worktree = NULL", [])?))
            .unwrap();
        delete(&core, p.id).unwrap();
        let left: (i64, i64, i64) = core
            .db
            .with(|c| {
                Ok(c.query_row(
                    "SELECT (SELECT COUNT(*) FROM tasks WHERE project_id IS NULL), (SELECT COUNT(*) FROM memories),
                            (SELECT COUNT(*) FROM project_hooks)",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?)
            })
            .unwrap();
        assert_eq!(left, (4, 0, 0), "tasks stay, memory and hooks go");
    }

    /// A core whose home is `<data_dir>/home`, so the location rules apply.
    fn core_at_home() -> (Arc<Core>, tempfile::TempDir, PathBuf) {
        let (core, tmp) = core();
        let home = tmp.path().join("home");
        std::fs::create_dir(&home).unwrap();
        let home = ioti_platform::fs::canonicalize(home).unwrap();
        (core, tmp, home)
    }

    /// A repository with one commit at `dir` (made with its parents).
    fn repo_at(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        sh(
            dir,
            "git init -q -b main && git config user.name t && git config user.email t@t && echo hi > README.md && git add -A && git commit -qm init",
        );
    }

    fn status(core: &Core, path: &Path) -> (String, String) {
        let c = check(core, &path.to_string_lossy()).unwrap();
        (c.status, c.reason.unwrap_or_default())
    }

    #[test]
    fn registration_under_the_home_stays_out_of_hidden_places() {
        let (core, _tmp, home) = core_at_home();
        // Outside the home under a dot name (a temp repo is `.tmp…`), the home itself, a dot directory, Library.
        let outside = temp_repo();
        assert!(
            status(&core, outside.path())
                .1
                .contains("a hidden directory")
        );
        assert!(status(&core, &home).1.contains("home directory itself"));
        for rel in [
            ".config/tool",
            "Library/App",
            "AppData/Local/app",
            "code/.hidden/x",
        ] {
            repo_at(&home.join(rel));
            let (st, reason) = status(&core, &home.join(rel));
            assert_eq!(st, "refused", "{rel}");
            assert!(reason.contains("hidden or system"), "{rel}: {reason}");
            assert!(create(&core, &home.join(rel).to_string_lossy(), None, None).is_err());
        }
        // A symlink into a refused place is judged where it leads.
        if ioti_platform::fs::symlinks_allowed(&home) {
            let hidden = home.join(".config").join("tool");
            ioti_platform::fs::symlink(hidden, home.join("link")).unwrap();
            assert!(
                status(&core, &home.join("link"))
                    .1
                    .contains("hidden or system")
            );
        }

        // A repository under the home registers by its root, also through `~`.
        repo_at(&home.join("code/app"));
        std::fs::create_dir(home.join("code/app/src")).unwrap();
        let made = create(&core, "~/code/app/src", None, None).unwrap();
        assert_eq!(
            (
                made.project.path.clone(),
                made.project.name.as_str(),
                made.initialized,
                made.existed
            ),
            (
                home.join("code").join("app").to_string_lossy().into_owned(),
                "app",
                false,
                false
            )
        );
        assert!(create(&core, "~/code/app", None, None).unwrap().existed);
        // The home being a repository does not make it registrable.
        sh(&home, "git init -q -b main");
        std::fs::create_dir_all(home.join("loose")).unwrap();
        assert!(
            status(&core, &home.join("loose"))
                .1
                .contains("home directory itself")
        );
        assert_eq!(list(&core).unwrap().len(), 1);
    }

    #[test]
    fn registration_outside_the_home_avoids_system_places() {
        let (core, _tmp, home) = core_at_home();
        // A repository on a data drive, like `D:\naoto\programming\altpaint2`: the test's temp directory is outside
        // its home. It registers by its root.
        let tmp_outside = tempfile::Builder::new()
            .prefix("outside-")
            .tempdir()
            .unwrap();
        let outside = ioti_platform::fs::canonicalize(tmp_outside.path()).unwrap();
        assert!(!outside.starts_with(&home));
        let repo = outside.join("programming").join("altpaint2");
        repo_at(&repo);
        std::fs::create_dir(repo.join("src")).unwrap();
        assert_eq!(status(&core, &repo.join("src")).0, "ok");
        let made = create(&core, &repo.join("src").to_string_lossy(), None, None).unwrap();
        assert_eq!(
            (made.project.path.as_str(), made.project.name.as_str()),
            (repo.to_string_lossy().as_ref(), "altpaint2")
        );
        // A plain directory there is `git init`ed, with the other rules of 4.3 still on.
        let sketch = outside.join("sketch");
        std::fs::create_dir(&sketch).unwrap();
        std::fs::write(sketch.join("a.txt"), "a").unwrap();
        assert_eq!(status(&core, &sketch).0, "init");
        assert!(
            create(&core, &sketch.to_string_lossy(), None, None)
                .unwrap()
                .initialized
        );
        assert_eq!(
            status(&core, &outside.join("programming")).0,
            "refused",
            "holds a repository"
        );
        // A name starting with `.` is refused outside the home too.
        let hidden = outside.join(".cache").join("tool");
        repo_at(&hidden);
        let (st, reason) = status(&core, &hidden);
        assert_eq!(st, "refused");
        assert!(reason.contains("a hidden directory"), "{reason}");
        assert!(create(&core, &hidden.to_string_lossy(), None, None).is_err());

        // The roots and the system's directories that exist here.
        let (roots, system): (&[&str], &[&str]) = if cfg!(windows) {
            (
                &["C:\\"],
                &["C:\\Windows", "C:\\Windows\\System32", "C:\\Program Files"],
            )
        } else {
            (&["/"], &["/usr", "/usr/bin", "/etc", "/bin", "/var"])
        };
        for p in roots {
            let (st, reason) = status(&core, Path::new(p));
            assert_eq!(st, "refused", "{p}");
            assert!(reason.contains("root of a drive"), "{p}: {reason}");
        }
        for p in system {
            let (st, reason) = status(&core, Path::new(p));
            assert_eq!(st, "refused", "{p}");
            assert!(reason.contains("where the system"), "{p}: {reason}");
            assert!(create(&core, p, None, None).is_err());
        }
        assert_eq!(list(&core).unwrap().len(), 2);
    }

    #[test]
    fn places_outside_the_home_follow_the_system_list() {
        let refused = |p: &str| check_outside(Path::new(p), None).unwrap_err().to_string();
        let ok = |p: &str, temp: Option<&str>| check_outside(Path::new(p), temp.map(Path::new));
        if cfg!(windows) {
            for p in ["C:\\", "D:\\", "\\\\server\\share\\"] {
                assert!(refused(p).contains("root of a drive"), "{p}");
            }
            for p in [
                "C:\\Windows",
                "C:\\WINDOWS\\System32\\drivers",
                "C:\\Program Files\\Git",
                "D:\\Program Files (x86)\\Steam",
                "C:\\ProgramData\\app",
                "C:\\Users\\someone\\code",
                "D:\\$Recycle.Bin\\x",
                "D:\\System Volume Information",
            ] {
                assert!(refused(p).contains("where the system"), "{p}");
            }
            assert!(refused("D:\\naoto\\.cache\\x").contains("a hidden directory"));
            ok("D:\\naoto\\programming\\altpaint2", None).unwrap();
            ok("E:\\work\\Windows-tools", None).unwrap();
            ok(
                "C:\\Users\\me\\AppData\\Local\\Temp\\x",
                Some("C:\\Users\\me\\AppData\\Local\\Temp"),
            )
            .unwrap();
        } else {
            assert!(refused("/").contains("root of a drive"));
            for p in [
                "/usr/local/src/app",
                "/etc/nginx",
                "/bin",
                "/var/www/site",
                "/opt/tool",
                "/System/Library",
                "/Library/Application Support/x",
                "/library/x",
                "/Applications/App.app",
                "/private/etc",
                "/home/someone/code",
                "/Users/someone/code",
            ] {
                assert!(refused(p).contains("where the system"), "{p}");
            }
            assert!(refused("/srv/.hidden/x").contains("a hidden directory"));
            ok("/srv/code/app", None).unwrap();
            ok("/mnt/data/naoto/programming/altpaint2", None).unwrap();
            ok("/Volumes/Data/code", None).unwrap();
            ok(
                "/private/var/folders/ab/cd/T/x",
                Some("/private/var/folders/ab/cd/T"),
            )
            .unwrap();
        }
    }

    #[test]
    fn git_init_refuses_storage_folders_and_repository_holders() {
        let (core, _tmp, home) = core_at_home();
        for name in ["Documents", "Downloads", "desktop"] {
            std::fs::create_dir(home.join(name)).unwrap();
            let (st, reason) = status(&core, &home.join(name));
            assert_eq!(st, "refused", "{name}");
            assert!(
                reason.contains("folder itself") && reason.contains("git init"),
                "{reason}"
            );
        }
        // A folder inside one, and any other name right under the home, are fine.
        std::fs::create_dir(home.join("Documents/essay")).unwrap();
        assert_eq!(status(&core, &home.join("Documents/essay")).0, "init");
        std::fs::create_dir(home.join("sketch")).unwrap();
        assert_eq!(status(&core, &home.join("sketch")).0, "init");

        // Repositories down to depth 4 are found and named; deeper ones and ignored folders are not looked at.
        let holder = home.join("programs");
        repo_at(&holder.join("a/b/c/d"));
        repo_at(&holder.join("one"));
        let (st, reason) = status(&core, &holder);
        assert_eq!(st, "refused");
        assert!(
            reason.contains(
                &*holder
                    .join("a")
                    .join("b")
                    .join("c")
                    .join("d")
                    .to_string_lossy()
            ) && reason.contains(&*holder.join("one").to_string_lossy())
                && reason.contains("Register one of them"),
            "{reason}"
        );
        let deep = home.join("deep");
        repo_at(&deep.join("a/b/c/d/e"));
        repo_at(&deep.join("node_modules/pkg"));
        assert_eq!(status(&core, &deep).0, "init");
        assert!(list(&core).unwrap().is_empty());
    }

    #[test]
    fn git_init_refuses_large_contents() {
        let (core, _tmp, home) = core_at_home();
        let sparse = |path: &Path, bytes: u64| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::File::create(path).unwrap().set_len(bytes).unwrap();
        };
        // Too many files.
        let many = home.join("many");
        std::fs::create_dir(&many).unwrap();
        for i in 0..=INIT_MAX_FILES {
            std::fs::write(many.join(format!("f{i}")), "").unwrap();
        }
        let (st, reason) = status(&core, &many);
        assert_eq!(st, "refused");
        assert!(
            reason.contains("5000 files") && reason.contains("git init"),
            "{reason}"
        );
        // Too many bytes, in files under the per-file limit.
        let heavy = home.join("heavy");
        for i in 0..5 {
            sparse(&heavy.join(format!("part{i}")), 45 * MB);
        }
        assert!(status(&core, &heavy).1.contains("200 MB"));
        // One file over 50 MB.
        let big = home.join("big");
        sparse(&big.join("sub/movie.mov"), 51 * MB);
        let reason = status(&core, &big).1;
        assert!(
            reason.contains("movie.mov") && reason.contains("50 MB"),
            "{reason}"
        );
        // Ignored names are not counted, and come back as `.gitignore` lines.
        let built = home.join("built");
        sparse(&built.join("target/debug/huge"), 300 * MB);
        sparse(&built.join("web/node_modules/x.bin"), 60 * MB);
        std::fs::write(built.join("main.rs"), "fn main() {}").unwrap();
        let c = check(&core, &built.to_string_lossy()).unwrap();
        assert_eq!(
            (c.status.as_str(), c.files, c.bytes),
            ("init", Some(1), Some(12))
        );
        let Plan::Init(init) = inspect(&built.to_string_lossy(), Some(&home)).unwrap() else {
            panic!("not init");
        };
        assert_eq!(init.ignore, ["node_modules/", "target/"]);
    }

    #[test]
    fn git_init_refuses_a_directory_it_cannot_write() {
        let (core, _tmp, home) = core_at_home();
        let ro = home.join("readonly");
        std::fs::create_dir(&ro).unwrap();
        let mut permissions = std::fs::metadata(&ro).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&ro, permissions).unwrap();
        // Where directories have no permission bits (Windows), read-only does not keep files out of one.
        if ioti_platform::fs::mode(&std::fs::metadata(&ro).unwrap()).is_none() {
            return;
        }
        let reason = status(&core, &ro).1;
        assert!(reason.contains("not writable"), "{reason}");
    }

    #[test]
    fn git_init_commits_everything_and_a_worktree_can_be_made() {
        let (core, _tmp, home) = core_at_home();
        let dir = home.join("notes");
        std::fs::create_dir_all(dir.join("node_modules/x")).unwrap();
        std::fs::write(dir.join("node_modules/x/i.js"), "x").unwrap();
        std::fs::write(dir.join("todo.md"), "- a").unwrap();
        std::fs::write(dir.join(".env"), "SECRET=1").unwrap();
        let c = check(&core, &dir.to_string_lossy()).unwrap();
        assert_eq!(
            (c.status.as_str(), c.files, c.create_dir),
            ("init", Some(2), false)
        );
        assert!(!dir.join(".git").exists(), "check makes nothing");

        // A failure after `git init` (here the insert: no bot 9) takes the repository back out.
        assert!(create(&core, &dir.to_string_lossy(), None, Some(9)).is_err());
        assert!(!dir.join(".git").exists() && !dir.join(".gitignore").exists());

        let made = create(&core, &dir.to_string_lossy(), None, None).unwrap();
        assert!(made.initialized && !made.existed);
        let p = made.project;
        assert_eq!(
            (p.name.as_str(), p.default_branch.as_str()),
            ("notes", "main")
        );
        assert_eq!(p.path, dir.to_string_lossy());
        assert_eq!(
            std::fs::read_to_string(dir.join(".gitignore")).unwrap(),
            ".DS_Store\n.env\n.env.*\nnode_modules/\n"
        );
        let files = git(&dir, &["ls-files"]).unwrap();
        assert_eq!(files, ".gitignore\ntodo.md");
        assert_eq!(
            git(&dir, &["log", "--format=%s"]).unwrap(),
            "Initial commit"
        );
        assert_eq!(git(&dir, &["status", "--porcelain"]).unwrap(), "");

        // A task in the project gets its worktree, with the committed files in it.
        core.db
            .with(|c| {
                c.execute_batch(
                    "INSERT INTO bots(id, name, model, created_at) VALUES (1, 'b', 'test/m', 0)",
                )?;
                Ok(())
            })
            .unwrap();
        let thread = ioti_core::thread::create(&core, Some(1)).unwrap();
        let task = core
            .db
            .with(|c| {
                c.execute(
                    "INSERT INTO tasks(bot_id, thread_id, project_id, title, model, status, created_at, updated_at)
                     VALUES (1, ?1, ?2, 't', 'test/m', 'working', 1, 1)",
                    rusqlite::params![thread, p.id],
                )?;
                Ok(c.last_insert_rowid())
            })
            .unwrap();
        let ready = crate::worktree::ensure(&core, task).unwrap().unwrap();
        assert!(ready.created && !ready.path.starts_with(&dir), "{ready:?}");
        assert_eq!(
            std::fs::read_to_string(ready.path.join("todo.md")).unwrap(),
            "- a"
        );
        // Registering again finds the repository it is now.
        let again = create(&core, &dir.to_string_lossy(), None, None).unwrap();
        assert!(again.existed && !again.initialized);
    }

    #[test]
    fn git_init_keeps_a_gitignore_and_makes_a_missing_directory() {
        let (core, _tmp, home) = core_at_home();
        let dir = home.join("site");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join(".gitignore"), "out/\n").unwrap();
        create(&core, &dir.to_string_lossy(), None, None).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join(".gitignore")).unwrap(),
            "out/\n"
        );

        // One level is made when the parent exists; an empty directory gets an empty-ish first commit.
        let fresh = home.join("site2");
        let c = check(&core, "~/site2").unwrap();
        assert_eq!((c.status.as_str(), c.create_dir), ("init", true));
        assert!(!fresh.exists());
        let made = create(&core, "~/site2", Some("fresh"), None).unwrap();
        assert!(made.initialized && fresh.is_dir());
        assert_eq!(made.project.name, "fresh");
        assert_eq!(git(&fresh, &["ls-files"]).unwrap(), ".gitignore");
        // A storage folder is not made either.
        assert_eq!(status(&core, &home.join("Music")).0, "refused");
        assert!(!home.join("Music").exists());
    }

    #[test]
    fn a_failed_git_init_is_undone() {
        let (core, _tmp, home) = core_at_home();
        let dir = home.join("broken");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("ok.txt"), "ok").unwrap();
        // A repository without a commit, deeper than the check for repositories looks: `git add` refuses it.
        let empty = dir.join("a/b/c/d/e");
        std::fs::create_dir_all(&empty).unwrap();
        sh(&empty, "git init -q");
        let err = create(&core, &dir.to_string_lossy(), None, None).unwrap_err();
        assert!(format!("{err:#}").contains("undone"), "{err:#}");
        assert!(!dir.join(".git").exists() && !dir.join(".gitignore").exists());
        assert!(dir.join("ok.txt").exists() && empty.join(".git").exists());
        assert!(list(&core).unwrap().is_empty());

        // A name that is taken stops before anything is made.
        let other = home.join("other");
        repo_at(&home.join("taken"));
        create(&core, "~/taken", None, None).unwrap();
        std::fs::create_dir(&other).unwrap();
        assert!(create(&core, "~/other", Some("taken"), None).is_err());
        assert!(!other.join(".git").exists());
    }
}
