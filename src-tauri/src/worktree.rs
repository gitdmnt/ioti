//! OWNER: CoreProjects. The git worktree of a task (docs/design-projects.md, chapter 5), and process helpers
//! for git.
//!
//! A task with a project and `isolation = worktree` works in `<worktree_root>/<project_id>/<task_id>` on
//! branch `harness/task-<id>`. `ensure` makes it when the task's turn starts, `integrate` rebases the branch
//! onto its base and fast-forwards the default branch when the turn ends, `settle` removes it once nothing is
//! left to do, and `sweep` cleans up at app start.
//!
//! Three locks per repository: the repo lock (short changes to git's bookkeeping: worktree add and remove,
//! fast-forward), the merge lock (one integration at a time, held over the hooks) and the fetch lock (one
//! fetch of the default branch's upstream at a time, outside the other two: it waits on the network).

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, bail};
use rusqlite::{OptionalExtension, params};

use crate::projects::{self, Project};
use crate::scope::{self, Change};
use ioti_core::{Core, CoreEvent, now_ms};

/// Setting: where worktrees live. Unset = `default_root`.
pub const ROOT_KEY: &str = "worktree_root";
/// Cancelled and failed tasks keep their worktree this long.
const STALE_MS: i64 = 24 * 60 * 60 * 1000;

/// `git -C dir args`; stdout untrimmed. Errors carry stderr.
pub fn git_raw(dir: &Path, args: &[&str]) -> anyhow::Result<String> {
    let out = ioti_platform::process::command("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()?;
    if !out.status.success() {
        bail!(
            "git {}: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// `git -C dir args`; stdout trimmed.
pub fn git(dir: &Path, args: &[&str]) -> anyhow::Result<String> {
    Ok(git_raw(dir, args)?.trim().to_string())
}

pub fn branch_name(task_id: i64) -> String {
    format!("harness/task-{task_id}")
}

/// `wt` in the app's cache directory (`dirs::cache_for`: outside backups, and on macOS a path without spaces).
fn default_root(data_dir: &Path) -> PathBuf {
    ioti_platform::dirs::cache_for(data_dir).join("wt")
}

pub fn root(core: &Core) -> PathBuf {
    core.db
        .setting::<String>(ROOT_KEY)
        .ok()
        .flatten()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| default_root(&core.data_dir))
}

/// Where the worktree of `task_id` in project `project_id` lives (5.1).
pub fn path_for(core: &Core, project_id: i64, task_id: i64) -> PathBuf {
    root(core)
        .join(project_id.to_string())
        .join(task_id.to_string())
}

type Locks<M> = LazyLock<Mutex<HashMap<PathBuf, Arc<M>>>>;
static REPO_LOCKS: Locks<Mutex<()>> = LazyLock::new(Mutex::default);
static MERGE_LOCKS: Locks<tokio::sync::Mutex<()>> = LazyLock::new(Mutex::default);

fn lock_of<M: Default>(locks: &Locks<M>, repo: &Path) -> Arc<M> {
    let mut all = locks.lock().unwrap_or_else(|e| e.into_inner());
    all.entry(repo.to_path_buf()).or_default().clone()
}

/// Runs `f` under the repo lock of `repo`.
fn with_repo<T>(repo: &Path, f: impl FnOnce() -> T) -> T {
    let lock = lock_of(&REPO_LOCKS, repo);
    let _held = lock.lock().unwrap_or_else(|e| e.into_inner());
    f()
}

/// A task's worktree columns and its project.
#[derive(Clone)]
struct Row {
    task_id: i64,
    bot_id: i64,
    status: String,
    isolation: String,
    worktree: Option<String>,
    base_sha: Option<String>,
    base_ref: Option<String>,
    merge_state: String,
    integrate: Option<String>,
    project: Project,
}

impl Row {
    fn repo(&self) -> &Path {
        Path::new(&self.project.path)
    }

    fn branch(&self) -> String {
        branch_name(self.task_id)
    }

    /// The branch this task is rebased onto. `pr` tasks use the local default branch too: it follows its
    /// upstream before a worktree is made and before the rebase of an integration (`fetch`, `advance`).
    fn base(&self) -> &str {
        self.base_ref
            .as_deref()
            .unwrap_or(&self.project.default_branch)
    }

    fn integrate(&self) -> &str {
        self.integrate.as_deref().unwrap_or(&self.project.integrate)
    }

    /// The worktree, when it is on disk.
    fn tree(&self) -> Option<PathBuf> {
        let p = PathBuf::from(self.worktree.as_deref()?);
        p.join(".git").exists().then_some(p)
    }

    /// The worktree, when it is on disk and git can use it (`ensure` makes it again otherwise).
    fn live_tree(&self) -> Option<PathBuf> {
        self.tree().filter(|p| is_tree(p))
    }
}

/// Whether `dir` is a git work tree with a commit checked out: not missing, not an empty directory left
/// behind, and not a worktree whose bookkeeping in the main repository was pruned.
pub fn is_tree(dir: &Path) -> bool {
    dir.join(".git").exists() && git(dir, &["rev-parse", "--verify", "--quiet", "HEAD"]).is_ok()
}

/// None: the task has no project.
fn load(core: &Core, task_id: i64) -> anyhow::Result<Option<Row>> {
    let found = core.db.with(|c| {
        Ok(c.query_row(
            "SELECT bot_id, status, isolation, worktree, base_sha, base_ref, merge_state, integrate, project_id
             FROM tasks WHERE id = ?1",
            [task_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get::<_, Option<i64>>(8)?,
                ))
            },
        )
        .optional()?)
    })?;
    let Some((
        bot_id,
        status,
        isolation,
        worktree,
        base_sha,
        base_ref,
        merge_state,
        integrate,
        pid,
    )) = found
    else {
        bail!("task {task_id} does not exist");
    };
    let Some(pid) = pid else { return Ok(None) };
    Ok(Some(Row {
        task_id,
        bot_id,
        status,
        isolation,
        worktree,
        base_sha,
        base_ref,
        merge_state,
        integrate,
        project: projects::get(core, pid)?,
    }))
}

fn set_state(core: &Core, row: &Row, state: &str) -> anyhow::Result<()> {
    core.db.with(|c| {
        c.execute(
            "UPDATE tasks SET merge_state = ?2 WHERE id = ?1",
            params![row.task_id, state],
        )?;
        Ok(())
    })?;
    changed(core, row);
    Ok(())
}

fn set_base(core: &Core, task_id: i64, base_sha: &str) -> anyhow::Result<()> {
    core.db.with(|c| {
        c.execute(
            "UPDATE tasks SET base_sha = ?2 WHERE id = ?1",
            params![task_id, base_sha],
        )?;
        Ok(())
    })
}

fn changed(core: &Core, row: &Row) {
    core.emit(CoreEvent::TaskChanged {
        task_id: row.task_id,
        bot_id: row.bot_id,
        status: row.status.clone(),
    });
}

fn text(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn is_ancestor(dir: &Path, old: &str, new: &str) -> bool {
    git(dir, &["merge-base", "--is-ancestor", old, new]).is_ok()
}

fn is_dirty(tree: &Path) -> anyhow::Result<bool> {
    Ok(!git(tree, &["status", "--porcelain"])?.is_empty())
}

/// Commits on `branch` that `base` does not have.
fn ahead(dir: &Path, base: &str, branch: &str) -> anyhow::Result<u64> {
    Ok(git(dir, &["rev-list", "--count", &format!("{base}..{branch}")])?.parse()?)
}

/// The files `branch` changes against `base` (which it sits on after the rebase).
fn changes(dir: &Path, base: &str, branch: &str) -> anyhow::Result<Vec<Change>> {
    let out = git_raw(
        dir,
        &[
            "-c",
            "core.quotePath=false",
            "diff",
            "--name-status",
            "--no-renames",
            base,
            branch,
        ],
    )?;
    Ok(scope::parse_name_status(&out))
}

/// Relative paths cloned into a new worktree: the project's `carry`, or `target` and `node_modules` when they
/// exist at the top of the repository and git ignores them.
pub fn carry_paths(project: &Project) -> Vec<String> {
    if !project.carry.is_empty() {
        return project.carry.clone();
    }
    let repo = Path::new(&project.path);
    ["target", "node_modules"]
        .into_iter()
        .filter(|p| repo.join(p).exists() && git(repo, &["check-ignore", "-q", p]).is_ok())
        .map(String::from)
        .collect()
}

/// Copy-on-write clones of `paths` from the main checkout where the file system makes them (APFS, Btrfs, XFS,
/// ReFS), plain copies elsewhere (`fs::clone_tree`). Returns what could not be cloned; the task goes on without
/// those (it builds from nothing).
fn carry(repo: &Path, tree: &Path, paths: &[String]) -> Vec<String> {
    let mut failed = Vec::new();
    for p in paths {
        let (src, dst) = (repo.join(p), tree.join(p));
        if !src.exists() {
            continue;
        }
        if let Some(parent) = dst.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let Err(err) = ioti_platform::fs::clone_tree(&src, &dst) else {
            continue;
        };
        let _ = std::fs::remove_dir_all(&dst);
        failed.push(format!("could not clone {p} into the worktree: {err}"));
    }
    failed
}

enum Rebased {
    /// The branch sits on this commit of its base now.
    Done(String),
    /// Aborted; these files conflict.
    Conflict(Vec<String>),
}

/// `git rebase --onto <tip of base> <base_sha> <branch>` in the worktree. `--onto` with the recorded base
/// moves only the task's own commits, also when the base branch itself was rewritten.
fn rebase(tree: &Path, row: &Row) -> anyhow::Result<Rebased> {
    let branch = row.branch();
    let tip = git(tree, &["rev-parse", row.base()])?;
    if is_ancestor(tree, &tip, &branch) {
        return Ok(Rebased::Done(tip));
    }
    // The sub-agent may have rebased by itself: then the recorded base is no longer under the branch.
    let upstream = match row.base_sha.as_deref() {
        Some(b) if is_ancestor(tree, b, &branch) => b.to_owned(),
        _ => git(tree, &["merge-base", &tip, &branch])?,
    };
    let out = ioti_platform::process::command("git")
        .arg("-C")
        .arg(tree)
        .args(["rebase", "--autostash", "--onto", &tip, &upstream, &branch])
        .env("GIT_EDITOR", "true")
        .output()?;
    if out.status.success() {
        return Ok(Rebased::Done(tip));
    }
    let files: Vec<String> = git(tree, &["diff", "--name-only", "--diff-filter=U"])
        .unwrap_or_default()
        .lines()
        .map(String::from)
        .collect();
    let _ = git(tree, &["rebase", "--abort"]);
    if files.is_empty() {
        bail!(
            "git rebase: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(Rebased::Conflict(files))
}

/// How long the fetch of the default branch's upstream may take before it is killed.
const FETCH_WAIT: Duration = Duration::from_secs(30);
/// One fetch per repository at a time: two would race for the remote-tracking ref.
static FETCH_LOCKS: Locks<Mutex<()>> = LazyLock::new(Mutex::default);

/// Fetches the upstream of `default` (`origin/main` for `main`) into its remote-tracking ref, outside the repo
/// lock. Some = that ref, fetched now. None: `default` has no upstream on a remote, or the fetch failed
/// (offline, no credentials, no answer within `FETCH_WAIT`; logged): the task goes on from the local branch.
fn fetch(repo: &Path, default: &str) -> Option<String> {
    let up = git(
        repo,
        &[
            "rev-parse",
            "--symbolic-full-name",
            &format!("{default}@{{upstream}}"),
        ],
    )
    .ok()
    .filter(|up| up.starts_with("refs/remotes/"))?;
    let remote = git(repo, &["config", &format!("branch.{default}.remote")]).ok()?;
    let merge = git(repo, &["config", &format!("branch.{default}.merge")]).ok()?;
    let lock = lock_of(&FETCH_LOCKS, repo);
    let _held = lock.lock().unwrap_or_else(|e| e.into_inner());
    let refspec = format!("+{merge}:{up}");
    let args = [
        "fetch",
        "--quiet",
        "--no-write-fetch-head",
        &remote,
        &refspec,
    ];
    match git_within(repo, &args, FETCH_WAIT) {
        Ok(()) => Some(up),
        Err(e) => {
            tracing::warn!(
                "{}: {e:#}; going on from the local `{default}`",
                repo.display()
            );
            None
        }
    }
}

/// `git -C dir args`, killed after `wait`, never asking for credentials. Errors carry stderr.
fn git_within(dir: &Path, args: &[&str], wait: Duration) -> anyhow::Result<()> {
    let mut child = ioti_platform::process::command("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stderr = child.stderr.take();
    let read = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(e) = stderr.as_mut() {
            let _ = e.read_to_string(&mut s);
        }
        s
    });
    let until = Instant::now() + wait;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= until {
            let _ = child.kill();
            let _ = child.wait();
            bail!(
                "git {}: no answer within {}s",
                args.join(" "),
                wait.as_secs()
            );
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    if !status.success() {
        let err = read.join().unwrap_or_default();
        bail!("git {}: {}", args.join(" "), err.trim());
    }
    Ok(())
}

/// Moves the local `default` up to `up` (its remote-tracking ref) when it is only behind it, under the repo
/// lock: with `git merge --ff-only` when the main checkout has it checked out (git refuses to overwrite
/// uncommitted changes), by moving the ref when no worktree has it checked out. Left as it is when it has
/// commits `up` lacks (ahead or diverged: nothing local is lost and nothing is pushed) or when it cannot move
/// safely; logged. The caller holds the merge lock, so no integration is between its rebase and fast-forward.
fn advance(repo: &Path, default: &str, up: &str) {
    let r = with_repo(repo, || {
        let local = git(repo, &["rev-parse", &format!("refs/heads/{default}")])?;
        let tip = git(repo, &["rev-parse", up])?;
        if is_ancestor(repo, &tip, &local) {
            return Ok(());
        }
        if !is_ancestor(repo, &local, &tip) {
            bail!("`{default}` and `{up}` have diverged; going on from the local `{default}`");
        }
        let head = git(repo, &["symbolic-ref", "-q", "HEAD"]).unwrap_or_default();
        let checked_out = format!("branch refs/heads/{default}");
        if head == format!("refs/heads/{default}") {
            git(repo, &["merge", "--ff-only", "--quiet", &tip])?;
        } else if git(repo, &["worktree", "list", "--porcelain"])?
            .lines()
            .any(|l| l == checked_out)
        {
            bail!("`{default}` is checked out in another worktree; going on from it as it is");
        } else {
            git(
                repo,
                &["update-ref", &format!("refs/heads/{default}"), &tip, &local],
            )?;
        }
        anyhow::Ok(())
    });
    if let Err(e) = r {
        tracing::warn!("{}: following `{up}`: {e:#}", repo.display());
    }
}

/// `fetch`, then `advance` when no integration runs in the repository now (that one advances it itself).
fn follow(repo: &Path, default: &str) {
    let Some(up) = fetch(repo, default) else {
        return;
    };
    let lock = lock_of(&MERGE_LOCKS, repo);
    if let Ok(_merging) = lock.try_lock() {
        advance(repo, default, &up);
    }
}

/// The worktree a turn runs in.
#[derive(Debug)]
pub struct Ready {
    pub path: PathBuf,
    /// Made by this call (not reused).
    pub created: bool,
    /// What went wrong without stopping the task (a path that could not be cloned).
    pub notes: Vec<String>,
    /// Something unusable stood at the worktree's path (an empty directory, a worktree git no longer knows) and
    /// was deleted before this one was made: what it was made from instead (the branch, or the base when the branch was gone).
    pub replaced: Option<String>,
}

/// Start of a turn: makes the task's worktree, or reuses it and lets it catch up with its base when it is
/// clean. A worktree that is gone or unusable (an empty directory, pruned bookkeeping) is deleted and made
/// again, from the branch when it is left and else from the base (`Ready::replaced`): only what is committed
/// survives. A worktree made here starts from the default branch after it followed its upstream (`follow`).
/// None: the task has no project or reads the main checkout (`isolation = none`). Err: it could not be made;
/// the turn must not start.
pub fn ensure(core: &Core, task_id: i64) -> anyhow::Result<Option<Ready>> {
    let Some(row) = load(core, task_id)? else {
        return Ok(None);
    };
    if row.isolation != "worktree" {
        return Ok(None);
    }
    let (repo, branch) = (row.repo(), row.branch());
    let path = path_for(core, row.project.id, task_id);
    let fail = || {
        format!(
            "could not make the worktree {} on branch `{branch}` in {}",
            path.display(),
            repo.display()
        )
    };
    if row.live_tree().is_none() {
        follow(repo, &row.project.default_branch);
    }
    // Order (design 5.7, V0): add without a checkout, clone, then check out. The sources end up newer than
    // every cloned artifact, so cargo rebuilds the workspace's crates and never takes the main checkout's.
    let made = with_repo(repo, || -> anyhow::Result<Result<PathBuf, (bool, bool)>> {
        if let Some(tree) = row.live_tree() {
            return Ok(Ok(tree));
        }
        // What is at the path is no usable worktree (git does not know it, or it was half made): it goes.
        // Only commits survive, on the branch.
        let replaced = path.symlink_metadata().is_ok();
        if replaced {
            discard(core, &path)?;
        }
        git(repo, &["worktree", "prune"])?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let kept = git(repo, &["rev-parse", "--verify", "--quiet", &branch]).is_ok();
        if kept {
            git(
                repo,
                &["worktree", "add", "--no-checkout", &text(&path), &branch],
            )?;
        } else {
            let (path, base) = (text(&path), row.base());
            git(
                repo,
                &[
                    "worktree",
                    "add",
                    "--no-checkout",
                    "-b",
                    &branch,
                    &path,
                    base,
                ],
            )?;
        }
        Ok(Err((kept, replaced)))
    })
    .with_context(fail)?;
    let (kept, replaced) = match made {
        Ok(tree) => {
            catch_up(core, &tree, &row);
            return Ok(Some(Ready {
                path: tree,
                created: false,
                notes: Vec::new(),
                replaced: None,
            }));
        }
        Err(made) => made,
    };
    let mut notes = carry(repo, &path, &carry_paths(&row.project));
    let replaced = replaced.then(|| {
        if kept {
            format!("branch `{branch}`")
        } else {
            format!("`{}` (the branch was gone)", row.base())
        }
    });
    if let Some(from) = &replaced {
        notes.insert(
            0,
            format!(
                "an unusable worktree at {} was deleted and remade from {from}",
                path.display()
            ),
        );
    }
    git(&path, &["reset", "--hard"]).with_context(fail)?;
    let base_sha = match row.base_sha.as_deref() {
        Some(b) if kept && is_ancestor(repo, b, &branch) => b.to_owned(),
        _ if kept => git(repo, &["merge-base", row.base(), &branch])?,
        _ => git(repo, &["rev-parse", &branch])?,
    };
    core.db.with(|c| {
        c.execute(
            "UPDATE tasks SET worktree = ?2, branch = ?3, base_sha = ?4 WHERE id = ?1",
            params![task_id, text(&path), branch, base_sha],
        )?;
        Ok(())
    })?;
    if kept {
        let row = Row {
            base_sha: Some(base_sha),
            ..row.clone()
        };
        catch_up(core, &path, &row);
    }
    changed(core, &row);
    Ok(Some(Ready {
        path,
        created: true,
        notes,
        replaced,
    }))
}

/// A clean worktree follows its base before the turn. A conflict is left for the integration (5.5).
fn catch_up(core: &Core, tree: &Path, row: &Row) {
    let r = (|| {
        if is_dirty(tree)? {
            return Ok(());
        }
        if let Rebased::Done(base) = rebase(tree, row)?
            && row.base_sha.as_deref() != Some(&base)
        {
            set_base(core, row.task_id, &base)?;
        }
        anyhow::Ok(())
    })();
    if let Err(e) = r {
        tracing::warn!("task {} worktree catch-up: {e:#}", row.task_id);
    }
}

/// How the integration of a turn ended. `tasks.rs` turns it into the retry or the line of the handover.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    /// Nothing to integrate.
    None,
    /// Decisions of the task wait for the user's answers (`tasks.rs`). The state is `held`.
    Held,
    /// The branch changes these files outside the task's scope (`scope.rs`) and the scope check is on
    /// (`scope::CHECK_KEY`). The state is `held`: the user decides on a report card.
    OutOfScope { files: Vec<Change> },
    /// The default branch was fast-forwarded: `<old>..<new>` (short hashes), plus what `post_merge` printed
    /// when it failed.
    Merged { range: String, note: Option<String> },
    /// The rebase conflicted in these files and was aborted. The state stays `pending`: the caller sends the
    /// task back or calls `give_up`.
    Conflict { files: Vec<String> },
    /// A `pre_merge` hook failed (name, end of its output). The state stays `pending`, as for `Conflict`.
    HookFailed { name: String, output: String },
    /// The main checkout does not allow the merge now (or git failed); the branch stays.
    Blocked(String),
    /// Rebased onto the branch of the task it depends on; waits for that one (8.3).
    Stacked,
    /// The task went on with its recommendations and the user has not answered them yet, or answered otherwise
    /// and the worktree is not reset yet (`tasks/speculate.rs`). The state is `held`.
    Speculating,
}

#[derive(Debug)]
pub struct Integration {
    pub outcome: Outcome,
    /// The worktree has uncommitted changes (only commits are integrated).
    pub dirty: bool,
    /// Files the branch changes outside the task's scope that did not hold it: the scope check is off.
    pub unchecked: Vec<Change>,
    pub branch: String,
    pub default_branch: String,
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
) -> anyhow::Result<T> {
    tokio::task::spawn_blocking(f).await?
}

/// End of a turn (5.4): rebases the task's branch onto its base and fast-forwards the default branch to it.
/// `hold`: decisions of the task wait for answers, so the branch is held. None: the task has no worktree.
pub async fn integrate(
    core: &Arc<Core>,
    task_id: i64,
    hold: bool,
) -> anyhow::Result<Option<Integration>> {
    let Some(row) = load(core, task_id)? else {
        return Ok(None);
    };
    let Some(tree) = row.tree() else {
        return Ok(None);
    };
    let dirty = {
        let tree = tree.clone();
        blocking(move || is_dirty(&tree)).await.unwrap_or(false)
    };
    let mut unchecked = Vec::new();
    let outcome = match run(core, &row, &tree, hold, &mut unchecked).await {
        Ok(o) => o,
        Err(e) => {
            set_state(core, &row, "blocked")?;
            Outcome::Blocked(format!("{e:#}"))
        }
    };
    Ok(Some(Integration {
        outcome,
        dirty,
        unchecked,
        branch: row.branch(),
        default_branch: row.project.default_branch.clone(),
    }))
}

/// `unchecked` gets the files outside the scope when the scope check is off and they do not hold the merge.
async fn run(
    core: &Arc<Core>,
    row: &Row,
    tree: &Path,
    hold: bool,
    unchecked: &mut Vec<Change>,
) -> anyhow::Result<Outcome> {
    let count = {
        let (row, tree) = (row.clone(), tree.to_path_buf());
        move || ahead(&tree, row.base(), &row.branch())
    };
    let nothing = |core: &Core| {
        // A branch that was integrated before stays `merged`.
        if row.merge_state != "merged" {
            set_state(core, row, "none")?;
        }
        Ok(Outcome::None)
    };
    if blocking(count.clone()).await? == 0 {
        return nothing(core);
    }
    if crate::tasks::speculate::pending(core, row.task_id)? {
        set_state(core, row, "held")?;
        return Ok(Outcome::Speculating);
    }
    if hold {
        set_state(core, row, "held")?;
        return Ok(Outcome::Held);
    }
    set_state(core, row, "pending")?;
    // The fetch waits on the network outside the merge lock; the default branch moves under it.
    let up = {
        let (repo, default) = (row.repo().to_path_buf(), row.project.default_branch.clone());
        blocking(move || Ok(fetch(&repo, &default))).await?
    };
    let lock = lock_of(&MERGE_LOCKS, row.repo());
    let _merging = lock.lock().await;
    let rebased = {
        let (row, tree) = (row.clone(), tree.to_path_buf());
        blocking(move || {
            if let Some(up) = up {
                advance(row.repo(), &row.project.default_branch, &up);
            }
            rebase(&tree, &row)
        })
        .await?
    };
    match rebased {
        Rebased::Conflict(files) => return Ok(Outcome::Conflict { files }),
        Rebased::Done(base) => set_base(core, row.task_id, &base)?,
    }
    if blocking(count).await? == 0 {
        return nothing(core);
    }
    if let Some(scope) = scope::of_task(core, row.task_id)? {
        let (r, tree) = (row.clone(), tree.to_path_buf());
        let changed = blocking(move || changes(&tree, r.base(), &r.branch())).await?;
        let files = scope.outside(&changed)?;
        if scope::checked(core) {
            if !files.is_empty() {
                set_state(core, row, "held")?;
                return Ok(Outcome::OutOfScope { files });
            }
        } else {
            *unchecked = files;
        }
    }
    if let Err((name, output)) = pre_merge(core, row, tree).await {
        return Ok(Outcome::HookFailed { name, output });
    }
    if row.base_ref.is_some() {
        // ponytail: GH2 owns stacking; W1 only keeps such a branch out of the default branch.
        set_state(core, row, "stacked")?;
        return Ok(Outcome::Stacked);
    }
    if row.integrate() == "pr" {
        return open_pr(core, row, tree).await;
    }
    let forwarded = {
        let row = row.clone();
        blocking(move || fast_forward(&row)).await?
    };
    let (old, new) = match forwarded {
        Ok(moved) => moved,
        Err(reason) => {
            set_state(core, row, "blocked")?;
            return Ok(Outcome::Blocked(reason));
        }
    };
    core.db.with(|c| {
        c.execute(
            "UPDATE tasks SET merge_state = 'merged', merged_sha = ?2, base_sha = ?2 WHERE id = ?1",
            params![row.task_id, new],
        )?;
        Ok(())
    })?;
    changed(core, row);
    let note = post_merge(core, row).await;
    let short = |s: &str| s.chars().take(7).collect::<String>();
    Ok(Outcome::Merged {
        range: format!("{}..{}", short(&old), short(&new)),
        note,
    })
}

/// `git merge --ff-only <branch>` in the main checkout, under the repo lock. Err = why the main checkout
/// does not allow it; Ok = the default branch's tip before and after.
fn fast_forward(row: &Row) -> anyhow::Result<Result<(String, String), String>> {
    let (repo, branch, default) = (row.repo(), row.branch(), &row.project.default_branch);
    with_repo(repo, || {
        let head = git(repo, &["symbolic-ref", "--short", "-q", "HEAD"]).unwrap_or_default();
        if &head != default {
            let on = if head.is_empty() {
                "a detached HEAD".to_owned()
            } else {
                format!("`{head}`")
            };
            return Ok(Err(format!(
                "the main checkout is on {on}, not on `{default}`"
            )));
        }
        let incoming: HashSet<String> = git(
            repo,
            &["diff", "--name-only", &format!("{default}..{branch}")],
        )?
        .lines()
        .map(String::from)
        .collect();
        // ponytail: porcelain v1 without -z; quoted (unusual) file names never match and fall through to
        // git's own refusal below.
        let status = git_raw(repo, &["status", "--porcelain", "--untracked-files=all"])?;
        let mut overlap: Vec<&str> = status
            .lines()
            .filter_map(|l| l.get(3..))
            .flat_map(|l| l.split(" -> "))
            .filter(|f| incoming.contains(*f))
            .collect();
        overlap.dedup();
        if !overlap.is_empty() {
            return Ok(Err(format!(
                "the main checkout has uncommitted changes in files this task changed: {}",
                overlap.join(", ")
            )));
        }
        let old = git(repo, &["rev-parse", default])?;
        if let Err(e) = git(repo, &["merge", "--ff-only", &branch]) {
            return Ok(Err(e.to_string()));
        }
        Ok(Ok((old, git(repo, &["rev-parse", default])?)))
    })
}

/// The task was sent back as often as allowed and still cannot be integrated: `conflict` or `hook_failed`.
pub fn give_up(core: &Core, task_id: i64, state: &str) -> anyhow::Result<()> {
    match load(core, task_id)? {
        Some(row) => set_state(core, &row, state),
        None => Ok(()),
    }
}

/// A turn ended without an integration (it failed): commits on the branch show as `pending`.
pub fn mark_pending(core: &Core, task_id: i64) -> anyhow::Result<()> {
    let Some(row) = load(core, task_id)? else {
        return Ok(());
    };
    let Some(tree) = row.tree() else {
        return Ok(());
    };
    if matches!(row.merge_state.as_str(), "none" | "merged")
        && ahead(&tree, row.base(), &row.branch())? > 0
    {
        set_state(core, &row, "pending")?;
    }
    Ok(())
}

// ---- hooks and pull requests: call sites only (H1 and GH1 fill them in) ---------------------------------

/// `post_create` hooks, run in a worktree `ensure` has just made. Some = the end of a failed hook's output,
/// which goes into the task's first input; the task starts either way.
pub async fn post_create(_core: &Arc<Core>, _task_id: i64, _tree: &Path) -> Option<String> {
    None
}

/// `pre_merge` hooks, run in the worktree after the rebase. Err = (name, end of the output) of the first
/// one that failed.
async fn pre_merge(_core: &Arc<Core>, _row: &Row, _tree: &Path) -> Result<(), (String, String)> {
    Ok(())
}

/// `post_merge` hooks, run in the main checkout after the fast-forward. Some = the end of a failed hook's
/// output; the merge stays.
async fn post_merge(_core: &Arc<Core>, _row: &Row) -> Option<String> {
    None
}

/// Integration by pull request (8.1), from step 7 on: push, open or update the PR, `pr_open`.
async fn open_pr(core: &Arc<Core>, row: &Row, _tree: &Path) -> anyhow::Result<Outcome> {
    set_state(core, row, "blocked")?;
    Ok(Outcome::Blocked(
        "integrating by pull request is not available yet".into(),
    ))
}

/// The project's `pre_merge` hooks as (name, command), for the sub-agent's prompt.
pub fn pre_merge_hooks(_core: &Core, _project_id: i64) -> Vec<(String, String)> {
    Vec::new()
}

// ---- clean-up -------------------------------------------------------------------------------------------

/// Removes the task's worktree; the branch too, unless `keep_branch` or it has commits its base lacks.
/// The directory is deleted in the background (`discard`).
fn remove(core: &Core, row: &Row, keep_branch: bool) -> anyhow::Result<()> {
    with_repo(row.repo(), || remove_locked(core, row, keep_branch))?;
    changed(core, row);
    Ok(())
}

/// `remove` for a caller that holds the repo lock. The directory goes entirely, so nothing empty is left
/// at the worktree's path.
fn remove_locked(core: &Core, row: &Row, keep_branch: bool) -> anyhow::Result<()> {
    crate::dev_servers::forget_task(core, row.task_id);
    let (repo, branch) = (row.repo(), row.branch());
    if let Some(path) = row.worktree.as_deref().map(Path::new)
        && path.exists()
    {
        // A directory that cannot be deleted is left to the sweep at the next start (it is no task's any more).
        if let Err(e) = discard(core, path) {
            tracing::warn!("task {} worktree clean-up: {e:#}", row.task_id);
        }
    }
    if !repo.is_dir() {
        // The project's repository is gone (moved or deleted): nothing to prune, and the branch lives in it,
        // so the row keeps its name.
        core.db.with(|c| {
            c.execute(
                "UPDATE tasks SET worktree = NULL WHERE id = ?1",
                [row.task_id],
            )?;
            Ok(())
        })?;
        return Ok(());
    }
    git(repo, &["worktree", "prune"])?;
    let exists = git(repo, &["rev-parse", "--verify", "--quiet", &branch]).is_ok();
    let gone = !exists
        || (!keep_branch
            && ahead(repo, row.base(), &branch).is_ok_and(|n| n == 0)
            && git(repo, &["branch", "-D", &branch]).is_ok());
    core.db.with(|c| {
        c.execute(
            "UPDATE tasks SET worktree = NULL, branch = CASE WHEN ?2 THEN NULL ELSE branch END WHERE id = ?1",
            params![row.task_id, gone],
        )?;
        Ok(())
    })
}

/// Deletes a worktree's directory: moved into `.trash` and deleted there in the background (a cloned `target`
/// has tens of thousands of files), or in place when it cannot be moved. Nothing is left at `path`.
/// The move is tried for a few seconds: Windows moves no directory a process still works in, and the task's
/// servers are only just ending (`dev_servers::forget_task`).
fn discard(core: &Core, path: &Path) -> anyhow::Result<()> {
    let trash = root(core).join(".trash");
    std::fs::create_dir_all(&trash)?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("wt");
    let aside = trash.join(format!("{name}-{}", now_ms()));
    let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let mut moved = std::fs::rename(path, &aside).is_ok();
    while !moved && path.is_dir() && std::time::Instant::now() < until {
        std::thread::sleep(std::time::Duration::from_millis(50));
        moved = std::fs::rename(path, &aside).is_ok();
    }
    if moved {
        std::thread::spawn(move || std::fs::remove_dir_all(aside));
    } else if path.is_dir() {
        std::fs::remove_dir_all(path)
            .with_context(|| format!("could not delete {}", path.display()))?;
    } else {
        std::fs::remove_file(path)
            .with_context(|| format!("could not delete {}", path.display()))?;
    }
    Ok(())
}

/// Tasks whose worktree `task` action `merge` is making again and integrating (`merging`), by app data dir and task
/// id: the clean-up leaves them.
static MERGING: LazyLock<Mutex<HashSet<(PathBuf, i64)>>> = LazyLock::new(Mutex::default);

/// Keeps the clean-up (`settle`, `sweep_stale`) away from the task's worktree until it is dropped.
pub struct Merging((PathBuf, i64));

impl Drop for Merging {
    fn drop(&mut self) {
        MERGING
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
    }
}

/// `task` action `merge` holds it over `ensure` and `integrate` of a finished task.
pub fn merging(core: &Core, task_id: i64) -> Merging {
    let key = (core.data_dir.clone(), task_id);
    MERGING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key.clone());
    Merging(key)
}

fn is_merging(core: &Core, task_id: i64) -> bool {
    MERGING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(&(core.data_dir.clone(), task_id))
}

/// Some(keep_branch) when the task is finished with its worktree (5.6): `done`, no open queue entry and no
/// `task` action `merge` under way. How the integration stands does not matter: commits not integrated yet (`held`,
/// `blocked`, `conflict`...) stay on the branch (`remove_locked` keeps a branch its base lacks commits of),
/// and `task` action `merge` or the next turn makes the worktree again from it. Uncommitted changes go with the
/// worktree (D12).
fn finished_with(core: &Core, row: &Row) -> anyhow::Result<Option<bool>> {
    if row.status != "done" || row.worktree.is_none() || is_merging(core, row.task_id) {
        return Ok(None);
    }
    let open: i64 = core.db.with(|c| {
        Ok(c.query_row(
            "SELECT COUNT(*) FROM task_reports WHERE task_id = ?1 AND status IN ('queued','taken')",
            [row.task_id],
            |r| r.get(0),
        )?)
    })?;
    if open > 0 {
        return Ok(None);
    }
    Ok(Some(matches!(
        row.merge_state.as_str(),
        "pr_open" | "stacked"
    )))
}

/// Removes the worktree of a task that is finished with it (`finished_with`); the branch stays when it has
/// commits its base lacks or waits on a pull request. Called after a turn's handover, after `task` action `merge`,
/// when a queue entry closes and at app start. Returns whether it removed the worktree.
pub fn settle(core: &Core, task_id: i64) -> anyhow::Result<bool> {
    let Some(first) = load(core, task_id)? else {
        return Ok(false);
    };
    if finished_with(core, &first)?.is_none() {
        return Ok(false);
    }
    // A message reopens the task (`tasks::send_as` queues it at once), possibly between the check above and
    // here. The checks are made again under the repo lock `ensure` takes, so a turn never reuses a worktree
    // removed under it: either this sees the task queued and keeps the worktree, or it removes the worktree
    // of a task that was still finished and the turn makes it again.
    let removed = with_repo(first.repo(), || -> anyhow::Result<Option<Row>> {
        let Some(row) = load(core, task_id)?.filter(|r| r.project.id == first.project.id) else {
            return Ok(None);
        };
        let Some(keep_branch) = finished_with(core, &row)? else {
            return Ok(None);
        };
        remove_locked(core, &row, keep_branch)?;
        Ok(Some(row))
    })?;
    let Some(row) = removed else {
        return Ok(false);
    };
    changed(core, &row);
    Ok(true)
}

/// Whether `release` would give the task's worktree up: refused while the worktree has uncommitted changes
/// or the branch has commits its base lacks, since commits never move to another repository. Ok also when
/// the task has no project.
pub fn check_release(core: &Core, task_id: i64) -> anyhow::Result<()> {
    match load(core, task_id)? {
        Some(row) => releasable(&row),
        None => Ok(()),
    }
}

fn releasable(row: &Row) -> anyhow::Result<()> {
    if let Some(tree) = row.tree()
        && is_dirty(&tree)?
    {
        bail!(
            "the task's worktree {} has uncommitted changes. Have the task commit and merge them, or discard \
             them, first",
            tree.display()
        );
    }
    let (repo, branch) = (row.repo(), row.branch());
    if git(repo, &["rev-parse", "--verify", "--quiet", &branch]).is_ok() {
        let n = ahead(repo, row.base(), &branch)?;
        if n > 0 {
            bail!(
                "branch `{branch}` has {n} commit(s) not merged into `{}`. Merge them first (`task` action `merge`) or \
                 have the task drop them; commits do not move to another repository",
                row.base()
            );
        }
    }
    Ok(())
}

/// `task` action `move` (4.2): removes the task's worktree and branch after `check_release`'s checks.
pub fn release(core: &Core, task_id: i64) -> anyhow::Result<()> {
    let Some(row) = load(core, task_id)? else {
        return Ok(());
    };
    releasable(&row)?;
    remove(core, &row, false)
}

/// How a task's branch stands against its base, for `task` action `get` (5.9).
#[derive(Debug, PartialEq, serde::Serialize)]
pub struct Diff {
    /// Commits on the branch that the base lacks.
    pub ahead: u64,
    /// Commits on the base that the branch lacks.
    pub behind: u64,
    /// `git diff --stat <base>...<branch>` (what the task changed since the merge base).
    pub stat: String,
    /// Changed or untracked files in the worktree (not committed).
    pub uncommitted: usize,
}

/// None: the task has no project or its branch is gone.
pub fn diff(core: &Core, task_id: i64) -> anyhow::Result<Option<Diff>> {
    let Some(row) = load(core, task_id)? else {
        return Ok(None);
    };
    let (repo, branch, base) = (row.repo(), row.branch(), row.base());
    if git(repo, &["rev-parse", "--verify", "--quiet", &branch]).is_err() {
        return Ok(None);
    }
    let uncommitted = match row.live_tree() {
        Some(tree) => git(&tree, &["status", "--porcelain"])?.lines().count(),
        None => 0,
    };
    Ok(Some(Diff {
        ahead: ahead(repo, base, &branch)?,
        behind: ahead(repo, &branch, base)?,
        stat: git(repo, &["diff", "--stat", &format!("{base}...{branch}")])?,
        uncommitted,
    }))
}

/// Removes the worktrees of tasks that were cancelled or failed more than a day ago.
pub fn sweep_stale(core: &Core) -> anyhow::Result<()> {
    let ids: Vec<i64> = core.db.with(|c| {
        Ok(c.prepare(
            "SELECT id FROM tasks WHERE worktree IS NOT NULL AND status IN ('cancelled','failed')
               AND finished_at < ?1",
        )?
        .query_map([now_ms() - STALE_MS], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?)
    })?;
    for id in ids {
        let r = load(core, id).and_then(|row| match row {
            // Checked again under the lock, as in `settle`: a reopened task is not stale.
            Some(row) => with_repo(row.repo(), || match load(core, id)? {
                Some(now)
                    if now.project.id == row.project.id
                        && matches!(now.status.as_str(), "cancelled" | "failed")
                        && !is_merging(core, id) =>
                {
                    remove_locked(core, &now, false).map(|()| changed(core, &now))
                }
                _ => Ok(()),
            }),
            None => Ok(()),
        });
        if let Err(e) = r {
            tracing::warn!("task {id} worktree clean-up: {e:#}");
        }
    }
    Ok(())
}

/// App start: empties `.trash` (what `discard` has not finished deleting), worktrees under the root that no task owns
/// (`<project id>/<task id>` directories only), stale ones, and those of tasks that are finished with them.
pub fn sweep(core: &Core) -> anyhow::Result<()> {
    let root = root(core);
    let _ = std::fs::remove_dir_all(root.join(".trash"));
    let numbered = |dir: &Path| -> Vec<(i64, PathBuf)> {
        std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .filter_map(|e| Some((e.file_name().to_str()?.parse().ok()?, e.path())))
            .collect()
    };
    for (pid, dir) in numbered(&root) {
        let repo = projects::get(core, pid).ok().map(|p| PathBuf::from(p.path));
        for (tid, path) in numbered(&dir) {
            let owner: Option<String> = core.db.with(|c| {
                Ok(
                    c.query_row("SELECT worktree FROM tasks WHERE id = ?1", [tid], |r| {
                        r.get(0)
                    })
                    .optional()?
                    .flatten(),
                )
            })?;
            if owner.is_some_and(|o| Path::new(&o) == path) {
                continue;
            }
            tracing::info!("removing the orphaned worktree {}", path.display());
            let _ = std::fs::remove_dir_all(&path);
        }
        let _ = std::fs::remove_dir(&dir);
        if let Some(repo) = repo {
            let _ = with_repo(&repo, || git(&repo, &["worktree", "prune"]));
        }
    }
    sweep_stale(core)?;
    let done: Vec<i64> = core.db.with(|c| {
        Ok(
            c.prepare("SELECT id FROM tasks WHERE worktree IS NOT NULL AND status = 'done'")?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?,
        )
    })?;
    for id in done {
        if let Err(e) = settle(core, id) {
            tracing::warn!("task {id} worktree clean-up: {e:#}");
        }
    }
    Ok(())
}

// ---- fork points (`tasks/speculate.rs`) -----------------------------------------------------------------

/// Saves the worktree `tree` as it is now, as a commit at `refname` whose parent is HEAD and whose files are
/// the worktree's, uncommitted changes and untracked files included (ignored ones not). It goes through an index
/// of its own, so the worktree, its index and its branch stay as they are. Returns the commit.
pub fn save_fork(tree: &Path, refname: &str) -> anyhow::Result<String> {
    let head = git(tree, &["rev-parse", "HEAD"])?;
    let path = git(tree, &["rev-parse", "--git-path", "index.ioti-fork"])?;
    let index = tree.join(path);
    let run = |args: &[&str]| -> anyhow::Result<String> {
        let out = ioti_platform::process::command("git")
            .arg("-C")
            .arg(tree)
            .args(args)
            .env("GIT_INDEX_FILE", &index)
            .env("GIT_AUTHOR_NAME", "IOTI")
            .env("GIT_AUTHOR_EMAIL", "ioti@localhost")
            .env("GIT_COMMITTER_NAME", "IOTI")
            .env("GIT_COMMITTER_EMAIL", "ioti@localhost")
            .output()?;
        if !out.status.success() {
            bail!(
                "git {}: {}",
                args.join(" "),
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    let commit = (|| {
        run(&["read-tree", "HEAD"])?;
        run(&["add", "-A"])?;
        let files = run(&["write-tree"])?;
        run(&["commit-tree", &files, "-p", &head, "-m", "IOTI fork point"])
    })();
    let _ = std::fs::remove_file(&index);
    let commit = commit?;
    git(tree, &["update-ref", refname, &commit])?;
    Ok(commit)
}

/// Puts the worktree `tree` back at the fork point `refname` (`save_fork`): `branch` at the HEAD of that
/// moment, checked out, with the changes that were uncommitted then back as unstaged changes. Commits and
/// changes made since are gone; ignored files stay. Returns the HEAD it went back to.
pub fn rewind(tree: &Path, branch: &str, refname: &str) -> anyhow::Result<String> {
    let fork = git(
        tree,
        &["rev-parse", "--verify", &format!("{refname}^{{commit}}")],
    )?;
    let head = git(tree, &["rev-parse", &format!("{fork}^")])?;
    // Whatever the turn left half done: none of them is in progress as a rule, so their errors say nothing.
    for op in ["rebase", "merge", "cherry-pick"] {
        let _ = git(tree, &[op, "--abort"]);
    }
    git(tree, &["checkout", "-q", "-f", "-B", branch, &fork])?;
    git(tree, &["clean", "-q", "-fd"])?;
    git(tree, &["reset", "-q", &head])?;
    Ok(head)
}

/// Deletes the ref `refname` in `repo`, if it is there.
pub fn drop_ref(repo: &Path, refname: &str) {
    if git(repo, &["rev-parse", "--verify", "--quiet", refname]).is_ok()
        && let Err(e) = git(repo, &["update-ref", "-d", refname])
    {
        tracing::warn!("could not delete {refname}: {e:#}");
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::path::Path;

    use ioti_platform::process;

    pub fn sh(dir: &Path, cmd: &str) {
        let ok = process::command(process::bash())
            .arg("-c")
            .arg(cmd)
            .current_dir(dir)
            .status()
            .unwrap()
            .success();
        assert!(ok, "{cmd}");
    }

    /// A temp git repo with one commit on `main`. Line ends stay as they are written, whatever the git of this
    /// machine is set to (Git for Windows turns them into CRLF at a checkout).
    pub fn temp_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        sh(
            dir.path(),
            "git init -q -b main && git config user.name t && git config user.email t@t && git config core.autocrlf false && echo hi > README.md && git add -A && git commit -qm init",
        );
        dir
    }

    #[test]
    fn git_reports_stdout_and_stderr() {
        let repo = temp_repo();
        assert_eq!(
            super::git(repo.path(), &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap(),
            "main"
        );
        let err = super::git(repo.path(), &["rev-parse", "--verify", "nope"]).unwrap_err();
        assert!(err.to_string().starts_with("git rev-parse"), "{err}");
    }

    use std::sync::Arc;

    use super::*;
    use crate::bots::{self, BotInput};
    use crate::testutil;

    struct Fix {
        core: Arc<Core>,
        repo: tempfile::TempDir,
        project: Project,
        bot_id: i64,
        _dir: tempfile::TempDir,
    }

    impl Fix {
        fn new() -> Fix {
            let (core, _llm, dir) = testutil::core(vec![], 200_000);
            let repo = temp_repo();
            let project = projects::create(&core, repo.path().to_str().unwrap(), None, None)
                .unwrap()
                .project;
            let bot = BotInput {
                name: "Ann".into(),
                model: "test/m".into(),
                ..Default::default()
            };
            let bot_id = bots::create(&core, &bot).unwrap().id;
            Fix {
                core,
                repo,
                project,
                bot_id,
                _dir: dir,
            }
        }

        /// A task row in the project (no runtime behind it), with its worktree.
        fn task(&self, status: &str) -> (i64, PathBuf) {
            let thread = ioti_core::thread::create(&self.core, Some(self.bot_id)).unwrap();
            let id = self
                .core
                .db
                .with(|c| {
                    c.execute(
                        "INSERT INTO tasks(bot_id, thread_id, project_id, title, model, status, created_at, updated_at, finished_at)
                         VALUES (?1, ?2, ?3, 't', 'test/m', ?4, 1, 1, 1)",
                        params![self.bot_id, thread, self.project.id, status],
                    )?;
                    Ok(c.last_insert_rowid())
                })
                .unwrap();
            let ready = ensure(&self.core, id).unwrap().unwrap();
            assert!(ready.created && ready.notes.is_empty(), "{ready:?}");
            (id, ready.path)
        }

        fn main(&self) -> &Path {
            self.repo.path()
        }

        fn row(&self, id: i64) -> Row {
            load(&self.core, id).unwrap().unwrap()
        }

        fn state(&self, id: i64) -> String {
            self.row(id).merge_state
        }

        async fn integrate(&self, id: i64) -> Outcome {
            integrate(&self.core, id, false)
                .await
                .unwrap()
                .unwrap()
                .outcome
        }

        /// What `task` action `merge` does: the worktree again from the branch, the integration, the clean-up.
        async fn merge_again(&self, id: i64) -> Outcome {
            let held = merging(&self.core, id);
            ensure(&self.core, id).unwrap();
            let outcome = self.integrate(id).await;
            drop(held);
            settle(&self.core, id).unwrap();
            outcome
        }

        fn set(&self, id: i64, sql: &str) {
            self.core
                .db
                .with(|c| Ok(c.execute(&format!("UPDATE tasks SET {sql} WHERE id = ?1"), [id])?))
                .unwrap();
        }

        fn log(&self, range: &str) -> Vec<String> {
            let out = git(self.main(), &["log", "--format=%s", range]).unwrap();
            out.lines().map(String::from).collect()
        }
    }

    fn commit(dir: &Path, file: &str, content: &str) {
        sh(
            dir,
            &format!("echo {content} > {file} && git add -A && git commit -qm '{file} {content}'"),
        );
    }

    fn read(dir: &Path, file: &str) -> String {
        std::fs::read_to_string(dir.join(file))
            .unwrap()
            .trim()
            .to_owned()
    }

    fn merged(o: &Outcome) -> bool {
        matches!(o, Outcome::Merged { .. })
    }

    #[test]
    fn default_root_of_a_data_dir_outside_the_system_s_place_is_inside_it() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(default_root(dir.path()), dir.path().join("wt"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn two_tasks_changing_different_files_both_merge() {
        let f = Fix::new();
        let (a, tree_a) = f.task("done");
        let (b, tree_b) = f.task("done");
        assert_eq!(tree_a, root(&f.core).join(format!("{}/{a}", f.project.id)));
        assert_eq!(
            git(&tree_b, &["branch", "--show-current"]).unwrap(),
            branch_name(b)
        );
        commit(&tree_a, "a.txt", "A");
        commit(&tree_b, "b.txt", "B");
        let Outcome::Merged { range, .. } = f.integrate(a).await else {
            panic!("a is not merged")
        };
        let tip = git(f.main(), &["rev-parse", "--short=7", "main"]).unwrap();
        assert!(range.ends_with(&format!("..{tip}")), "{range}");
        assert!(merged(&f.integrate(b).await));
        // Both are in the main checkout, on one line of history.
        assert_eq!(
            (read(f.main(), "a.txt"), read(f.main(), "b.txt")),
            ("A".into(), "B".into())
        );
        assert_eq!(f.log("main"), ["b.txt B", "a.txt A", "init"]);
        assert_eq!(
            git(f.main(), &["rev-list", "--merges", "main"]).unwrap(),
            ""
        );
        let row = f.row(b);
        let head = git(f.main(), &["rev-parse", "main"]).unwrap();
        assert_eq!(
            (row.merge_state.as_str(), row.base_sha.as_deref()),
            ("merged", Some(head.as_str()))
        );
        // Nothing new: stays merged.
        assert_eq!(f.integrate(b).await, Outcome::None);
        assert_eq!(f.state(b), "merged");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn same_line_conflicts_and_the_rebase_is_aborted() {
        let f = Fix::new();
        let (a, tree_a) = f.task("done");
        let (b, tree_b) = f.task("done");
        commit(&tree_a, "README.md", "from-a");
        commit(&tree_b, "README.md", "from-b");
        assert!(merged(&f.integrate(a).await));
        let r = integrate(&f.core, b, false).await.unwrap().unwrap();
        assert_eq!(
            r.outcome,
            Outcome::Conflict {
                files: vec!["README.md".into()]
            }
        );
        assert!(!r.dirty);
        // The worktree is back on the task's own commit, with no rebase in progress.
        assert_eq!(read(&tree_b, "README.md"), "from-b");
        assert_eq!(git(&tree_b, &["status", "--porcelain"]).unwrap(), "");
        assert_eq!(
            (f.state(b), read(f.main(), "README.md")),
            ("pending".into(), "from-a".into())
        );
        give_up(&f.core, b, "conflict").unwrap();
        assert_eq!(f.state(b), "conflict");
        // Done with its turn: the worktree goes, the branch keeps the commit.
        assert!(settle(&f.core, b).unwrap() && !tree_b.exists());
        assert_eq!(
            f.log(&format!("main..{}", branch_name(b))),
            ["README.md from-b"]
        );
        // Reopened, the task gets it back from the branch and resolves it by itself (it rebases, so the
        // recorded base is no longer under the branch).
        assert!(ensure(&f.core, b).unwrap().unwrap().created);
        assert_eq!(read(&tree_b, "README.md"), "from-b");
        sh(
            &tree_b,
            "git rebase main >/dev/null 2>&1; echo both > README.md && git add -A && GIT_EDITOR=true git rebase --continue >/dev/null",
        );
        assert!(merged(&f.integrate(b).await));
        assert_eq!(read(f.main(), "README.md"), "both");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn main_checkout_in_the_way_blocks_the_merge() {
        let f = Fix::new();
        let (a, tree) = f.task("done");
        commit(&tree, "README.md", "task");
        commit(&tree, "new.txt", "task");
        // An uncommitted edit of a file the task changed, and an untracked file it adds.
        sh(
            f.main(),
            "echo mine > README.md && echo mine > new.txt && echo other > unrelated.txt",
        );
        let Outcome::Blocked(why) = f.integrate(a).await else {
            panic!("not blocked")
        };
        assert!(
            why.contains("uncommitted changes") && why.contains("README.md, new.txt"),
            "{why}"
        );
        assert_eq!(
            (f.state(a), read(f.main(), "README.md")),
            ("blocked".into(), "mine".into())
        );
        assert_eq!(f.log("main"), ["init"]);
        // The worktree goes; the next try makes it again from the branch (`task` action `merge`).
        assert!(settle(&f.core, a).unwrap() && !tree.exists());
        // Another branch checked out in the main checkout.
        sh(
            f.main(),
            "git checkout -q README.md && rm new.txt && git checkout -q -b side",
        );
        let Outcome::Blocked(why) = f.merge_again(a).await else {
            panic!("not blocked")
        };
        assert!(why.contains("is on `side`, not on `main`"), "{why}");
        assert!(!tree.exists());
        // Out of the way (the unrelated untracked file stays): the next try merges.
        sh(f.main(), "git checkout -q main");
        assert!(merged(&f.merge_again(a).await));
        assert!(!tree.exists() && f.row(a).worktree.is_none());
        assert_eq!(
            (read(f.main(), "README.md"), read(f.main(), "unrelated.txt")),
            ("task".into(), "other".into())
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_hold_keeps_the_commits_on_the_branch() {
        let f = Fix::new();
        let (a, tree) = f.task("done");
        commit(&tree, "a.txt", "A");
        sh(&tree, "echo wip > wip.txt");
        let r = integrate(&f.core, a, true).await.unwrap().unwrap();
        assert_eq!((r.outcome, r.dirty), (Outcome::Held, true));
        assert_eq!(
            (f.state(a), f.log("main")),
            ("held".into(), vec!["init".to_owned()])
        );
        // A later turn without the hold merges; the uncommitted file is reported and goes with the worktree.
        let r = integrate(&f.core, a, false).await.unwrap().unwrap();
        assert!(merged(&r.outcome) && r.dirty);
        assert!(!f.main().join("wip.txt").exists());
        assert!(settle(&f.core, a).unwrap() && !tree.exists());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn rebase_onto_a_rewritten_base_moves_only_the_tasks_commits() {
        let f = Fix::new();
        commit(f.main(), "base.txt", "one");
        let (a, tree) = f.task("done");
        commit(&tree, "a.txt", "A");
        // The base commit is rewritten: another hash and another content. A plain `git rebase main` would
        // replay the old `base.txt one` commit as the task's and conflict.
        sh(
            f.main(),
            "echo two > base.txt && git commit -qa --amend -m 'base.txt two'",
        );
        assert!(merged(&f.integrate(a).await));
        assert_eq!(f.log("main"), ["a.txt A", "base.txt two", "init"]);
        assert_eq!(read(f.main(), "base.txt"), "two");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn worktree_carries_ignored_dirs_and_follows_its_base() {
        let f = Fix::new();
        sh(
            f.main(),
            "echo target > .gitignore && git add -A && git commit -qm ignore && mkdir -p target/debug && echo obj > target/debug/lib",
        );
        let (a, tree) = f.task("queued");
        assert_eq!(carry_paths(&f.project), ["target"]);
        assert_eq!(read(&tree, "target/debug/lib"), "obj");
        // Checked out after the clone: no source is older than a cloned artifact (design 5.7).
        let mtime = |p: PathBuf| std::fs::metadata(p).unwrap().modified().unwrap();
        assert!(mtime(tree.join("README.md")) >= mtime(tree.join("target/debug/lib")));
        assert!(!is_dirty(&tree).unwrap());
        // The base moves while the task has commits: the next turn starts on top of it.
        commit(&tree, "a.txt", "A");
        commit(f.main(), "m.txt", "M");
        let again = ensure(&f.core, a).unwrap().unwrap();
        assert!(!again.created && again.path == tree);
        assert_eq!(read(&tree, "m.txt"), "M");
        let head = git(f.main(), &["rev-parse", "main"]).unwrap();
        assert_eq!(f.row(a).base_sha.as_deref(), Some(head.as_str()));
        // A dirty worktree is left alone.
        sh(&tree, "echo wip >> a.txt");
        commit(f.main(), "n.txt", "N");
        ensure(&f.core, a).unwrap();
        assert!(!tree.join("n.txt").exists());
        // Removed with commits on the branch: the branch stays and the next turn's worktree is made from it.
        sh(&tree, "git checkout -q a.txt");
        // A server the task started goes with its worktree.
        let server = crate::dev_servers::Spec {
            name: String::new(),
            command: "sleep 300".into(),
            cwd: tree.to_string_lossy().into_owned(),
            env: Default::default(),
            port: None,
        };
        crate::dev_servers::start(&f.core, f.project.id, "web", Some(&server), None, Some(a))
            .unwrap();
        remove(&f.core, &f.row(a), false).unwrap();
        let row = f.row(a);
        assert!(row.worktree.is_none() && !tree.exists());
        for _ in 0..200 {
            if crate::dev_servers::get(&f.core, f.project.id, "web")
                .unwrap()
                .is_none()
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(
            crate::dev_servers::get(&f.core, f.project.id, "web")
                .unwrap()
                .is_none()
        );
        assert!(git(f.main(), &["rev-parse", "--verify", &row.branch()]).is_ok());
        let back = ensure(&f.core, a).unwrap().unwrap();
        assert!(back.created);
        assert_eq!(
            (read(&tree, "a.txt"), read(&tree, "n.txt")),
            ("A".into(), "N".into())
        );
        assert_eq!(read(&tree, "target/debug/lib"), "obj");
        // A task that reads the main checkout gets no worktree.
        f.core
            .db
            .with(|c| {
                Ok(c.execute(
                    "UPDATE tasks SET isolation = 'none', worktree = NULL WHERE id = ?1",
                    [a],
                )?)
            })
            .unwrap();
        assert!(ensure(&f.core, a).unwrap().is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn reopened_task_gets_its_worktree_back_after_the_clean_up() {
        let f = Fix::new();
        sh(
            f.main(),
            "echo target > .gitignore && git add -A && git commit -qm ignore && mkdir -p target/debug && echo obj > target/debug/lib",
        );
        // Merged and settled: the directory and the branch are gone (nothing empty is left behind).
        let (a, tree) = f.task("done");
        commit(&tree, "a.txt", "A");
        assert!(merged(&f.integrate(a).await));
        assert!(settle(&f.core, a).unwrap());
        let row = f.row(a);
        assert!(row.worktree.is_none() && !tree.exists());
        assert!(git(f.main(), &["rev-parse", "--verify", &row.branch()]).is_err());
        // `main` moves on; the task is reopened: a fresh branch from the current `main`, carried paths and all.
        commit(f.main(), "m.txt", "M");
        let back = ensure(&f.core, a).unwrap().unwrap();
        assert!(back.created && back.path == tree && is_tree(&tree));
        assert_eq!(
            git(&tree, &["branch", "--show-current"]).unwrap(),
            branch_name(a)
        );
        let head = git(f.main(), &["rev-parse", "main"]).unwrap();
        assert_eq!(git(&tree, &["rev-parse", "HEAD"]).unwrap(), head);
        assert_eq!(f.row(a).base_sha.as_deref(), Some(head.as_str()));
        assert_eq!(read(&tree, "m.txt"), "M");
        assert_eq!(read(&tree, "target/debug/lib"), "obj");
        // The fresh branch has nothing the base lacks: still nothing to merge, so it stays `merged`.
        assert_eq!(f.integrate(a).await, Outcome::None);
        assert_eq!(f.state(a), "merged");
        // It works there: a new commit merges.
        commit(&tree, "b.txt", "B");
        assert!(merged(&f.integrate(a).await));
        assert_eq!(read(f.main(), "b.txt"), "B");

        // What task #77 met: the row still names the path, but only an empty directory is there.
        let (b, tree_b) = f.task("done");
        let tree_text = text(&tree_b);
        git(f.main(), &["worktree", "remove", "--force", &tree_text]).unwrap();
        git(f.main(), &["branch", "-D", &branch_name(b)]).unwrap();
        std::fs::create_dir_all(&tree_b).unwrap();
        assert!(f.row(b).worktree.is_some() && !is_tree(&tree_b));
        let back = ensure(&f.core, b).unwrap().unwrap();
        assert!(back.created && back.replaced.is_some() && is_tree(&tree_b));
        assert_eq!(read(&tree_b, "b.txt"), "B");
        assert!(
            back.notes[0].contains("the branch was gone"),
            "{:?}",
            back.notes
        );
        let siblings = || std::fs::read_dir(tree_b.parent().unwrap()).unwrap().count();
        let before = siblings();

        // A `.git` whose bookkeeping in the main repository is gone is deleted and made again from the
        // branch: what is committed comes back, a loose file does not, and nothing is left beside it.
        commit(&tree_b, "c.txt", "C");
        sh(&tree_b, "echo loose > loose.txt");
        let admin = git(&tree_b, &["rev-parse", "--absolute-git-dir"]).unwrap();
        std::fs::remove_dir_all(admin).unwrap();
        assert!(tree_b.join(".git").exists() && !is_tree(&tree_b));
        let back = ensure(&f.core, b).unwrap().unwrap();
        assert!(back.created && back.replaced.is_some() && is_tree(&tree_b));
        assert_eq!(read(&tree_b, "c.txt"), "C");
        assert!(!tree_b.join("loose.txt").exists());
        let note = &back.notes[0];
        assert!(note.contains("deleted and remade from branch"), "{note}");
        assert_eq!(siblings(), before);

        // It cannot be made (a ref in the way of the branch name): an error, and no directory to run in.
        let (c, tree_c) = f.task("done");
        remove(&f.core, &f.row(c), false).unwrap();
        git(f.main(), &["branch", &format!("{}/x", branch_name(c))]).unwrap();
        let err = format!("{:#}", ensure(&f.core, c).unwrap_err());
        assert!(
            err.contains("could not make the worktree") && err.contains(&branch_name(c)),
            "{err}"
        );
        assert!(!tree_c.exists());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn settle_keeps_the_worktree_of_a_turn_that_starts_meanwhile() {
        let f = Fix::new();
        let (a, tree) = f.task("done");
        // `settle` passes its first checks, then waits for the repo lock (held by `ensure` of a new turn).
        let lock = lock_of(&REPO_LOCKS, Path::new(&f.project.path));
        let held = lock.lock().unwrap();
        let core = f.core.clone();
        let settling = std::thread::spawn(move || settle(&core, a).unwrap());
        std::thread::sleep(std::time::Duration::from_millis(300));
        // The turn set its status before taking the lock, and reuses the worktree.
        f.core
            .db
            .with(|c| Ok(c.execute("UPDATE tasks SET status = 'queued' WHERE id = ?1", [a])?))
            .unwrap();
        drop(held);
        assert!(!settling.join().unwrap());
        assert!(is_tree(&tree) && f.row(a).worktree.is_some());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn worktrees_are_removed_when_the_task_is_finished_with_them() {
        let f = Fix::new();
        let set = |id: i64, sql: &str| {
            f.core
                .db
                .with(|c| Ok(c.execute(&format!("UPDATE tasks SET {sql} WHERE id = ?1"), [id])?))
                .unwrap();
        };
        let branch = |id: i64| {
            git(
                f.main(),
                &["rev-parse", "--verify", "--quiet", &branch_name(id)],
            )
            .is_ok()
        };

        // Merged, but an open queue entry keeps the worktree until it is closed.
        let (a, tree_a) = f.task("done");
        commit(&tree_a, "a.txt", "A");
        assert!(merged(&f.integrate(a).await));
        let entry = f.core.db.with(|c| {
            c.execute(
                "INSERT INTO task_reports(bot_id, task_id, kind, body, raw, created_at, updated_at) VALUES (?1, ?2, 'report', '{}', '', 1, 1)",
                params![f.bot_id, a],
            )?;
            Ok(c.last_insert_rowid())
        }).unwrap();
        assert!(!settle(&f.core, a).unwrap() && tree_a.exists());
        crate::reports::resolve(&f.core, None, entry, "").unwrap();
        assert!(!tree_a.exists() && !branch(a));
        let row = f.row(a);
        assert_eq!((row.worktree, row.merge_state.as_str()), (None, "merged"));
        assert_eq!(
            git(f.main(), &["worktree", "list"])
                .unwrap()
                .lines()
                .count(),
            1
        );

        // Still running: kept.
        let (b, tree_b) = f.task("working");
        assert!(!settle(&f.core, b).unwrap());
        // Done with nothing to integrate: removed with its branch, uncommitted changes and all.
        set(b, "status = 'done'");
        sh(&tree_b, "echo wip > wip.txt && echo more >> README.md");
        assert!(settle(&f.core, b).unwrap() && !tree_b.exists() && !branch(b));
        // Waiting on a pull request: the worktree goes, the branch stays.
        let (p, tree_p) = f.task("done");
        set(p, "merge_state = 'pr_open'");
        assert!(settle(&f.core, p).unwrap() && !tree_p.exists() && branch(p));

        // Cancelled: kept for a day, then removed; the branch stays while it has commits of its own.
        let (c, tree_c) = f.task("cancelled");
        let (d, tree_d) = f.task("failed");
        commit(&tree_c, "c.txt", "C");
        set(
            c,
            &format!("finished_at = {}", now_ms() - STALE_MS + 60_000),
        );
        set(d, &format!("finished_at = {}", now_ms() - STALE_MS - 1));
        sweep_stale(&f.core).unwrap();
        assert!(tree_c.exists() && !tree_d.exists() && !branch(d));
        set(c, &format!("finished_at = {}", now_ms() - STALE_MS - 1));
        // App start: also drops directories no task owns, but only `<project>/<task>` ones.
        let orphan = root(&f.core).join(format!("{}/999", f.project.id));
        let foreign = root(&f.core).join("w1");
        std::fs::create_dir_all(&orphan).unwrap();
        std::fs::create_dir_all(&foreign).unwrap();
        let (e, tree_e) = f.task("working");
        sweep(&f.core).unwrap();
        assert!(!tree_c.exists() && branch(c) && f.row(c).worktree.is_none());
        assert!(!orphan.exists() && foreign.exists() && tree_e.exists());
        assert!(f.row(e).worktree.is_some());
    }

    /// A finished task with one commit on its branch, held by its sub-agent.
    async fn held(f: &Fix, file: &str) -> (i64, PathBuf) {
        let (id, tree) = f.task("done");
        commit(&tree, file, "x");
        let r = integrate(&f.core, id, true).await.unwrap().unwrap();
        assert_eq!(r.outcome, Outcome::Held);
        (id, tree)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn finished_tasks_give_up_their_worktree_whatever_the_integration() {
        let f = Fix::new();
        let unmerged = |id: i64| f.log(&format!("main..{}", branch_name(id)));
        // Held, and blocked because integrating by pull request is not there yet: the worktree goes, the
        // branch keeps the commit.
        let (h, tree_h) = held(&f, "h.txt").await;
        let (p, tree_p) = f.task("done");
        commit(&tree_p, "p.txt", "x");
        f.set(p, "integrate = 'pr'");
        assert!(matches!(f.integrate(p).await, Outcome::Blocked(_)));
        for (id, tree) in [(h, &tree_h), (p, &tree_p)] {
            assert!(settle(&f.core, id).unwrap() && !tree.exists());
            assert!(f.row(id).worktree.is_none());
            assert_eq!(unmerged(id).len(), 1);
        }
        // `task` action `merge` makes it again from the branch and merges; nothing stays behind.
        assert!(merged(&f.merge_again(h).await));
        assert_eq!(read(f.main(), "h.txt"), "x");
        assert!(!tree_h.exists() && f.row(h).worktree.is_none());
        // Still by pull request: blocked again, and the worktree does not stay either.
        assert!(matches!(f.merge_again(p).await, Outcome::Blocked(_)));
        assert!(!tree_p.exists() && f.row(p).worktree.is_none());
        // Reopened, the next turn works on the branch's commit.
        f.set(p, "status = 'queued'");
        assert!(ensure(&f.core, p).unwrap().unwrap().created);
        assert_eq!(read(&tree_p, "p.txt"), "x");
        f.set(p, "status = 'done', integrate = 'local'");
        assert!(merged(&f.merge_again(p).await));
        assert!(!tree_p.exists());

        // While `task` action `merge` holds a task, the clean-up leaves its worktree alone.
        let (m, tree_m) = f.task("done");
        let merging_m = merging(&f.core, m);
        assert!(!settle(&f.core, m).unwrap() && tree_m.exists());
        drop(merging_m);
        assert!(settle(&f.core, m).unwrap() && !tree_m.exists());

        // Deleted by hand (2026-12): the row names a directory that is gone. `task` action `get`'s diff reads the
        // branch, and `task` action `merge` makes the worktree again.
        let (g, tree_g) = held(&f, "g.txt").await;
        std::fs::remove_dir_all(&tree_g).unwrap();
        git(f.main(), &["worktree", "prune"]).unwrap();
        assert_eq!(diff(&f.core, g).unwrap().unwrap().ahead, 1);
        assert!(merged(&f.merge_again(g).await));
        assert!(!tree_g.exists() && f.row(g).worktree.is_none());
        // The same, cleared at app start: the row lets go of the path, the branch stays.
        let (s, tree_s) = held(&f, "s.txt").await;
        std::fs::remove_dir_all(&tree_s).unwrap();
        // Remnants git cannot use: a `.git` file alone, and a worktree whose bookkeeping is gone (its loose
        // file is no uncommitted work: `ensure` would delete it too).
        let (k, tree_k) = held(&f, "k.txt").await;
        std::fs::remove_dir_all(&tree_k).unwrap();
        std::fs::create_dir_all(&tree_k).unwrap();
        std::fs::write(tree_k.join(".git"), "gitdir: /nonexistent/worktrees/k\n").unwrap();
        let (u, tree_u) = held(&f, "u.txt").await;
        sh(&tree_u, "echo loose > loose.txt");
        let admin = git(&tree_u, &["rev-parse", "--absolute-git-dir"]).unwrap();
        std::fs::remove_dir_all(admin).unwrap();
        sweep(&f.core).unwrap();
        for (id, tree) in [(s, &tree_s), (k, &tree_k), (u, &tree_u)] {
            assert!(!tree.exists() && f.row(id).worktree.is_none(), "{id}");
            assert_eq!(unmerged(id).len(), 1);
        }
        assert_eq!(
            git(f.main(), &["worktree", "list"])
                .unwrap()
                .lines()
                .count(),
            1
        );
        assert!(merged(&f.merge_again(u).await));
        assert_eq!(read(f.main(), "u.txt"), "x");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn worktree_of_a_project_whose_repository_is_gone_is_cleared() {
        let f = Fix::new();
        let (a, tree) = held(&f, "a.txt").await;
        let away = f.main().with_extension("away");
        std::fs::rename(f.main(), &away).unwrap();
        let removed = settle(&f.core, a);
        std::fs::rename(&away, f.main()).unwrap();
        assert!(removed.unwrap() && !tree.exists() && f.row(a).worktree.is_none());
        assert_eq!(f.log(&format!("main..{}", branch_name(a))).len(), 1);
    }

    /// A bare remote `origin` of the main checkout, `main` tracking `origin/main`, and someone else's clone of
    /// it that pushes to it.
    fn remote(f: &Fix) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let bare = dir.path().join("remote.git");
        sh(
            f.main(),
            &format!(
                "git clone -q --bare . '{0}' && git remote add origin '{0}' && git fetch -q origin && git branch -q -u origin/main main",
                bare.display()
            ),
        );
        sh(
            dir.path(),
            &format!(
                "git clone -q '{}' other && cd other && git config user.name o && git config user.email o@o && git config core.autocrlf false",
                bare.display()
            ),
        );
        let other = dir.path().join("other");
        (dir, other)
    }

    fn push(other: &Path, file: &str, content: &str) {
        commit(other, file, content);
        sh(other, "git push -q origin main");
    }

    fn rev(dir: &Path, r: &str) -> String {
        git(dir, &["rev-parse", r]).unwrap()
    }

    /// The remote's `main`.
    fn remote_main(f: &Fix) -> String {
        let out = git(f.main(), &["ls-remote", "origin", "refs/heads/main"]).unwrap();
        out.split_whitespace().next().unwrap().to_owned()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_new_worktree_and_the_rebase_start_from_the_remote_s_latest() {
        let f = Fix::new();
        let (_remote, other) = remote(&f);
        push(&other, "r1.txt", "R1");
        sh(f.main(), "echo mine > loose.txt");
        let (a, tree) = f.task("done");
        assert_eq!(read(&tree, "r1.txt"), "R1");
        // The main checkout was fast-forwarded with it; its uncommitted file stays.
        assert_eq!(rev(f.main(), "main"), rev(f.main(), "origin/main"));
        assert_eq!(
            (read(f.main(), "r1.txt"), read(f.main(), "loose.txt")),
            ("R1".into(), "mine".into())
        );
        // Pushed during the turn: the integration rebases onto it. Nothing is pushed.
        push(&other, "r2.txt", "R2");
        commit(&tree, "a.txt", "A");
        assert!(merged(&f.integrate(a).await));
        assert_eq!(f.log("main"), ["a.txt A", "r2.txt R2", "r1.txt R1", "init"]);
        assert_eq!(read(f.main(), "r2.txt"), "R2");
        assert_eq!(remote_main(&f), rev(&other, "main"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_default_branch_checked_out_nowhere_moves_by_its_ref() {
        let f = Fix::new();
        let (_remote, other) = remote(&f);
        sh(f.main(), "git switch -q -c side");
        push(&other, "r1.txt", "R1");
        let (_a, tree) = f.task("done");
        assert_eq!(read(&tree, "r1.txt"), "R1");
        assert_eq!(rev(f.main(), "main"), rev(f.main(), "origin/main"));
        // The main checkout stays on its branch, untouched.
        assert_eq!(rev(f.main(), "HEAD"), rev(f.main(), "side"));
        assert!(!f.main().join("r1.txt").exists());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn uncommitted_changes_the_remote_s_commits_would_overwrite_keep_the_local_branch() {
        let f = Fix::new();
        let (_remote, other) = remote(&f);
        let init = rev(f.main(), "main");
        push(&other, "README.md", "theirs");
        sh(f.main(), "echo wip > README.md");
        let (a, tree) = f.task("done");
        assert_eq!(read(&tree, "README.md"), "hi");
        assert_eq!(rev(f.main(), "main"), init);
        assert_eq!(read(f.main(), "README.md"), "wip");
        commit(&tree, "a.txt", "A");
        assert!(merged(&f.integrate(a).await));
        assert_eq!(read(f.main(), "README.md"), "wip");
        assert_eq!(f.log("main"), ["a.txt A", "init"]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn local_commits_ahead_of_the_remote_stay_and_are_not_pushed() {
        let f = Fix::new();
        let (_remote, other) = remote(&f);
        commit(f.main(), "l.txt", "L");
        let (a, tree) = f.task("done");
        assert_eq!(read(&tree, "l.txt"), "L");
        commit(&tree, "a.txt", "A");
        assert!(merged(&f.integrate(a).await));
        assert_eq!(f.log("main"), ["a.txt A", "l.txt L", "init"]);
        assert_eq!(remote_main(&f), rev(&other, "main"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_diverged_default_branch_keeps_its_commits_and_goes_on_from_them() {
        let f = Fix::new();
        let (_remote, other) = remote(&f);
        commit(f.main(), "l.txt", "L");
        push(&other, "r1.txt", "R1");
        let (a, tree) = f.task("done");
        assert_eq!(read(&tree, "l.txt"), "L");
        assert!(!tree.join("r1.txt").exists());
        // Fetched, not merged.
        assert_eq!(rev(f.main(), "origin/main"), rev(&other, "main"));
        commit(&tree, "a.txt", "A");
        assert!(merged(&f.integrate(a).await));
        assert_eq!(f.log("main"), ["a.txt A", "l.txt L", "init"]);
        assert_eq!(remote_main(&f), rev(&other, "main"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_failed_fetch_goes_on_from_the_local_branch() {
        let f = Fix::new();
        let (remote_dir, other) = remote(&f);
        push(&other, "r1.txt", "R1");
        let gone = remote_dir.path().join("gone.git");
        git(f.main(), &["remote", "set-url", "origin", &text(&gone)]).unwrap();
        commit(f.main(), "l.txt", "L");
        let (a, tree) = f.task("done");
        assert_eq!(read(&tree, "l.txt"), "L");
        assert!(!tree.join("r1.txt").exists());
        commit(&tree, "a.txt", "A");
        assert!(merged(&f.integrate(a).await));
        assert_eq!(f.log("main"), ["a.txt A", "l.txt L", "init"]);
    }

    #[test]
    fn a_fetch_with_no_answer_is_killed() {
        let repo = temp_repo();
        let started = Instant::now();
        let err = git_within(
            repo.path(),
            &["-c", "alias.wait=!sleep 5", "wait"],
            Duration::from_millis(300),
        )
        .unwrap_err();
        assert!(err.to_string().contains("no answer"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(4));
    }
}
