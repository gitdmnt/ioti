//! OWNER: CoreProjects. A project's development servers: long-running local servers (`vite`, `tauri dev`) the
//! harness starts and keeps, where `bash` would kill them when its call ends.
//!
//! A server is a project and a name. The project's settings keep servers to start by name (`dev_servers` rows);
//! a bot may also start a command of the moment under a name of its own, which the list shows the same way until
//! the app quits. Each server runs `bash -c <command>` in its own process group, with stdout and stderr in one log
//! file under the data dir (`dev-servers/<project id>/<name>.log`), rewritten at each start. Stopping signals the
//! whole group (TERM, then KILL after [`GRACE`]). The servers a task started stop and leave the list when its worktree
//! goes ([`forget_task`]). The app stops every server when it quits ([`stop_all`]), and a watcher in each group
//! ([`watch`]) ends the group when the app ends without doing so (a second quit signal, a crash, KILL); nothing about
//! the processes is saved, so none is taken back after a restart.

use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

use anyhow::{Context as _, bail};
use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};

use ioti_core::{Core, CoreEvent, now_ms};

/// How long a stopped server may take to end after TERM before its group gets KILL.
const GRACE: Duration = Duration::from_secs(3);

/// What starts a server.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Spec {
    pub name: String,
    /// One line run with `bash -c`.
    pub command: String,
    /// Relative to the project's path, or absolute; empty = the project's path.
    #[serde(default)]
    pub cwd: String,
    /// Added to the app's environment.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Shown when set; never detected.
    #[serde(default)]
    pub port: Option<u16>,
}

/// A server kept in the project's settings.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Config {
    pub id: i64,
    pub project_id: i64,
    #[serde(flatten)]
    pub spec: Spec,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    /// Never started since the app started, or stopped by a call.
    Stopped,
    Running,
    /// Ended by itself (`exit_code`, or `signal` when a signal killed it).
    Exited,
}

/// A server as the list shows it: a configured one (started or not) or one started with a command of the moment.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Server {
    pub project_id: i64,
    /// What it runs with: the running process's when it was started, else the configuration's.
    #[serde(flatten)]
    pub spec: Spec,
    /// The `dev_servers` row of its name; None = started with a command of the moment.
    pub config_id: Option<i64>,
    pub status: Status,
    pub exit_code: Option<i32>,
    pub signal: Option<i32>,
    /// None = never started since the app started.
    pub started_at: Option<i64>,
    /// The bot that started it; None = started by hand (or never).
    pub started_by: Option<i64>,
}

type Key = (i64, String);

/// A server started since the app started.
struct Live {
    spec: Spec,
    pid: u32,
    /// Which start this is, so the waiter of an earlier one changes nothing.
    run: u64,
    status: Status,
    exit_code: Option<i32>,
    signal: Option<i32>,
    started_at: i64,
    started_by: Option<i64>,
    /// The task that started it: it stops and leaves the list when the task's worktree goes ([`forget_task`]).
    task: Option<i64>,
    /// A stop was asked for: the end reads `Stopped`, not `Exited`.
    stopping: bool,
    /// The write end of the watcher's pipe ([`watch`]), held only to be closed when the app ends.
    _lifeline: ChildStdin,
}

/// The servers started since the app started, in `Core::state`.
#[derive(Default)]
pub struct Servers {
    live: Mutex<HashMap<Key, Live>>,
    runs: AtomicU64,
}

fn servers(core: &Core) -> Arc<Servers> {
    core.state::<Servers>()
}

impl Servers {
    fn lock(&self) -> MutexGuard<'_, HashMap<Key, Live>> {
        self.live.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Whether `run` of `key` has ended.
    fn ended(&self, key: &Key, run: u64) -> bool {
        self.lock()
            .get(key)
            .is_none_or(|l| l.run != run || l.status != Status::Running)
    }

    /// Asks the running servers among `keys` to stop (TERM to the group) and waits until they have ended, sending
    /// KILL to the groups still there after `GRACE`.
    fn stop(&self, keys: &[Key]) {
        let mut asked = Vec::new();
        {
            let mut live = self.lock();
            for key in keys {
                if let Some(l) = live.get_mut(key).filter(|l| l.status == Status::Running) {
                    l.stopping = true;
                    signal_group(l.pid, libc::SIGTERM);
                    asked.push((key.clone(), l.run, l.pid));
                }
            }
        }
        let wait = |until: Instant| {
            while Instant::now() < until && !asked.iter().all(|(k, r, _)| self.ended(k, *r)) {
                std::thread::sleep(Duration::from_millis(50));
            }
        };
        wait(Instant::now() + GRACE);
        for (key, run, pid) in &asked {
            if !self.ended(key, *run) {
                signal_group(*pid, libc::SIGKILL);
            }
        }
        wait(Instant::now() + Duration::from_secs(2));
    }
}

fn signal_group(pid: u32, signal: i32) {
    // ESRCH: the group is gone already.
    unsafe {
        libc::killpg(pid as libc::pid_t, signal);
    }
}

/// Tells the UI that the servers of `project_id` changed (a start, an end, a configuration).
fn changed(core: &Core, project_id: i64) {
    core.emit(CoreEvent::Host(serde_json::json!({
        "type": "dev_servers_changed",
        "project_id": project_id,
    })));
}

// ---------- configurations ----------

const COLUMNS: &str = "id, project_id, name, command, cwd, env, port";

fn from_row(r: &Row) -> rusqlite::Result<Config> {
    let env: String = r.get(5)?;
    Ok(Config {
        id: r.get(0)?,
        project_id: r.get(1)?,
        spec: Spec {
            name: r.get(2)?,
            command: r.get(3)?,
            cwd: r.get(4)?,
            env: serde_json::from_str(&env).unwrap_or_default(),
            port: r.get(6)?,
        },
    })
}

/// The configured servers of a project (every project's with None), in the order they were added.
pub fn configs(core: &Core, project_id: Option<i64>) -> anyhow::Result<Vec<Config>> {
    core.db.with(|c| {
        let mut st = c.prepare(&format!(
            "SELECT {COLUMNS} FROM dev_servers WHERE ?1 IS NULL OR project_id = ?1 ORDER BY project_id, id"
        ))?;
        Ok(st
            .query_map([project_id], from_row)?
            .collect::<rusqlite::Result<_>>()?)
    })
}

fn config(core: &Core, project_id: i64, name: &str) -> anyhow::Result<Option<Config>> {
    core.db.with(|c| {
        Ok(c.query_row(
            &format!("SELECT {COLUMNS} FROM dev_servers WHERE project_id = ?1 AND name = ?2"),
            params![project_id, name],
            from_row,
        )
        .optional()?)
    })
}

/// The spec trimmed, or why it cannot be saved or started.
fn checked(spec: &Spec) -> anyhow::Result<Spec> {
    let spec = Spec {
        name: spec.name.trim().to_string(),
        command: spec.command.trim().to_string(),
        cwd: spec.cwd.trim().to_string(),
        env: spec
            .env
            .iter()
            .map(|(k, v)| (k.trim().to_string(), v.clone()))
            .collect(),
        port: spec.port,
    };
    if spec.name.is_empty() {
        bail!("the server needs a name");
    }
    if spec.command.is_empty() {
        bail!("the server needs a command");
    }
    if let Some(k) = spec
        .env
        .keys()
        .find(|k| k.is_empty() || k.contains(['=', '\0']))
    {
        bail!("{k:?} is no environment variable name");
    }
    Ok(spec)
}

/// Adds a configured server to the project (`id` None) or changes one. A running server keeps what it was started
/// with until it is started again.
pub fn save(core: &Core, project_id: i64, id: Option<i64>, spec: &Spec) -> anyhow::Result<Config> {
    let spec = checked(spec)?;
    crate::projects::get(core, project_id)?;
    let env = serde_json::to_string(&spec.env)?;
    let id = core.db.with(|c| {
        let taken: Option<i64> = c
            .query_row(
                "SELECT id FROM dev_servers WHERE project_id = ?1 AND name = ?2",
                params![project_id, spec.name],
                |r| r.get(0),
            )
            .optional()?;
        if taken.is_some_and(|t| Some(t) != id) {
            bail!("the project has a server named {:?} already", spec.name);
        }
        match id {
            Some(id) => {
                let n = c.execute(
                    "UPDATE dev_servers SET name = ?3, command = ?4, cwd = ?5, env = ?6, port = ?7
                         WHERE id = ?1 AND project_id = ?2",
                    params![
                        id,
                        project_id,
                        spec.name,
                        spec.command,
                        spec.cwd,
                        env,
                        spec.port
                    ],
                )?;
                if n == 0 {
                    bail!("server {id} does not exist");
                }
                Ok(id)
            }
            None => {
                c.execute(
                    "INSERT INTO dev_servers(project_id, name, command, cwd, env, port, created_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        project_id,
                        spec.name,
                        spec.command,
                        spec.cwd,
                        env,
                        spec.port,
                        now_ms()
                    ],
                )?;
                Ok(c.last_insert_rowid())
            }
        }
    })?;
    changed(core, project_id);
    Ok(Config {
        id,
        project_id,
        spec,
    })
}

/// Removes a configured server. A running one goes on, as a server of a command of the moment.
pub fn delete(core: &Core, id: i64) -> anyhow::Result<()> {
    let project_id: Option<i64> = core.db.with(|c| {
        Ok(c.query_row(
            "DELETE FROM dev_servers WHERE id = ?1 RETURNING project_id",
            [id],
            |r| r.get(0),
        )
        .optional()?)
    })?;
    if let Some(p) = project_id {
        changed(core, p);
    }
    Ok(())
}

// ---------- processes ----------

/// The log file of a server, rewritten at each start.
pub fn log_path(core: &Core, project_id: i64, name: &str) -> PathBuf {
    core.data_dir
        .join("dev-servers")
        .join(project_id.to_string())
        .join(format!("{}.log", urlencoding::encode(name)))
}

/// `cwd` of a spec against the project's path.
fn work_dir(project_path: &str, cwd: &str) -> PathBuf {
    if cwd.is_empty() {
        PathBuf::from(project_path)
    } else {
        Path::new(project_path).join(cwd)
    }
}

fn server(project_id: i64, config_id: Option<i64>, spec: Spec, live: Option<&Live>) -> Server {
    let spec = live.map_or(spec, |l| l.spec.clone());
    Server {
        project_id,
        spec,
        config_id,
        status: live.map_or(Status::Stopped, |l| l.status),
        exit_code: live.and_then(|l| l.exit_code),
        signal: live.and_then(|l| l.signal),
        started_at: live.map(|l| l.started_at),
        started_by: live.and_then(|l| l.started_by),
    }
}

/// The configured servers and the servers of a command of the moment, of one project or of all: configured ones in
/// the order they were added, then the others in the order they started.
pub fn list(core: &Core, project_id: Option<i64>) -> anyhow::Result<Vec<Server>> {
    let configs = configs(core, project_id)?;
    let servers = servers(core);
    let live = servers.lock();
    let mut out: Vec<Server> = configs
        .into_iter()
        .map(|c| {
            let l = live.get(&(c.project_id, c.spec.name.clone()));
            server(c.project_id, Some(c.id), c.spec, l)
        })
        .collect();
    let mut rest: Vec<(&Key, &Live)> = live
        .iter()
        .filter(|((p, n), _)| {
            project_id.is_none_or(|id| id == *p)
                && !out.iter().any(|s| s.project_id == *p && s.spec.name == *n)
        })
        .collect();
    rest.sort_by_key(|((p, _), l)| (*p, l.started_at, l.run));
    out.extend(
        rest.into_iter()
            .map(|((p, _), l)| server(*p, None, l.spec.clone(), Some(l))),
    );
    out.sort_by_key(|s| s.project_id);
    Ok(out)
}

/// One server of `list`.
pub fn get(core: &Core, project_id: i64, name: &str) -> anyhow::Result<Option<Server>> {
    Ok(list(core, Some(project_id))?
        .into_iter()
        .find(|s| s.spec.name == name))
}

/// What `start` did.
#[derive(Debug, PartialEq)]
pub enum Started {
    Started(Server),
    /// It was running already; nothing was started.
    Running(Server),
}

/// Starts the server `name` of the project and returns once the process is there. `adhoc`: a command of the moment
/// to start under that name, which no configured server may have; without it, the configured server, else the one
/// of a command of the moment started before under that name. `by`: the bot that starts it (None = by hand); `task`:
/// the task it starts it in.
pub fn start(
    core: &Arc<Core>,
    project_id: i64,
    name: &str,
    adhoc: Option<&Spec>,
    by: Option<i64>,
    task: Option<i64>,
) -> anyhow::Result<Started> {
    let project = crate::projects::get(core, project_id)?;
    let name = name.trim();
    let configured = config(core, project_id, name)?;
    let servers = servers(core);
    let mut live = servers.lock();
    let key = (project_id, name.to_string());
    let spec = match (&configured, adhoc) {
        (Some(_), Some(_)) => bail!(
            "{name:?} is a configured server of project {}: start it without a command, or pick another name",
            project.name
        ),
        (_, Some(s)) => checked(&Spec {
            name: name.to_string(),
            ..s.clone()
        })?,
        (Some(c), None) => c.spec.clone(),
        (None, None) => match live.get(&key) {
            Some(l) => l.spec.clone(),
            None => {
                let names: Vec<String> = configs(core, Some(project_id))?
                    .into_iter()
                    .map(|c| c.spec.name)
                    .collect();
                bail!(
                    "project {} has no server named {name:?} (configured: {}); give a command to start one",
                    project.name,
                    if names.is_empty() {
                        "none".into()
                    } else {
                        names.join(", ")
                    }
                );
            }
        },
    };
    let config_id = configured.as_ref().map(|c| c.id);
    if let Some(l) = live.get(&key).filter(|l| l.status == Status::Running) {
        return Ok(Started::Running(server(
            project_id,
            config_id,
            spec,
            Some(l),
        )));
    }
    let dir = work_dir(&project.path, &spec.cwd);
    if !dir.is_dir() {
        bail!("the working directory {} does not exist", dir.display());
    }
    let path = log_path(core, project_id, name);
    std::fs::create_dir_all(path.parent().expect("under dev-servers"))?;
    let log = File::create(&path).with_context(|| format!("creating {}", path.display()))?;
    let mut child = Command::new("bash")
        .arg("-c")
        .arg(&spec.command)
        .current_dir(&dir)
        .envs(&spec.env)
        .stdin(Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log)
        .process_group(0)
        .spawn()
        .context("starting bash")?;
    let pid = child.id();
    let mut watcher = match watch(pid) {
        Ok(w) => w,
        Err(e) => {
            signal_group(pid, libc::SIGKILL);
            let _ = child.wait();
            return Err(e);
        }
    };
    let lifeline = watcher.stdin.take().expect("piped");
    let run = servers.runs.fetch_add(1, Ordering::Relaxed) + 1;
    let l = Live {
        spec: spec.clone(),
        pid,
        run,
        status: Status::Running,
        exit_code: None,
        signal: None,
        started_at: now_ms(),
        started_by: by,
        task,
        stopping: false,
        _lifeline: lifeline,
    };
    let shown = server(project_id, config_id, spec, Some(&l));
    live.insert(key.clone(), l);
    drop(live);
    let (weak, held) = (Arc::downgrade(core), servers.clone());
    std::thread::Builder::new()
        .name(format!("dev-server {pid}"))
        .spawn(move || wait(child.wait(), watcher, weak, held, key, run, pid))
        .context("starting the waiter thread")?;
    changed(core, project_id);
    Ok(Started::Started(shown))
}

/// Starts the watcher of the server whose group is `pgid`: a process in that group that reads a pipe whose write end
/// only the app holds (`Live::_lifeline`, closed on exec in every other child). When the app ends in any way, the pipe
/// closes and the watcher ends the group as [`Servers::stop`] would. It ignores TERM, so a stop leaves it to the
/// waiter's KILL.
fn watch(pgid: u32) -> anyhow::Result<Child> {
    Command::new("/bin/sh")
        .arg("-c")
        .arg(format!(
            "trap '' TERM INT HUP; /bin/cat >/dev/null; kill -TERM 0; /bin/sleep {}; kill -KILL 0",
            GRACE.as_secs()
        ))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(pgid as i32)
        .spawn()
        .context("starting the server's watcher")
}

/// The end of a server's process: what is left of its group goes too (its watcher with it), and the list says how it
/// ended.
fn wait(
    status: std::io::Result<std::process::ExitStatus>,
    mut watcher: Child,
    core: Weak<Core>,
    servers: Arc<Servers>,
    key: Key,
    run: u64,
    pid: u32,
) {
    signal_group(pid, libc::SIGKILL);
    let _ = watcher.wait();
    {
        let mut live = servers.lock();
        let Some(l) = live.get_mut(&key).filter(|l| l.run == run) else {
            return;
        };
        if l.stopping {
            l.status = Status::Stopped;
        } else {
            l.status = Status::Exited;
            if let Ok(s) = &status {
                (l.exit_code, l.signal) = (s.code(), s.signal());
            }
        }
    }
    if let Some(core) = core.upgrade() {
        changed(&core, key.0);
    }
}

/// Stops the server and waits until it has ended (blocks up to a few seconds). False when it was not running.
pub fn stop(core: &Core, project_id: i64, name: &str) -> bool {
    let key = (project_id, name.to_string());
    let servers = servers(core);
    let running = servers
        .lock()
        .get(&key)
        .is_some_and(|l| l.status == Status::Running);
    if running {
        servers.stop(&[key]);
    }
    running
}

/// Stops the server when it runs and starts it again (blocks while it stops). It stays the task's it was.
pub fn restart(
    core: &Arc<Core>,
    project_id: i64,
    name: &str,
    by: Option<i64>,
) -> anyhow::Result<Server> {
    let task = servers(core)
        .lock()
        .get(&(project_id, name.to_string()))
        .and_then(|l| l.task);
    stop(core, project_id, name);
    match start(core, project_id, name, None, by, task)? {
        Started::Started(s) | Started::Running(s) => Ok(s),
    }
}

/// Stops every server (the app quits), each with its whole process group.
pub fn stop_all(core: &Core) {
    let servers = servers(core);
    let keys: Vec<Key> = servers.lock().keys().cloned().collect();
    servers.stop(&keys);
}

/// A project goes: its servers stop (in the background) and leave the list.
pub fn forget_project(core: &Core, project_id: i64) {
    forget(core, |(p, _), _| *p == project_id);
}

/// A task's worktree goes: the servers the task started stop (in the background) and leave the list.
pub fn forget_task(core: &Core, task_id: i64) {
    forget(core, |_, l| l.task == Some(task_id));
}

fn forget(core: &Core, which: impl Fn(&Key, &Live) -> bool) {
    let servers = servers(core);
    let keys: Vec<Key> = servers
        .lock()
        .iter()
        .filter(|(k, l)| which(k, l))
        .map(|(k, _)| k.clone())
        .collect();
    if keys.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        servers.stop(&keys);
        let mut live = servers.lock();
        for k in &keys {
            live.remove(k);
        }
    });
}

/// The last `lines` lines of the server's log; None when it has none (never started).
pub fn tail(
    core: &Core,
    project_id: i64,
    name: &str,
    lines: usize,
) -> anyhow::Result<Option<String>> {
    let path = log_path(core, project_id, name);
    let mut f = match File::open(&path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
    };
    const CHUNK: u64 = 64 * 1024;
    let mut pos = f.metadata()?.len();
    let mut buf = Vec::new();
    // Back from the end until the chunks hold more line ends than lines asked for.
    while pos > 0 && buf.iter().filter(|b| **b == b'\n').count() <= lines {
        let n = CHUNK.min(pos);
        pos -= n;
        f.seek(SeekFrom::Start(pos))?;
        let mut chunk = vec![0; n as usize];
        f.read_exact(&mut chunk)?;
        chunk.extend_from_slice(&buf);
        buf = chunk;
    }
    let text = String::from_utf8_lossy(&buf);
    let all: Vec<&str> = text.lines().collect();
    Ok(Some(all[all.len().saturating_sub(lines)..].join("\n")))
}

#[cfg(test)]
mod tests;
