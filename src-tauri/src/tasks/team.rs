//! OWNER: TaskCore. The team of a task: members its sub-agent (the lead) calls while it works, with
//! `team_message`, each with its own conversation (`task_team`) in the task's working directory and with the lead's
//! tools.
//!
//! A member starts either from a copy of the lead's conversation (`fork`: the lead's messages up to its
//! `team_message` call and its frozen system prompt, so the requests read the lead's prompt cache) or from an empty
//! one with the instruction and the files to read (`fresh`). The lead writes to members by name: a message to a
//! name not yet on the team calls a new member, a message to one already on it goes on in that member's
//! conversation. The members written to in one call run at once, each one `agent::run` of its thread inside the
//! lead's tool call, with the lead's cancel token and turn slot; their final messages come back as the call's
//! result.
//!
//! A member has the lead's tool definitions word for word (the prompt cache is keyed on them), but the report
//! tools and `team_message` refuse to run in its conversation: only the lead reports and calls members.

use std::collections::HashSet;

use futures::future::join_all;
use ioti_router::ToolDef;
use serde_json::json;

use super::*;
use crate::tools::parse;
use ioti_core::agent::ToolOutput;

pub const MESSAGE: &str = "team_message";
/// The tools that refuse to run in a member's conversation.
pub(super) const LEAD_ONLY: [&str; 4] = [
    crate::tools::reports::TASK_REPORT,
    crate::tools::reports::REPORT,
    MESSAGE,
    crate::tools::tasks::CHECKLIST,
];
/// The tag around what the lead wrote to a member, in the member's conversation.
const TAG: &str = "<team-message to=\"";
const TAG_END: &str = "</team-message>";
const FILES: &str = "<files-to-read>";
const FILES_END: &str = "</files-to-read>";

/// One member of a task's team.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Member {
    pub name: String,
    /// fork (from a copy of the lead's conversation) | fresh
    pub start: String,
    pub role: String,
    pub model: String,
    pub effort: Option<String>,
    pub thread_id: i64,
    /// The first event of the member's own conversation (after the copy of a fork).
    #[serde(skip)]
    pub first_event: i64,
    pub created_at: i64,
}

/// A member as the task screen shows it.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct MemberView {
    #[serde(flatten)]
    pub member: Member,
    pub exchanges: Vec<Exchange>,
}

/// A message of the lead to a member and the member's reply.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Exchange {
    pub text: String,
    pub files: Vec<String>,
    /// The final message of the member's turn; None while it works or when the turn ended without one.
    pub reply: Option<String>,
    pub error: Option<String>,
    pub running: bool,
    pub at: i64,
}

/// The task's members in the order they were called.
pub(super) fn members_in(c: &Connection, task_id: i64) -> anyhow::Result<Vec<Member>> {
    let mut st = c.prepare_cached(
        "SELECT name, start, role, model, effort, thread_id, first_event, created_at FROM task_team WHERE task_id = ?1 ORDER BY rowid",
    )?;
    let rows = st.query_map([task_id], |r| {
        Ok(Member {
            name: r.get(0)?,
            start: r.get(1)?,
            role: r.get(2)?,
            model: r.get(3)?,
            effort: r.get(4)?,
            thread_id: r.get(5)?,
            first_event: r.get(6)?,
            created_at: r.get(7)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub(super) fn members(core: &Core, task_id: i64) -> anyhow::Result<Vec<Member>> {
    core.db.with(|c| members_in(c, task_id))
}

/// The task's team with what the lead wrote to each member and the replies (`task_team`).
pub fn team(core: &Core, task_id: i64) -> anyhow::Result<Vec<MemberView>> {
    let running: HashSet<i64> = core
        .state::<ioti_core::stats::RunningAgents>()
        .snapshot()
        .into_iter()
        .map(|(t, _)| t)
        .collect();
    let mut out = Vec::new();
    for m in members(core, task_id)? {
        let bodies: Vec<(String, i64)> = core.db.with(|c| {
            let mut st = c.prepare_cached(
                "SELECT body, created_at FROM events WHERE thread_id = ?1 AND kind = 'message' AND id >= ?2 ORDER BY id",
            )?;
            let rows = st
                .query_map(params![m.thread_id, m.first_event], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })?
                .collect::<rusqlite::Result<_>>()?;
            Ok(rows)
        })?;
        let mut exchanges = exchanges(&bodies);
        if let Some(last) = exchanges.last_mut() {
            last.running = last.reply.is_none() && running.contains(&m.thread_id);
        }
        out.push(MemberView {
            member: m,
            exchanges,
        });
    }
    Ok(out)
}

/// The exchanges in a member's events (bodies and times, oldest first). A compaction appends the kept messages
/// again: a body seen before is skipped.
fn exchanges(bodies: &[(String, i64)]) -> Vec<Exchange> {
    let mut seen = HashSet::new();
    let mut out: Vec<Exchange> = Vec::new();
    for (body, at) in bodies {
        if !seen.insert(body.as_str()) {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Message>(body) else {
            continue;
        };
        match &msg {
            Message::User { .. } | Message::ToolResult { .. } => {
                if let Some((text, files)) = parse_message(&thread::visible_text(&msg)) {
                    out.push(Exchange {
                        text,
                        files,
                        at: *at,
                        ..Default::default()
                    });
                }
            }
            Message::Assistant {
                stop_reason, error, ..
            } => {
                let Some(ex) = out.last_mut() else { continue };
                let text = thread::visible_text(&msg);
                if *stop_reason != StopReason::ToolUse && !text.trim().is_empty() {
                    ex.reply = Some(text);
                    ex.error = None;
                } else if let Some(e) = error {
                    ex.error = Some(e.clone());
                }
            }
        }
    }
    out
}

/// What the lead wrote, as the member reads it: the text in its tag, then the files to read.
fn message_text(name: &str, text: &str, files: &[String]) -> String {
    let mut s = format!("{TAG}{name}\">\n{}\n{TAG_END}", text.trim());
    if !files.is_empty() {
        s.push_str(&format!("\n{FILES}\n{}\n{FILES_END}", files.join("\n")));
    }
    s
}

/// The text and the files of a `message_text` inside `s`.
fn parse_message(s: &str) -> Option<(String, Vec<String>)> {
    let start = s.find(TAG)?;
    let rest = &s[start + TAG.len()..];
    let body = &rest[rest.find("\">\n")? + 3..];
    let end = body.find(&format!("\n{TAG_END}"))?;
    let text = body[..end].to_owned();
    let after = &body[end..];
    let files = match (after.find(FILES), after.find(FILES_END)) {
        (Some(a), Some(b)) if a < b => after[a + FILES.len()..b]
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    };
    Some((text, files))
}

/// What a member does and does not do, in the opening of a fresh member's prompt and in the first message of a
/// fork.
fn rules(bot: &bots::Bot) -> String {
    format!(
        "Do the work the lead asks of you, with your tools when it needs work on files, then end your turn: your \
         final message is your reply, which the lead reads (and the user, on the task's screen). Reply with what \
         the lead needs to go on: findings, what you changed, what is left, where you disagree. The working \
         directory is the task's, shared with the lead and the other members: change only the files the lead gives \
         you. You do not report to {name} or the user, keep the task's checklist or call members: `{}`, `{}`, `{}` \
         and `{MESSAGE}` refuse to run in your conversation. The lead may write to you again; you keep this conversation.",
        crate::tools::reports::TASK_REPORT,
        crate::tools::reports::REPORT,
        crate::tools::tasks::CHECKLIST,
        name = bot.name,
    )
}

/// The opening of a member's prompt in place of the lead's: a fresh member's, and a fork's after its first
/// compaction.
pub(super) fn member_intro(
    bot: &bots::Bot,
    task: &Task,
    me: &Member,
    cwd: &std::path::Path,
) -> String {
    format!(
        "You are `{me_name}`, a member of the team of task #{id} \"{title}\", which {name} delegated to a \
         sub-agent, the lead. The lead called you for a part of the work, a check or a second view, and writes to \
         you in <team-message> tags, with the files to read first in <files-to-read>. Your working directory is \
         {cwd}.\n{rules}",
        me_name = me.name,
        id = task.id,
        title = task.title,
        name = bot.name,
        cwd = cwd.display(),
        rules = rules(bot),
    )
}

/// The first message of a fork: who it is now, then what the lead wrote.
fn fork_intro(bot: &bots::Bot, name: &str) -> String {
    format!(
        "You are now `{name}`, a member of this task's team. Everything above is a copy of the conversation of \
         the lead (the task's sub-agent) up to its `{MESSAGE}` call; from here on this conversation is yours, and \
         the lead goes on in its own. {}\n\nThe lead wrote to you:\n\n",
        rules(bot)
    )
}

/// A tool a member has the definition of but may not run (`LEAD_ONLY`).
pub(super) struct Refused(pub ToolDef);

impl Tool for Refused {
    fn def(&self) -> ToolDef {
        self.0.clone()
    }

    fn call<'a>(
        &'a self,
        _args: serde_json::Value,
        _cx: &'a ToolCx,
    ) -> futures::future::BoxFuture<'a, ToolOutput> {
        let name = self.0.name.clone();
        Box::pin(async move {
            ToolOutput::error(format!(
                "`{name}` does not run in a member's conversation: only the lead reports, keeps the checklist and calls \
                 members. End your turn; your final message is your reply to the lead."
            ))
        })
    }
}

/// One turn of a member: its thread runs with the lead's cancel token and turn slot (a usage limit wait gives it
/// back). Ok: its final message.
async fn speak(
    core: &Arc<Core>,
    task: &Task,
    m: &Member,
    cancel: &CancellationToken,
    slot: Option<Arc<TurnSlot>>,
) -> anyhow::Result<String> {
    let (mut ctx, mut params, needs_model) = prepare(core, task, cancel, Some(m))?;
    anyhow::ensure!(
        needs_model,
        "nothing was written to it since it last replied"
    );
    with_mcp(core, task, cancel, &mut ctx, &mut params).await;
    params.slot = slot;
    let stop = agent::run(core, m.thread_id, &mut ctx, &params).await?;
    let last = ctx
        .messages
        .iter()
        .rev()
        .find(|msg| matches!(msg, Message::Assistant { .. }));
    let text = last.map(thread::visible_text).unwrap_or_default();
    let error = match last {
        Some(Message::Assistant { error, .. }) => error.clone(),
        _ => None,
    };
    if let Err(e) = compaction::maybe_compact(
        core,
        m.thread_id,
        &params.model,
        &ctx,
        &params.opts,
        &params.attribution,
    )
    .await
    {
        tracing::warn!(
            "task {} member {} compaction failed: {e:#}",
            task.id,
            m.name
        );
    }
    match stop {
        StopReason::Aborted => anyhow::bail!("interrupted"),
        StopReason::Error => {
            anyhow::bail!("{}", error.unwrap_or_else(|| "the request failed".into()))
        }
        _ if text.trim().is_empty() => anyhow::bail!("its turn ended without a final message"),
        _ => Ok(text),
    }
}

#[derive(Deserialize)]
struct Args {
    messages: Vec<Msg>,
}

#[derive(Deserialize)]
struct Msg {
    to: String,
    text: String,
    #[serde(default)]
    files: Vec<String>,
    #[serde(default)]
    start: Option<String>,
    #[serde(default)]
    role: Option<String>,
}

/// `team_message`, the lead's (in a member's conversation `Refused` stands in for it).
pub struct TeamMessage {
    pub core: Arc<Core>,
    pub task_id: i64,
}

/// The new member a message calls, before its thread exists.
struct New {
    name: String,
    start: &'static str,
    role: String,
    model: String,
    effort: Option<String>,
}

impl TeamMessage {
    fn schema() -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "messages": {
                    "type": "array",
                    "description": "One message per member. The members written to run at the same time; the call returns when all have replied.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "to": { "type": "string", "description": "The member's name: one word you choose. A name not yet on the team calls a new member; a name on it goes on in that member's conversation." },
                            "text": { "type": "string", "description": "What you ask of the member: the work, the question or what to check, what to change and what not, what to reply with." },
                            "files": { "type": "array", "items": { "type": "string" }, "description": "Files the member reads first (paths relative to the working directory)." },
                            "start": { "type": "string", "enum": ["fork", "fresh"], "description": "New members only, required for them. fork: the member starts from a copy of your conversation up to this call, so it knows what you found (for a part of the work to do in parallel). fresh: it starts from an empty conversation with only your text and the files (for an independent check, an opposing view or another angle)." },
                            "role": { "type": "string", "description": "New members only: model role. Default: the task's. A fork reads your prompt cache only with the task's model and effort." }
                        },
                        "required": ["to", "text"]
                    }
                }
            },
            "required": ["messages"]
        })
    }

    /// Checks the messages; Err names the first wrong one. Returns the new members to make.
    fn check(
        &self,
        task: &Task,
        bot: &bots::Bot,
        team: &[Member],
        msgs: &[Msg],
    ) -> Result<Vec<New>, String> {
        if msgs.is_empty() {
            return Err("`messages` is empty: write to at least one member.".into());
        }
        let mut names: Vec<&str> = Vec::new();
        let mut new = Vec::new();
        for m in msgs {
            let name = m.to.trim();
            if name.is_empty() || name.contains(|c: char| c.is_whitespace() || "\"<>`".contains(c))
            {
                return Err(format!(
                    "member name `{name}`: give one word without spaces, quotes or `<>`."
                ));
            }
            if names.contains(&name) {
                return Err(format!(
                    "`{name}` is written to twice: put everything for it in one message."
                ));
            }
            names.push(name);
            if m.text.trim().is_empty() {
                return Err(format!("the message to `{name}` is empty."));
            }
            if team.iter().any(|t| t.name == name) {
                if m.start.is_some() || m.role.is_some() {
                    return Err(format!(
                        "`{name}` is already on the team: `start` and `role` apply only when you call a new member \
                         (write to it without them, or call a new member under another name)."
                    ));
                }
                continue;
            }
            let start = match m.start.as_deref() {
                Some("fork") => "fork",
                Some("fresh") => "fresh",
                _ => {
                    return Err(format!(
                        "`{name}` is a new member: give `start`, `fork` (from a copy of your conversation) or \
                         `fresh` (from an empty one).{}",
                        if team.is_empty() {
                            String::new()
                        } else {
                            format!(
                                " The team: {}.",
                                team.iter()
                                    .map(|t| format!("`{}`", t.name))
                                    .collect::<Vec<_>>()
                                    .join(", ")
                            )
                        }
                    ));
                }
            };
            let role = m.role.as_deref().map(str::trim).filter(|r| !r.is_empty());
            let (role, model, effort) = match role {
                None => (
                    task.role.clone().unwrap_or_else(|| roles::DEFAULT.into()),
                    task.model.clone(),
                    task.effort.clone(),
                ),
                Some(r) => {
                    let resolved = roles::for_bot(bot, r).map_err(|e| format!("{e:#}"))?;
                    let effort = resolved.effort.map(|e| roles::effort_name(e).to_owned());
                    (r.to_owned(), resolved.model, effort)
                }
            };
            check_chat_model(&self.core, &model).map_err(|e| format!("{e:#}"))?;
            new.push(New {
                name: name.to_owned(),
                start,
                role,
                model,
                effort,
            });
        }
        Ok(new)
    }

    async fn run(&self, args: serde_json::Value, cx: &ToolCx) -> Result<String, ToolOutput> {
        let fail = |e: anyhow::Error| ToolOutput::error(format!("{MESSAGE} failed: {e:#}"));
        let a: Args = parse(MESSAGE, args.clone(), &Self::schema())?;
        let core = &self.core;
        let task = get(core, self.task_id).map_err(fail)?;
        let bot = bots::get(core, task.bot_id).map_err(fail)?;
        let team = members(core, task.id).map_err(fail)?;
        let new = self
            .check(&task, &bot, &team, &a.messages)
            .map_err(ToolOutput::error)?;
        for n in &new {
            join(core, &task, &bot, n, &args).map_err(fail)?;
        }
        let team = members(core, task.id).map_err(fail)?;
        let mut called = Vec::new();
        for msg in &a.messages {
            let name = msg.to.trim();
            let m = team
                .iter()
                .find(|t| t.name == name)
                .expect("checked or made above");
            let is_new = new.iter().any(|n| n.name == name);
            // A fork's first message is the result of the lead's call in its copy (`join`).
            if !(is_new && m.start == "fork") {
                thread::append_input(
                    core,
                    m.thread_id,
                    &user(message_text(name, &msg.text, &msg.files)),
                    "bot",
                )
                .map_err(fail)?;
            } else {
                answer_fork_call(core, &bot, m, &args, &msg.text, &msg.files).map_err(fail)?;
            }
            called.push(m.clone());
        }
        let slot = lookup(core, task.id).and_then(|h| h.slot.lock().unwrap().upgrade());
        let turns = called
            .iter()
            .map(|m| speak(core, &task, m, &cx.cancel, slot.clone()));
        let replies = join_all(turns).await;
        if cx.cancel.is_cancelled() {
            return Err(ToolOutput::error("Interrupted."));
        }
        let out: Vec<String> = called
            .iter()
            .zip(replies)
            .map(|(m, r)| match r {
                Ok(text) => format!("<reply from=\"{}\">\n{}\n</reply>", m.name, text.trim()),
                Err(e) => format!("[{MESSAGE}] `{}` did not reply: {e:#}", m.name),
            })
            .collect();
        Ok(out.join("\n\n"))
    }
}

/// Makes a new member's thread and row; a fork gets a copy of the lead's conversation up to its `team_message`
/// call (`args`) and of its frozen prompt.
fn join(
    core: &Core,
    task: &Task,
    bot: &bots::Bot,
    n: &New,
    args: &serde_json::Value,
) -> anyhow::Result<()> {
    let thread_id = core.db.with(|c| {
        let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let now = now_ms();
        tx.execute(
            "INSERT INTO threads(bot_id, created_at) VALUES (?1, ?2)",
            params![bot.id, now],
        )?;
        let thread_id = tx.last_insert_rowid();
        tx.execute(
            "INSERT INTO task_team(task_id, name, start, role, model, effort, thread_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![task.id, n.name, n.start, n.role, n.model, n.effort, thread_id, now],
        )?;
        tx.commit()?;
        Ok(thread_id)
    })?;
    if n.start != "fork" {
        return Ok(());
    }
    let (_, messages) = thread::load_live(core, task.thread_id)?;
    let pos = messages
        .iter()
        .rposition(|m| matches!(m, Message::Assistant { content, .. } if calls_with(content, args)))
        .ok_or_else(|| anyhow::anyhow!("the `{MESSAGE}` call is not in the lead's conversation"))?;
    for m in &messages[..=pos] {
        thread::append_message(core, thread_id, m)?;
    }
    let epoch = thread::epoch(core, thread_id)?;
    core.db.with(|c| {
        c.execute(
            "INSERT INTO prefix_snapshots(thread_id, epoch, blocks, hashes, skills)
             SELECT ?1, ?2, blocks, hashes, skills FROM prefix_snapshots WHERE thread_id = ?3",
            params![thread_id, epoch, task.thread_id],
        )?;
        // Event ids only grow: the member's own conversation is what comes after the copy.
        c.execute(
            "UPDATE task_team SET first_event = (SELECT MAX(id) + 1 FROM events WHERE thread_id = ?1) WHERE thread_id = ?1",
            [thread_id],
        )?;
        Ok(())
    })
}

/// Whether an assistant message has the `team_message` call with these arguments.
fn calls_with(content: &[Content], args: &serde_json::Value) -> bool {
    content.iter().any(|c| {
        matches!(c, Content::ToolCall { name, arguments, .. } if name == MESSAGE && arguments == args)
    })
}

/// Answers the calls of the copied last message of a fork: its `team_message` call with who it is now and what
/// the lead wrote, the others as run in the lead's conversation.
fn answer_fork_call(
    core: &Core,
    bot: &bots::Bot,
    m: &Member,
    args: &serde_json::Value,
    text: &str,
    files: &[String],
) -> anyhow::Result<()> {
    let (_, messages) = thread::load_live(core, m.thread_id)?;
    let Some(Message::Assistant { content, .. }) = messages.last() else {
        anyhow::bail!("the copy of the lead's conversation does not end in its call");
    };
    let mut answered = false;
    for c in content {
        let Content::ToolCall {
            id,
            name,
            arguments,
        } = c
        else {
            continue;
        };
        let body = if !answered && name == MESSAGE && arguments == args {
            answered = true;
            format!(
                "{}{}",
                fork_intro(bot, &m.name),
                message_text(&m.name, text, files)
            )
        } else {
            "This call ran in the lead's conversation, not in yours.".into()
        };
        let msg = Message::ToolResult {
            tool_call_id: id.clone(),
            tool_name: name.clone(),
            content: vec![Content::Text { text: body }],
            is_error: false,
            timestamp: now_ms(),
        };
        thread::append_message(core, m.thread_id, &msg)?;
    }
    Ok(())
}

impl Tool for TeamMessage {
    fn def(&self) -> ToolDef {
        ToolDef {
            name: MESSAGE.into(),
            description: "Work as a team: call members and write to them. A member is another agent with your \
                          tools in your working directory, its own conversation, and a name you give it; its \
                          final message comes back to you as its reply. Write to a new name to call a member, to \
                          a name on the team to go on with it: it keeps its conversation, so you can talk a \
                          question through over several messages. Members written to in one call work at the \
                          same time.\n\
                          Call members when the work is complex or broad, has parts that can go on in parallel, \
                          or gains from a discussion, a check or another view: `fork` hands a member a part of the \
                          work with all you found so far; `fresh` gets an independent check, an opposing view or \
                          another angle, unswayed by your reasoning. When members change files at the same time, \
                          give each its own files and say which in your text. You alone report: members do not \
                          report and do not call members."
                .into(),
            parameters: Self::schema(),
        }
    }

    fn call<'a>(
        &'a self,
        args: serde_json::Value,
        cx: &'a ToolCx,
    ) -> futures::future::BoxFuture<'a, ToolOutput> {
        Box::pin(async move {
            match self.run(args, cx).await {
                Ok(text) => ToolOutput::text(text),
                Err(e) => e,
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::Mutex;

    use futures::StreamExt;
    use ioti_router::{Content, EventStream, Llm, ScriptedLlm};
    use serde_json::json;

    use super::super::tests::{bot_inputs, filed, new_bot, status_is};
    use super::*;
    use crate::testutil::{self, eventually};

    fn message(id: &str, messages: serde_json::Value) -> Vec<Content> {
        ScriptedLlm::tool_call(id, MESSAGE, json!({ "messages": messages }))
    }

    /// The text of the `team_message` results in the lead's thread.
    fn replies(core: &Core, t: &Task) -> Vec<String> {
        thread::load_live(core, t.thread_id)
            .unwrap()
            .1
            .iter()
            .filter_map(|m| match m {
                Message::ToolResult {
                    tool_name, content, ..
                } if tool_name == MESSAGE => Some(
                    content
                        .iter()
                        .filter_map(|c| match c {
                            Content::Text { text } => Some(text.as_str()),
                            _ => None,
                        })
                        .collect(),
                ),
                _ => None,
            })
            .collect()
    }

    /// The owner bot's turns on the reports.
    fn bot_turns() -> Vec<Vec<Content>> {
        (0..4)
            .map(|_| ScriptedLlm::text("Nothing to do."))
            .collect()
    }

    /// The task's report with `outcome` has reached the owner bot.
    fn reported(core: &Core, bot: &bots::Bot, outcome: &str) -> bool {
        bot_inputs(core, bot).iter().any(|i| i.contains(outcome))
    }

    /// A request outside any thread (one made in the background) has no `thread_id`.
    fn kinds(core: &Core) -> Vec<(Option<i64>, String)> {
        core.db
            .with(|c| {
                let mut st =
                    c.prepare("SELECT thread_id, thread_kind FROM requests ORDER BY id")?;
                let rows = st
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?;
                Ok(rows)
            })
            .unwrap()
    }

    #[test]
    fn a_message_reads_back_with_its_files() {
        let files = vec!["a.rs".to_owned(), "b/c.ts".to_owned()];
        let s = format!(
            "{}{}",
            "You are now `x`.\n\n",
            message_text("x", " Check <this>.\nTwo lines. ", &files)
        );
        assert_eq!(
            parse_message(&s),
            Some(("Check <this>.\nTwo lines.".into(), files))
        );
        assert_eq!(
            parse_message(&message_text("x", "No files", &[])),
            Some(("No files".into(), Vec::new()))
        );
        assert_eq!(parse_message("plain text"), None);
    }

    /// A fresh member and a fork: the lead writes to the fresh one twice and it answers in the same
    /// conversation; the fork starts from a copy of the lead's conversation whose requests begin like the lead's
    /// (tools, system prompt, messages, session and effort), so they read its prompt cache. The task then reports
    /// as any task, and the screen lists both members with their exchanges.
    #[tokio::test(flavor = "multi_thread")]
    async fn fresh_and_forked_members_reply_and_talk_on() {
        let (core, llm, _dir) = testutil::core_bots_apart(
            vec![
                crate::tasks::checklist::done_turn(),
                message(
                    "m1",
                    json!([{ "to": "critic", "text": "Find holes in the plan.", "files": ["plan.md"], "start": "fresh" }]),
                ),
                ScriptedLlm::text("Hole: the cache."),
                message("m2", json!([{ "to": "critic", "text": "And the names?" }])),
                ScriptedLlm::text("The names are fine."),
                message(
                    "m3",
                    json!([{ "to": "helper", "text": "Write part B.", "start": "fork" }]),
                ),
                ScriptedLlm::text("Part B is written."),
                ScriptedLlm::text("All done."),
                filed("team ok"),
                ScriptedLlm::text("Reported."),
            ],
            bot_turns(),
        );
        let bot = new_bot(&core);
        let t = create(&core, bot.id, &TaskInput::brief("Plan", "Make a plan.")).unwrap();
        eventually(|| reported(&core, &bot, "team ok")).await;
        assert!(status_is(&core, t.id, "done"));
        assert_eq!(
            replies(&core, &t),
            [
                "<reply from=\"critic\">\nHole: the cache.\n</reply>",
                "<reply from=\"critic\">\nThe names are fine.\n</reply>",
                "<reply from=\"helper\">\nPart B is written.\n</reply>",
            ]
        );

        let team = team(&core, t.id).unwrap();
        let names: Vec<(&str, &str)> = team
            .iter()
            .map(|m| (m.member.name.as_str(), m.member.start.as_str()))
            .collect();
        assert_eq!(names, [("critic", "fresh"), ("helper", "fork")]);
        let (critic, helper) = (&team[0], &team[1]);
        assert_eq!(
            critic.exchanges,
            [
                Exchange {
                    text: "Find holes in the plan.".into(),
                    files: vec!["plan.md".into()],
                    reply: Some("Hole: the cache.".into()),
                    at: critic.exchanges[0].at,
                    ..Default::default()
                },
                Exchange {
                    text: "And the names?".into(),
                    reply: Some("The names are fine.".into()),
                    at: critic.exchanges[1].at,
                    ..Default::default()
                },
            ]
        );
        assert_eq!(helper.exchanges.len(), 1);
        assert_eq!(helper.exchanges[0].text, "Write part B.");
        assert_eq!(
            helper.exchanges[0].reply.as_deref(),
            Some("Part B is written.")
        );
        assert_eq!(
            (critic.member.role.as_str(), critic.member.model.as_str()),
            ("default", t.model.as_str())
        );

        let seen = llm.seen.lock().unwrap();
        let opts = llm.seen_opts.lock().unwrap();
        let text = |m: &Message| thread::visible_text(m);
        // Requests: 0 lead (its checklist), 1 lead, 2 critic, 3 lead, 4 critic, 5 lead, 6 helper, 7 lead, then
        // the report step.
        let system =
            |i: usize| -> String { seen[i].system.iter().map(|b| b.text.clone()).collect() };
        assert!(system(2).contains("You are `critic`, a member of the team of task"));
        assert!(!system(2).contains("structured report"));
        assert_eq!(seen[2].tools, seen[1].tools);
        assert!(seen[1].tools.iter().any(|d| d.name == MESSAGE));
        // The critic kept its conversation: its second request has the first exchange.
        let critic_texts: Vec<String> = seen[4].messages.iter().map(text).collect();
        assert!(
            critic_texts[0].contains("Find holes in the plan.")
                && critic_texts[0].contains("plan.md")
        );
        assert_eq!(critic_texts[1], "Hole: the cache.");
        assert!(critic_texts[2].contains("And the names?"));
        assert_ne!(opts[2].session_id, opts[1].session_id);

        // The fork's first request starts with the lead's last one, word for word.
        assert_eq!(seen[6].tools, seen[5].tools);
        assert_eq!(seen[6].system, seen[5].system);
        assert_eq!(
            seen[6].messages[..seen[5].messages.len()],
            seen[5].messages[..]
        );
        assert_eq!(seen[6].messages.len(), seen[5].messages.len() + 2);
        assert!(
            matches!(&seen[6].messages[seen[5].messages.len()], Message::Assistant { content, .. } if calls_with(content, &json!({ "messages": [{ "to": "helper", "text": "Write part B.", "start": "fork" }] })))
        );
        let first = text(seen[6].messages.last().unwrap());
        assert!(first.starts_with("You are now `helper`") && first.contains("Write part B."));
        assert_eq!(opts[6].session_id, opts[5].session_id);
        assert_eq!(opts[6].reasoning, opts[5].reasoning);
        assert_eq!(opts[6].message_cache, opts[5].message_cache);
        drop((seen, opts));

        let members = [critic.member.thread_id, helper.member.thread_id];
        let k = kinds(&core);
        assert_eq!(
            k.iter()
                .filter(|(_, kind)| kind == "member")
                .map(|(t, _)| *t)
                .collect::<Vec<_>>(),
            [Some(members[0]), Some(members[0]), Some(members[1])]
        );
        assert!(
            k.iter()
                .all(|(th, kind)| (kind == "member") == th.is_some_and(|t| members.contains(&t)))
        );
    }

    /// Answers the lead from `lead` and each member from its own script, by the name in its first message; the
    /// first request of every member waits until `together` members have made theirs, so members that ran one
    /// after the other would never get past it.
    struct ByMember {
        lead: ScriptedLlm,
        members: HashMap<&'static str, ScriptedLlm>,
        started: Mutex<Vec<String>>,
        together: Arc<tokio::sync::Barrier>,
    }

    impl Llm for ByMember {
        fn stream(
            &self,
            model: &ioti_router::Model,
            ctx: &Context,
            opts: &StreamOptions,
        ) -> EventStream {
            let name = ctx.messages.iter().find_map(|m| match m {
                Message::User { .. } | Message::ToolResult { .. } => {
                    let text = thread::visible_text(m);
                    let rest = &text[text.find(TAG)? + TAG.len()..];
                    Some(rest[..rest.find('"')?].to_owned())
                }
                _ => None,
            });
            let Some(name) = name else {
                return self.lead.stream(model, ctx, opts);
            };
            let inner = self.members[name.as_str()].stream(model, ctx, opts);
            let first = {
                let mut started = self.started.lock().unwrap();
                let first = !started.contains(&name);
                started.push(name);
                first
            };
            if !first {
                return inner;
            }
            let together = self.together.clone();
            Box::pin(
                futures::stream::once(async move {
                    together.wait().await;
                    inner
                })
                .flatten(),
            )
        }
    }

    /// Two members written to in one call work at the same time; a member's `team_message`, report tools and
    /// `task_checklist` refuse to run.
    #[tokio::test(flavor = "multi_thread")]
    async fn members_work_at_once_and_cannot_call_members() {
        let llm = Arc::new(ByMember {
            lead: ScriptedLlm::new([
                crate::tasks::checklist::done_turn(),
                message(
                    "m1",
                    json!([
                        { "to": "a", "text": "Check one.", "start": "fresh" },
                        { "to": "b", "text": "Check two.", "start": "fork" }
                    ]),
                ),
                ScriptedLlm::text("Both checked."),
                filed("parallel ok"),
                ScriptedLlm::text("Reported."),
            ]),
            members: HashMap::from([
                (
                    "a",
                    ScriptedLlm::new([
                        message(
                            "a1",
                            json!([{ "to": "c", "text": "Help me.", "start": "fresh" }]),
                        ),
                        ScriptedLlm::tool_call(
                            "a2",
                            "task_report",
                            json!({ "outcome": "x", "decisions": [] }),
                        ),
                        crate::tasks::checklist::done_turn(),
                        ScriptedLlm::text("One is fine."),
                    ]),
                ),
                ("b", ScriptedLlm::new([ScriptedLlm::text("Two is fine.")])),
            ]),
            started: Mutex::default(),
            together: Arc::new(tokio::sync::Barrier::new(2)),
        });
        let dir = tempfile::tempdir().unwrap();
        let catalog = Arc::new(ioti_router::Catalog::from_models(vec![testutil::model(
            200_000,
        )]));
        let llm = Arc::new(testutil::BotsApart {
            bots: Arc::new(ScriptedLlm::new(bot_turns())),
            rest: llm,
        });
        let core = testutil::open(dir.path().to_path_buf(), llm, catalog).unwrap();
        let bot = new_bot(&core);
        let t = create(&core, bot.id, &TaskInput::brief("Two", "Check both.")).unwrap();
        eventually(|| reported(&core, &bot, "parallel ok")).await;
        assert!(status_is(&core, t.id, "done"));
        assert_eq!(
            replies(&core, &t),
            [
                "<reply from=\"a\">\nOne is fine.\n</reply>\n\n<reply from=\"b\">\nTwo is fine.\n</reply>"
            ]
        );
        let team = team(&core, t.id).unwrap();
        assert_eq!(
            team.iter()
                .map(|m| m.member.name.as_str())
                .collect::<Vec<_>>(),
            ["a", "b"]
        );
        let refused: Vec<(String, bool, String)> =
            thread::load_live(&core, team[0].member.thread_id)
                .unwrap()
                .1
                .iter()
                .filter_map(|m| match m {
                    Message::ToolResult {
                        tool_name,
                        is_error,
                        ..
                    } => Some((tool_name.clone(), *is_error, thread::visible_text(m))),
                    _ => None,
                })
                .collect();
        assert_eq!(refused.len(), 3);
        for (name, (tool, is_error, text)) in [MESSAGE, "task_report", "task_checklist"]
            .iter()
            .zip(&refused)
        {
            assert_eq!(tool, name);
            assert!(
                *is_error && text.contains("does not run in a member's conversation"),
                "{text}"
            );
        }
        // The member's refused report filed nothing: the task's report is the lead's.
        assert!(!reported(&core, &bot, "\"x\""));
    }

    /// Wrong messages are refused before anything runs.
    #[tokio::test(flavor = "multi_thread")]
    async fn wrong_messages_are_refused() {
        let (core, _llm, _dir) = testutil::core(vec![], 200_000);
        let bot = new_bot(&core);
        let task = core
            .db
            .with(|c| {
                c.execute("INSERT INTO threads(bot_id, created_at) VALUES (?1, 1)", [bot.id])?;
                c.execute(
                    "INSERT INTO tasks(bot_id, thread_id, title, model, status, created_at, updated_at) VALUES (?1, ?2, 't', 'test/m', 'done', 1, 1)",
                    params![bot.id, c.last_insert_rowid()],
                )?;
                Ok(c.last_insert_rowid())
            })
            .unwrap();
        let task = get(&core, task).unwrap();
        let tool = TeamMessage {
            core: core.clone(),
            task_id: task.id,
        };
        let msgs = |v: serde_json::Value| -> Vec<Msg> { serde_json::from_value(v).unwrap() };
        for (v, error) in [
            (json!([]), "`messages` is empty"),
            (
                json!([{ "to": "two words", "text": "x", "start": "fresh" }]),
                "one word",
            ),
            (
                json!([{ "to": "a", "text": " ", "start": "fresh" }]),
                "is empty",
            ),
            (json!([{ "to": "a", "text": "x" }]), "give `start`"),
            (
                json!([{ "to": "a", "text": "x", "start": "fresh" }, { "to": "a", "text": "y" }]),
                "written to twice",
            ),
            (
                json!([{ "to": "a", "text": "x", "start": "fresh", "role": "nope" }]),
                "nope",
            ),
        ] {
            let e = tool
                .check(&task, &bot, &[], &msgs(v.clone()))
                .err()
                .unwrap();
            assert!(e.contains(error), "{v}: {e}");
        }
        let on_team = Member {
            name: "a".into(),
            start: "fresh".into(),
            role: "default".into(),
            model: "test/m".into(),
            effort: None,
            thread_id: 0,
            first_event: 0,
            created_at: 0,
        };
        let e = tool
            .check(
                &task,
                &bot,
                &[on_team],
                &msgs(json!([{ "to": "a", "text": "x", "start": "fork" }])),
            )
            .err()
            .unwrap();
        assert!(e.contains("already on the team"), "{e}");
    }
}
