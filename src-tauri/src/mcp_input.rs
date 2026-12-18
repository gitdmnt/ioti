//! OWNER: CoreBots. What an MCP server asks the user in the middle of a tool call (`mcp::InputHandler`), such as
//! the approval a Google Workspace server asks before it sends: its form elicitations (`elicitation/create`,
//! `mode: "form"`) wait in the form panel, and the user's answer goes back to the core, which sends the call
//! again (`call_tool_with_input`). The model is not asked and cannot answer: an approval lives only here, in
//! memory, never among the forms a bot lists or answers from a chat (`forms.rs`), and only the app's command
//! (`answer`) closes it. It closes when the user answers, or without an answer when the turn is cancelled or
//! the call is dropped; a restart drops it with the call.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};

use futures::future::BoxFuture;
use ioti_core::agent::ToolCx;
use ioti_core::{Core, CoreEvent, Notification, NotificationKind, mcp, now_ms};
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio::sync::oneshot;

use crate::{bots, notify, tasks};

/// One call's requests, as the form panel shows them.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Approval {
    pub id: u64,
    /// The bot whose turn made the call.
    pub bot_id: Option<i64>,
    /// The task whose turn (or team member's) made the call.
    pub task_id: Option<i64>,
    pub task_title: Option<String>,
    /// The MCP server's name and its tool's.
    pub server: String,
    pub tool: String,
    pub arguments: Value,
    pub elicitations: Vec<Elicitation>,
    pub created_at: i64,
}

/// One form elicitation: the server's message and the fields it asks for (`requestedSchema`).
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Elicitation {
    /// The server's key of the request; its response goes back under it.
    pub key: String,
    pub message: String,
    pub schema: Value,
}

type Waiting = (Approval, oneshot::Sender<Map<String, Value>>);

#[derive(Default)]
struct Open {
    next: AtomicU64,
    waiting: Mutex<HashMap<u64, Waiting>>,
}

/// Lets the core's MCP tools ask the user through the form panel (`app::register`).
pub(crate) fn register(core: &Arc<Core>) {
    ioti_core::mcp_config::set_input_handler(core, Arc::new(Handler(Arc::downgrade(core))));
}

/// The open approvals, oldest first.
pub fn list(core: &Core) -> Vec<Approval> {
    let open = core.state::<Open>();
    let mut out: Vec<Approval> = open
        .waiting
        .lock()
        .unwrap()
        .values()
        .map(|(a, _)| a.clone())
        .collect();
    out.sort_by_key(|a| a.id);
    out
}

/// How many approvals wait for the user (the Dock badge counts them).
pub fn open_count(core: &Core) -> usize {
    core.state::<Open>().waiting.lock().unwrap().len()
}

/// The user's answer in the app: `accept` with what they filled in for each elicitation (`content`, keyed as
/// the elicitations are), `decline` or `cancel`. The call goes on with it. An accepted content that misses a
/// required field or has a value the schema does not allow is refused, and the approval stays open.
pub fn answer(
    core: &Core,
    id: u64,
    action: &str,
    content: &Map<String, Value>,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        matches!(action, "accept" | "decline" | "cancel"),
        "unknown action `{action}`"
    );
    let open = core.state::<Open>();
    let mut waiting = open.waiting.lock().unwrap();
    let (approval, _) = waiting
        .get(&id)
        .ok_or_else(|| anyhow::anyhow!("approval #{id} is no longer open"))?;
    let mut responses = Map::new();
    for e in &approval.elicitations {
        let response = if action == "accept" {
            let given = match content.get(&e.key) {
                None => Map::new(),
                Some(Value::Object(m)) => m.clone(),
                Some(_) => anyhow::bail!("`{}`: content must be an object", e.key),
            };
            json!({"action": "accept", "content": validate(&e.schema, &given)?})
        } else {
            json!({ "action": action })
        };
        responses.insert(e.key.clone(), response);
    }
    let (_, tx) = waiting.remove(&id).expect("looked up above");
    drop(waiting);
    // The call may have ended meanwhile (cancelled); then the answer goes nowhere.
    let _ = tx.send(responses);
    changed(core);
    Ok(())
}

/// The fields of `content` the schema has, checked against it: every required one present, each of its type
/// and, with `enum` (or `oneOf` constants), one of the allowed values.
fn validate(schema: &Value, content: &Map<String, Value>) -> anyhow::Result<Map<String, Value>> {
    let props = schema
        .get("properties")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut out = Map::new();
    for (name, prop) in &props {
        let Some(v) = content.get(name).filter(|v| !v.is_null()) else {
            continue;
        };
        let ok = match prop.get("type").and_then(Value::as_str) {
            Some("string") => v.as_str().is_some_and(|s| allowed(prop, s)),
            Some("integer") => v.is_i64() || v.is_u64(),
            Some("number") => v.is_number(),
            Some("boolean") => v.is_boolean(),
            Some("array") => v.as_array().is_some_and(|items| {
                let item = prop.get("items").unwrap_or(&Value::Null);
                items
                    .iter()
                    .all(|i| i.as_str().is_some_and(|s| allowed(item, s)))
            }),
            _ => true,
        };
        anyhow::ensure!(ok, "`{name}`: {v} is not allowed");
        out.insert(name.clone(), v.clone());
    }
    for name in schema
        .get("required")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        anyhow::ensure!(out.contains_key(name), "`{name}` is required");
    }
    Ok(out)
}

/// Whether `s` is one of the values `prop` allows (`enum`, or the `const` of each `oneOf` / `anyOf`); any
/// value when it lists none.
fn allowed(prop: &Value, s: &str) -> bool {
    let mut values = prop
        .get("enum")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .chain(
            ["oneOf", "anyOf"]
                .iter()
                .filter_map(|k| prop.get(k).and_then(Value::as_array))
                .flatten()
                .filter_map(|o| o.get("const")),
        )
        .peekable();
    values.peek().is_none() || values.any(|v| v == s)
}

fn changed(core: &Core) {
    core.emit(CoreEvent::Host(json!({"type": "mcp_input_changed"})));
    if let Err(e) = notify::refresh_badge(core) {
        tracing::warn!("badge refresh failed: {e:#}");
    }
}

/// The form elicitations of `input`; an error for any other request, which this host cannot put to the user.
fn elicitations(input: &mcp::InputRequired) -> anyhow::Result<Vec<Elicitation>> {
    input
        .input_requests
        .iter()
        .map(|(key, req)| {
            let method = req.get("method").and_then(Value::as_str).unwrap_or("");
            let params = req.get("params").cloned().unwrap_or_default();
            let mode = params.get("mode").and_then(Value::as_str).unwrap_or("form");
            anyhow::ensure!(
                method == "elicitation/create" && mode == "form",
                "the MCP server asked for `{method}` ({mode}), and this host can only show form elicitations to the user"
            );
            Ok(Elicitation {
                key: key.clone(),
                message: params
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                schema: params.get("requestedSchema").cloned().unwrap_or_default(),
            })
        })
        .collect()
}

/// Removes the approval when the wait ends any way (answered, cancelled, the call dropped).
struct Closing<'a>(&'a Core, u64);

impl Drop for Closing<'_> {
    fn drop(&mut self) {
        let removed = self
            .0
            .state::<Open>()
            .waiting
            .lock()
            .unwrap()
            .remove(&self.1)
            .is_some();
        if removed {
            changed(self.0);
        }
    }
}

/// Opens an approval for the call and waits for the user's answer or the turn's cancellation.
async fn ask(
    core: &Arc<Core>,
    tool: &str,
    arguments: &Value,
    input: &mcp::InputRequired,
    cx: &ToolCx,
) -> anyhow::Result<Map<String, Value>> {
    let elicitations = elicitations(input)?;
    let (server, name) = tool.split_once("__").unwrap_or(("", tool));
    let bot_id = bots::of_thread(core, cx.thread_id);
    let task = tasks::of_thread(core, cx.thread_id);
    let open = core.state::<Open>();
    let id = open.next.fetch_add(1, Ordering::Relaxed) + 1;
    let approval = Approval {
        id,
        bot_id,
        task_id: task.as_ref().map(|t| t.id),
        task_title: task.map(|t| t.title),
        server: server.into(),
        tool: name.into(),
        arguments: arguments.clone(),
        elicitations,
        created_at: now_ms(),
    };
    let note = Notification {
        kind: NotificationKind::NeedsInput,
        title: format!("{server} {name}"),
        body: approval
            .elicitations
            .iter()
            .map(|e| e.message.as_str())
            .find(|m| !m.is_empty())
            .unwrap_or(name)
            .into(),
        link: match (approval.task_id, bot_id) {
            (Some(t), _) => Some(format!("harness://task/{t}")),
            (None, Some(b)) => Some(format!("harness://bot/{b}")),
            (None, None) => None,
        },
        bot_id,
    };
    let (tx, rx) = oneshot::channel();
    open.waiting.lock().unwrap().insert(id, (approval, tx));
    let _closing = Closing(core, id);
    changed(core);
    let n = core.clone();
    core.spawn(async move {
        if let Err(e) = notify::send(&n, note).await {
            tracing::warn!("approval notification failed: {e:#}");
        }
    });
    tokio::select! {
        answer = rx => answer.map_err(|_| anyhow::anyhow!("the approval closed without an answer")),
        () = cx.cancel.cancelled() => anyhow::bail!("the turn was cancelled while the approval waited for the user"),
    }
}

struct Handler(Weak<Core>);

impl mcp::InputHandler for Handler {
    fn respond<'a>(
        &'a self,
        tool: &'a str,
        arguments: &'a Value,
        input: &'a mcp::InputRequired,
        cx: &'a ToolCx,
    ) -> BoxFuture<'a, anyhow::Result<Map<String, Value>>> {
        Box::pin(async move {
            let core = self
                .0
                .upgrade()
                .ok_or_else(|| anyhow::anyhow!("the app is closing"))?;
            ask(&core, tool, arguments, input, cx).await
        })
    }
}

#[cfg(test)]
mod tests;
