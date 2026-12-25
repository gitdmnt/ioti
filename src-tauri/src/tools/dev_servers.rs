//! The `dev_server` group (actions list, start, stop, log; tools `dev_server_<action>`) over `crate::dev_servers`:
//! servers the harness keeps running, where `bash` kills what it started when its call ends.

use std::collections::BTreeMap;
use std::sync::Arc;

use futures::future::BoxFuture;
use ioti_router::ToolDef;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{ToolGroup, parse};
use crate::bots;
use crate::dev_servers::{self, Server, Spec, Started, Status};
use crate::projects::{self, Project};
use ioti_core::Core;
use ioti_core::agent::{Tool, ToolCx, ToolOutput};

pub const GROUP: &str = "dev_server";
/// The tools of the `dev_server` group (`dev_server_<action>`) and their lines in its description.
pub const ACTIONS: [(&str, &str); 4] = [
    ("dev_server_list", "List the servers and their state."),
    (
        "dev_server_start",
        "Start a server and return at once. Use this, never `bash`, to run a server.",
    ),
    ("dev_server_stop", "Stop a server."),
    ("dev_server_log", "Read the end of a server's log."),
];

/// Lines of the log `log` returns when not told.
const LOG_LINES: usize = 50;

/// The `dev_server` group of bot `bot_id`, for its task `task` in project `task_project` (`DevServers`).
pub fn group(
    core: &Arc<Core>,
    bot_id: i64,
    task: Option<i64>,
    task_project: Option<i64>,
) -> ToolGroup {
    super::group(
        GROUP,
        "The projects' development servers: long-running local servers such as `vite`, kept by the harness.",
        &ACTIONS,
        |name| {
            Arc::new(DevServers {
                core: core.clone(),
                bot_id,
                name,
                task,
                task_project,
            })
        },
    )
}

/// One of the development server tools (a tool of `ACTIONS`) for the bot's conversations and its tasks.
pub struct DevServers {
    pub core: Arc<Core>,
    pub bot_id: i64,
    pub name: &'static str,
    /// The task it is made for (sub-agent): its tools are the bot's tools even with `tools_tasks_only`, and the
    /// servers it starts are the task's.
    pub task: Option<i64>,
    /// The task's project: a command it starts in this project runs in the task's directory (its worktree), with
    /// a relative `cwd` taken from there.
    pub task_project: Option<i64>,
}

#[derive(Deserialize)]
struct ListArgs {
    project: Option<Value>,
}

#[derive(Deserialize)]
struct StartArgs {
    project: Value,
    name: String,
    command: Option<String>,
    #[serde(default)]
    cwd: String,
    #[serde(default)]
    env: BTreeMap<String, String>,
    port: Option<u16>,
}

#[derive(Deserialize)]
struct NameArgs {
    project: Value,
    name: String,
    lines: Option<usize>,
}

const PROJECT: &str = "Project id or name (`project` action `list`).";

impl DevServers {
    fn schema(&self) -> Value {
        let project = json!({ "type": ["integer", "string"], "description": PROJECT });
        let name = json!({ "type": "string", "description": "Server name, as `dev_server` action `list` shows it." });
        match self.name {
            "dev_server_list" => json!({
                "type": "object",
                "properties": { "project": { "type": ["integer", "string"], "description": "Only this project's servers (id or name). Default: every project's." } }
            }),
            "dev_server_start" => json!({
                "type": "object",
                "properties": {
                    "project": project,
                    "name": { "type": "string", "description": "A configured server of the project, or the name to give a server started with `command`." },
                    "command": { "type": "string", "description": "Start this command (one line for `bash -c`) under `name` instead of a configured server. Not allowed for a configured name." },
                    "cwd": { "type": "string", "description": "With `command`: working directory, relative to the project's root (in a task of this project: to your working directory, the worktree) or absolute. Default: that directory." },
                    "env": { "type": "object", "additionalProperties": { "type": "string" }, "description": "With `command`: environment variables to add." },
                    "port": { "type": "integer", "description": "With `command`: the port it listens on, shown in the list." }
                },
                "required": ["project", "name"]
            }),
            "dev_server_stop" => json!({
                "type": "object",
                "properties": { "project": project, "name": name },
                "required": ["project", "name"]
            }),
            _ => json!({
                "type": "object",
                "properties": {
                    "project": project,
                    "name": name,
                    "lines": { "type": "integer", "minimum": 1, "description": format!("Lines from the end. Default {LOG_LINES}.") }
                },
                "required": ["project", "name"]
            }),
        }
    }

    fn description(&self) -> &'static str {
        match self.name {
            "dev_server_list" => {
                "List the projects' development servers: the configured ones (started or not) and those started \
                 with a command, with their state (running, stopped, or exited with its code), port and who \
                 started them. The user sees the same list in the app and starts and stops them there too."
            }
            "dev_server_start" => {
                "Start a development server of a project (a long-running local server such as `vite`, `bun run \
                 dev` or `tauri dev`) and return at once. Use this, never `bash`, to run a server: `bash` kills \
                 what it started when its call times out or is cancelled, while the harness keeps this one running \
                 in a process tree of its own until it is stopped or the app quits, and shows it to the user. A server \
                 already running is not started twice. `name` picks a configured server (`dev_server` action `list`); with \
                 `command`, it starts that command under `name`. Its stdout and stderr go to a log file, rewritten \
                 at each start: read it with `dev_server` action `log`."
            }
            "dev_server_stop" => {
                "Stop a development server: its whole process tree is asked to end (TERM), then killed if it is \
                 still there after 3 seconds; on Windows it is killed at once. Returns once it has ended."
            }
            _ => {
                "Read the end of a development server's log (its stdout and stderr since it last started), e.g. \
                 to find the URL it serves or why it exited."
            }
        }
    }

    /// The `project` argument: an id (number or digits) or a name.
    fn project(&self, v: &Value) -> Result<Project, String> {
        let text = match v {
            Value::Number(n) => n.to_string(),
            Value::String(s) => s.trim().to_owned(),
            other => return Err(format!("`project` must be an id or a name, not {other}")),
        };
        if let Ok(id) = text.parse::<i64>() {
            return projects::get(&self.core, id).map_err(|_| {
                format!("project #{id} does not exist. Call `project` action `list` for the registered ones.")
            });
        }
        let all = projects::list(&self.core).map_err(|e| format!("{e:#}"))?;
        all.iter()
            .find(|p| p.name == text)
            .or_else(|| all.iter().find(|p| p.name.eq_ignore_ascii_case(&text)))
            .cloned()
            .ok_or_else(|| {
                format!("no project is named {text:?}. Call `project` action `list` for the registered ones.")
            })
    }

    /// A command of the moment is a shell command: only for a bot whose conversation (or task) has `bash`.
    fn may_run_commands(&self) -> anyhow::Result<bool> {
        let bot = bots::get(&self.core, self.bot_id)?;
        Ok((self.task.is_some() || !bot.tools_tasks_only)
            && (bot.tools.is_empty() || bot.tools.iter().any(|t| t == "bash")))
    }

    async fn run(&self, args: Value, cx: &ToolCx) -> Result<String, ToolOutput> {
        let schema = self.schema();
        let err = |e: String| ToolOutput::error(format!("{} failed: {e}", self.name));
        let fail = |e: anyhow::Error| err(format!("{e:#}"));
        match self.name {
            "dev_server_list" => {
                let a: ListArgs = parse(self.name, args, &schema)?;
                let only = match &a.project {
                    Some(v) => Some(self.project(v).map_err(err)?),
                    None => None,
                };
                let servers =
                    dev_servers::list(&self.core, only.as_ref().map(|p| p.id)).map_err(fail)?;
                if servers.is_empty() {
                    return Ok("No development servers. The user configures them in the project settings; \
                               `dev_server` action `start` with a command starts one of your own."
                        .into());
                }
                let all = projects::list(&self.core).map_err(fail)?;
                let mut out = Vec::new();
                for p in all
                    .iter()
                    .filter(|p| servers.iter().any(|s| s.project_id == p.id))
                {
                    out.push(format!("project #{} {}:", p.id, p.name));
                    for s in servers.iter().filter(|s| s.project_id == p.id) {
                        out.push(format!("- {}", self.line(s)));
                    }
                }
                Ok(out.join("\n"))
            }
            "dev_server_start" => {
                let a: StartArgs = parse(self.name, args, &schema)?;
                let p = self.project(&a.project).map_err(err)?;
                let adhoc = match a.command {
                    Some(command) => {
                        if !self.may_run_commands().map_err(fail)? {
                            return Err(err("your tools have no `bash`, so you may start configured servers only".into()));
                        }
                        Some(Spec {
                            name: a.name.clone(),
                            command,
                            cwd: match a.cwd.trim() {
                                _ if self.task_project != Some(p.id) => a.cwd.clone(),
                                "" => cx.cwd.to_string_lossy().into_owned(),
                                cwd => cx.cwd.join(cwd).to_string_lossy().into_owned(),
                            },
                            env: a.env,
                            port: a.port,
                        })
                    }
                    None => None,
                };
                let started = dev_servers::start(
                    &self.core,
                    p.id,
                    &a.name,
                    adhoc.as_ref(),
                    Some(self.bot_id),
                    self.task,
                )
                .map_err(fail)?;
                let log = dev_servers::log_path(&self.core, p.id, a.name.trim());
                Ok(match started {
                    Started::Started(s) => format!(
                        "Started: {}\nLog: {} (read it with `dev_server` action `log`).",
                        self.line(&s),
                        log.display()
                    ),
                    Started::Running(s) => format!(
                        "Already running; nothing was started: {}\nStop it first to start it again.",
                        self.line(&s)
                    ),
                })
            }
            "dev_server_stop" => {
                let a: NameArgs = parse(self.name, args, &schema)?;
                let p = self.project(&a.project).map_err(err)?;
                let core = self.core.clone();
                let name = a.name.trim().to_string();
                let stopped =
                    tokio::task::spawn_blocking(move || dev_servers::stop(&core, p.id, &name))
                        .await
                        .map_err(|e| err(e.to_string()))?;
                Ok(if stopped {
                    format!("Stopped {}.", a.name.trim())
                } else {
                    format!("{} was not running.", a.name.trim())
                })
            }
            _ => {
                let a: NameArgs = parse(self.name, args, &schema)?;
                let p = self.project(&a.project).map_err(err)?;
                let name = a.name.trim();
                let lines = a.lines.unwrap_or(LOG_LINES).max(1);
                let state = dev_servers::get(&self.core, p.id, name)
                    .map_err(fail)?
                    .map_or_else(|| "not in the list".to_string(), |s| self.line(&s));
                Ok(
                    match dev_servers::tail(&self.core, p.id, name, lines).map_err(fail)? {
                        None => format!("{state}\nNo log: it has not been started."),
                        Some(t) if t.is_empty() => format!("{state}\nThe log is empty."),
                        Some(t) => format!("{state}\nLast {lines} lines of the log:\n{t}"),
                    },
                )
            }
        }
    }

    /// `name — state, port, started by, cwd, command`.
    fn line(&self, s: &Server) -> String {
        let state = match s.status {
            Status::Running => "running".to_string(),
            Status::Stopped => "stopped".to_string(),
            Status::Exited => match (s.exit_code, s.signal) {
                (Some(c), _) => format!("exited with code {c}"),
                (None, Some(sig)) => format!("killed by signal {sig}"),
                _ => "exited".to_string(),
            },
        };
        let mut parts = vec![state];
        if let Some(port) = s.spec.port {
            parts.push(format!("port {port}"));
        }
        if s.started_at.is_some() {
            parts.push(match s.started_by {
                Some(id) if id == self.bot_id => "started by you".into(),
                Some(id) => format!(
                    "started by {}",
                    bots::get(&self.core, id).map_or_else(|_| format!("bot {id}"), |b| b.name)
                ),
                None => "started by the user".into(),
            });
        }
        if s.config_id.is_none() {
            parts.push("not configured".into());
        }
        if !s.spec.cwd.is_empty() {
            parts.push(format!("cwd {}", s.spec.cwd));
        }
        format!("{} ({}): {}", s.spec.name, parts.join(", "), s.spec.command)
    }
}

impl Tool for DevServers {
    fn def(&self) -> ToolDef {
        ToolDef {
            name: self.name.into(),
            description: self.description().into(),
            parameters: self.schema(),
        }
    }

    fn call<'a>(&'a self, args: Value, cx: &'a ToolCx) -> BoxFuture<'a, ToolOutput> {
        Box::pin(async move {
            self.run(args, cx)
                .await
                .map_or_else(|e| e, ToolOutput::text)
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::testutil;

    async fn call(tools: &[Arc<dyn Tool>], name: &str, args: Value) -> (String, bool) {
        let cx = ToolCx {
            thread_id: 0,
            cwd: std::env::temp_dir(),
            cancel: Default::default(),
            spill_dir: None,
            model: None,
            writable: Vec::new(),
        };
        let (tool, args) = crate::testutil::by_name(tools, name, args);
        let out = tool.call(args, &cx).await;
        let text = out
            .content
            .iter()
            .filter_map(|c| match c {
                ioti_router::Content::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<String>();
        (text, out.is_error)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn start_list_log_and_stop() {
        let (core, _llm, dir) = testutil::core(vec![], 200_000);
        let path = dir.path().join("repo");
        std::fs::create_dir_all(&path).unwrap();
        core.db
            .with(|c| {
                c.execute_batch(
                    "INSERT INTO bots(id, name, model, created_at) VALUES (1, 'b', 'test/m', 0), (2, 'o', 'test/m', 0);
                     INSERT INTO threads(id, bot_id, created_at) VALUES (1, 1, 0), (2, 2, 0);
                     UPDATE bots SET thread_id = id;
                     UPDATE bots SET tools_tasks_only = 1 WHERE id = 2;",
                )?;
                c.execute(
                    "INSERT INTO projects(id, name, path, default_branch, created_at) VALUES (1, 'alpha', ?1, 'main', 0)",
                    [path.to_string_lossy()],
                )?;
                Ok(())
            })
            .unwrap();
        dev_servers::save(
            &core,
            1,
            None,
            &Spec {
                name: "web".into(),
                command: "echo ready; sleep 300".into(),
                port: Some(5173),
                ..Default::default()
            },
        )
        .unwrap();
        let tools = testutil::tools(&core, 1);

        let (out, err) = call(&tools, "dev_server_list", json!({})).await;
        assert!(
            !err && out
                .contains("project #1 alpha:\n- web (stopped, port 5173): echo ready; sleep 300"),
            "{out}"
        );
        let (out, err) = call(
            &tools,
            "dev_server_start",
            json!({"project": "alpha", "name": "web"}),
        )
        .await;
        assert!(
            !err && out.starts_with("Started: web (running, port 5173, started by you)"),
            "{out}"
        );
        let (out, err) = call(
            &tools,
            "dev_server_start",
            json!({"project": 1, "name": "web"}),
        )
        .await;
        assert!(!err && out.starts_with("Already running"), "{out}");
        let (out, err) = call(
            &tools,
            "dev_server_start",
            json!({"project": 1, "name": "web", "command": "true"}),
        )
        .await;
        assert!(err && out.contains("configured server"), "{out}");
        let (out, err) = call(
            &tools,
            "dev_server_start",
            json!({"project": 1, "name": "docs", "command": "sleep 300"}),
        )
        .await;
        assert!(
            !err && out.contains("docs (running, started by you, not configured): sleep 300"),
            "{out}"
        );

        // A bot without bash starts configured servers only.
        let other = testutil::tools(&core, 2);
        let (out, err) = call(
            &other,
            "dev_server_start",
            json!({"project": 1, "name": "x", "command": "true"}),
        )
        .await;
        assert!(err && out.contains("no `bash`"), "{out}");
        let (out, _) = call(&other, "dev_server_list", json!({"project": 1})).await;
        assert!(out.contains("started by b"), "{out}");

        // In its task, the same bot runs commands, in the task's directory.
        let task: Vec<Arc<dyn Tool>> = vec![Arc::new(group(&core, 2, Some(1), Some(1)))];
        let (out, err) = call(
            &task,
            "dev_server_start",
            json!({"project": 1, "name": "tree", "command": "sleep 300"}),
        )
        .await;
        let cwd = format!("cwd {}", std::env::temp_dir().display());
        assert!(!err && out.contains(&cwd), "{out}");

        // The reply names the command (`echo ready`) from the start: the wait is for the log's line.
        let mut log = String::new();
        for _ in 0..1500 {
            log = call(
                &tools,
                "dev_server_log",
                json!({"project": 1, "name": "web"}),
            )
            .await
            .0;
            if log.ends_with("\nready") {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(log.ends_with("Last 50 lines of the log:\nready"), "{log}");
        let (out, _) = call(
            &tools,
            "dev_server_log",
            json!({"project": 1, "name": "nope"}),
        )
        .await;
        assert!(out.contains("No log"), "{out}");

        let (out, err) = call(
            &tools,
            "dev_server_stop",
            json!({"project": 1, "name": "web"}),
        )
        .await;
        assert!(!err && out == "Stopped web.", "{out}");
        let (out, _) = call(
            &tools,
            "dev_server_stop",
            json!({"project": 1, "name": "web"}),
        )
        .await;
        assert_eq!(out, "web was not running.");
        dev_servers::stop_all(&core);
    }
}
