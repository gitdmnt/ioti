//! OWNER: TaskCore. Arenas: tasks with members (`task_create`'s `members`). The task's sub-agent is the lead;
//! the members are throwaway participants the creating bot names, each with a view, a model role and a thread of
//! its own (`task_members`), started from the task's instruction. They share the task's working directory and
//! tools, except the report ones: only the lead reports, and the report step, the merge and the handover are the
//! task's.
//!
//! The lead gives the floor with `arena_say(to, text)`: its text is a post, then the members in `to` speak one at a
//! time, each one `agent::run` of its thread inside the lead's tool call, with the lead's turn slot (a usage limit
//! wait gives it back) and cancel token. Every post (and every message to the task) is appended to the threads of
//! the members who did not write it, so a member reads, when it next speaks, the posts made since it last spoke.
//! A member's final message is its post; `@name` in it gives the floor to that member next, else it goes back to
//! the lead. The member-to-member handovers of one `arena_say` stop at `letter_chain_max` (the letters' cap on
//! bots passing turns between them without the user), and the lead is told.

use std::collections::VecDeque;

use ioti_router::ToolDef;
use serde_json::json;

use super::*;
use crate::tools::{letters, parse};
use ioti_core::agent::ToolOutput;

pub const SAY: &str = "arena_say";
/// Who wrote a post: the lead, the user (a message from the task's screen), a member, or the owner bot by name.
pub const LEAD: &str = "lead";
pub const USER: &str = "user";
/// The tools a member does not get.
pub(super) const LEAD_ONLY: [&str; 2] = [
    crate::tools::reports::TASK_REPORT,
    crate::tools::reports::REPORT,
];

/// One member of an arena.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Member {
    pub name: String,
    /// The view the creating bot gave it.
    pub view: String,
    pub role: String,
    pub model: String,
    pub effort: Option<String>,
    /// Its own conversation.
    pub thread_id: i64,
}

/// A member as `task_create` names it.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MemberInput {
    pub name: String,
    pub view: String,
    /// Model role (`roles.rs`). Default: the task's.
    #[serde(default)]
    pub role: Option<String>,
}

/// A checked member, before its thread exists.
pub(super) struct Resolved {
    name: String,
    view: String,
    role: String,
    pub model: String,
    effort: Option<String>,
}

/// Checks the members and resolves their roles; `role` is the task's. Err: a name that is empty, has a space or
/// `@`, is taken twice, or is `lead`, `user` or the bot's name; an empty view; an unknown role.
pub(super) fn resolve(
    bot: &bots::Bot,
    role: &str,
    members: &[MemberInput],
) -> anyhow::Result<Vec<Resolved>> {
    let mut out: Vec<Resolved> = Vec::new();
    for m in members {
        let name = m.name.trim();
        anyhow::ensure!(
            !name.is_empty() && !name.contains(|c: char| c.is_whitespace() || c == '@'),
            "member name `{name}`: give one word without spaces or `@` (others write `@name` to give it the floor)"
        );
        let taken = [LEAD, USER, bot.name.as_str()]
            .into_iter()
            .chain(out.iter().map(|r| r.name.as_str()))
            .any(|t| t.eq_ignore_ascii_case(name));
        anyhow::ensure!(
            !taken,
            "member name `{name}` is taken (`{LEAD}`, `{USER}`, `{}` and the other members' names)",
            bot.name
        );
        anyhow::ensure!(
            !m.view.trim().is_empty(),
            "member `{name}`: `view` is empty"
        );
        let role = m
            .role
            .as_deref()
            .map(str::trim)
            .filter(|r| !r.is_empty())
            .unwrap_or(role);
        let resolved = roles::for_bot(bot, role)?;
        out.push(Resolved {
            name: name.to_owned(),
            view: m.view.trim().to_owned(),
            role: role.to_owned(),
            model: resolved.model,
            effort: resolved.effort.map(|e| roles::effort_name(e).to_owned()),
        });
    }
    Ok(out)
}

/// Makes the members' threads and rows, in the task's creation.
pub(super) fn insert(
    tx: &Connection,
    bot_id: i64,
    task_id: i64,
    members: &[Resolved],
    now: i64,
) -> anyhow::Result<()> {
    for m in members {
        tx.execute(
            "INSERT INTO threads(bot_id, created_at) VALUES (?1, ?2)",
            params![bot_id, now],
        )?;
        let thread_id = tx.last_insert_rowid();
        tx.execute(
            "INSERT INTO task_members(task_id, name, view, role, model, effort, thread_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![task_id, m.name, m.view, m.role, m.model, m.effort, thread_id],
        )?;
    }
    Ok(())
}

pub(super) fn members(core: &Core, task_id: i64) -> anyhow::Result<Vec<Member>> {
    core.db.with(|c| members_in(c, task_id))
}

/// The task's members in the order they were given.
pub(super) fn members_in(c: &Connection, task_id: i64) -> anyhow::Result<Vec<Member>> {
    let mut st = c.prepare_cached(
        "SELECT name, view, role, model, effort, thread_id FROM task_members WHERE task_id = ?1 ORDER BY rowid",
    )?;
    let rows = st.query_map([task_id], |r| {
        Ok(Member {
            name: r.get(0)?,
            view: r.get(1)?,
            role: r.get(2)?,
            model: r.get(3)?,
            effort: r.get(4)?,
            thread_id: r.get(5)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// A post as members and the lead read it.
fn post_text(from: &str, text: &str) -> String {
    format!("<post from=\"{from}\">\n{}\n</post>", text.trim())
}

/// Puts a post into the threads of the members but `except` (its writer), for when they next speak.
pub(super) fn post(
    core: &Core,
    members: &[Member],
    from: &str,
    text: &str,
    except: Option<&str>,
) -> anyhow::Result<()> {
    for m in members.iter().filter(|m| Some(m.name.as_str()) != except) {
        thread::append_input(core, m.thread_id, &user(post_text(from, text)), "system")?;
    }
    Ok(())
}

/// The members `text` gives the floor to with `@name`, in order, without `speaker`: at each `@`, the longest
/// member name that follows it (so `@Bob` is not `@Bobby`, and a name may run into the next word).
fn mentions<'a>(text: &str, members: &'a [Member], speaker: &str) -> Vec<&'a Member> {
    let mut out: Vec<&Member> = Vec::new();
    for (i, _) in text.match_indices('@') {
        let rest = &text[i + 1..];
        let found = members
            .iter()
            .filter(|m| rest.starts_with(m.name.as_str()))
            .max_by_key(|m| m.name.len());
        if let Some(m) = found
            && m.name != speaker
            && !out.iter().any(|o| o.name == m.name)
        {
            out.push(m);
        }
    }
    out
}

/// What the lead's prompt says of the arena.
pub(super) fn lead_section(bot: &bots::Bot, task: &Task) -> String {
    let name = &bot.name;
    let list: String = task
        .members
        .iter()
        .map(|m| format!("\n- `{}` (role {}): {}", m.name, m.role, m.view))
        .collect();
    format!(
        "# Arena\n\n\
         This task is an arena: besides you, the lead, it has these members, which {name} made for this work only. \
         Each has its own conversation and works in your working directory with your tools, except the report \
         tools.{list}\n\n\
         Give them the floor with `{SAY}`: your `text` becomes a post every member reads, then the members in `to` \
         speak one at a time. Each reads the posts made since it last spoke, and its final message is its post. A \
         member gives the floor to another by writing `@name` in its post; without one it comes back to you. \
         `{SAY}` returns their posts. Only one participant speaks at a time, so any of them can change files in the \
         working directory: say in your text who does what. Messages from {name} and the user in this thread reach \
         the members as posts too. You alone report: when you end your turn without calling `{SAY}`, the report \
         step, the merge and the handover follow as for any task."
    )
}

/// The opening of a member's prompt, in place of the lead's.
pub(super) fn member_intro(
    bot: &bots::Bot,
    task: &Task,
    me: &Member,
    cwd: &std::path::Path,
) -> String {
    let name = &bot.name;
    let others: String = task
        .members
        .iter()
        .filter(|m| m.name != me.name)
        .map(|m| format!("\n- `{}`: {}", m.name, m.view))
        .collect();
    format!(
        "You are `{me_name}`, a member of an arena: task #{id} \"{title}\", which {name} delegated. An arena is a \
         task with several participants: its sub-agent, the lead, runs it and reports to {name}, and members like \
         you, made for this work only, bring their view to it.\n\
         Your view: {view}\n\
         The other participants:\n\
         - `{LEAD}`: the task's sub-agent, which gives the floor with `{SAY}`.{others}\n\n\
         Your working directory is {cwd}, shared with the others; you have the lead's tools, except the report \
         tools. You speak only when given the floor. Your input is then the posts made since you last spoke, each \
         as <post from=\"name\"> (`{USER}` is the user, `{name}` the bot that delegated the task); at first it is \
         the task's instruction. Do what is asked of you from your view, with your tools when it needs work on \
         files, then end your turn: your final message is your post, which every participant reads, and the user \
         on the task's screen. Only one participant speaks at a time, so you can change files in the working \
         directory. To give the floor to another member, write `@name` in your post; without one the floor goes \
         back to the lead. Do not report to {name} or the user: the lead alone does.",
        me_name = me.name,
        id = task.id,
        title = task.title,
        view = me.view,
        cwd = cwd.display(),
    )
}

/// One member's turn: its thread runs with the lead's `slot` and `cancel`. Ok: its post (its final message).
async fn speak(
    core: &Arc<Core>,
    task: &Task,
    m: &Member,
    cancel: &CancellationToken,
    slot: Option<Arc<TurnSlot>>,
) -> anyhow::Result<String> {
    let (mut ctx, mut params, needs_model) = prepare(core, task, cancel, Some(m))?;
    anyhow::ensure!(needs_model, "nothing was posted since it last spoke");
    let (extra, vault) = tokio::select! {
        _ = cancel.cancelled() => (Vec::new(), None),
        extra = ioti_core::mcp_config::configured(core, task.bot_id, task.project_id) => extra,
    };
    if let Some(text) = vault {
        ctx.system
            .push(ioti_router::SystemBlock { text, cache: None });
    }
    ctx.tools.extend(agent::tool_defs(&extra));
    params.tools.extend(extra);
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
struct SayArgs {
    to: Vec<String>,
    text: String,
}

/// The lead's `arena_say`.
pub struct Say {
    pub core: Arc<Core>,
    pub task_id: i64,
}

impl Say {
    fn schema() -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "to": { "type": "array", "items": { "type": "string" }, "description": "Names of the members who speak after your post, in this order." },
                "text": { "type": "string", "description": "Your post: what you ask of them, who does what." }
            },
            "required": ["to", "text"]
        })
    }

    async fn run(&self, args: serde_json::Value, cx: &ToolCx) -> Result<String, ToolOutput> {
        let fail = |e: anyhow::Error| ToolOutput::error(format!("{SAY} failed: {e:#}"));
        let a: SayArgs = parse(SAY, args, &Self::schema())?;
        let core = &self.core;
        let task = get(core, self.task_id).map_err(fail)?;
        let names = || {
            task.members
                .iter()
                .map(|m| format!("`{}`", m.name))
                .collect::<Vec<_>>()
                .join(", ")
        };
        if a.text.trim().is_empty() {
            return Err(ToolOutput::error("`text` is empty."));
        }
        if a.to.is_empty() {
            return Err(ToolOutput::error(format!(
                "`to` is empty: name the members who speak ({}).",
                names()
            )));
        }
        let mut queue = VecDeque::new();
        for n in &a.to {
            let n = n.trim().trim_start_matches('@');
            let Some(m) = task.members.iter().find(|m| m.name == n) else {
                return Err(ToolOutput::error(format!(
                    "`{n}` is no member of this arena: {}.",
                    names()
                )));
            };
            queue.push_back(m);
        }
        post(core, &task.members, LEAD, &a.text, None).map_err(fail)?;
        let h = lookup(core, task.id);
        let slot = h.as_ref().and_then(|h| h.slot.lock().unwrap().upgrade());
        let max = core
            .db
            .setting::<u32>(letters::MAX_KEY)
            .ok()
            .flatten()
            .unwrap_or(letters::DEFAULT_MAX) as usize;
        let mut handovers = 0;
        let mut out = Vec::new();
        while let Some(m) = queue.pop_front() {
            if let Some(h) = &h {
                let _ = set_turn_status(
                    core,
                    h,
                    &cx.cancel,
                    "working",
                    Some(format!("{SAY}: {}", m.name)),
                );
            }
            let text = match speak(core, &task, m, &cx.cancel, slot.clone()).await {
                Ok(text) => text,
                Err(_) if cx.cancel.is_cancelled() => {
                    return Err(ToolOutput::error("Interrupted."));
                }
                Err(e) => {
                    out.push(format!("[{SAY}] `{}` did not speak: {e:#}", m.name));
                    break;
                }
            };
            post(core, &task.members, &m.name, &text, Some(&m.name)).map_err(fail)?;
            out.push(post_text(&m.name, &text));
            let next = mentions(&text, &task.members, &m.name);
            if next.is_empty() {
                continue;
            }
            if handovers + next.len() > max {
                out.push(format!(
                    "[{SAY}] `{}` gave the floor to {} with `@`, but members may pass it between them only {max} \
                     times in one `{SAY}` (the setting `{}`), so it came back to you.",
                    m.name,
                    next.iter().map(|n| format!("`{}`", n.name)).collect::<Vec<_>>().join(", "),
                    letters::MAX_KEY
                ));
                continue;
            }
            handovers += next.len();
            for n in next.into_iter().rev() {
                queue.push_front(n);
            }
        }
        Ok(out.join("\n\n"))
    }
}

impl Tool for Say {
    fn def(&self) -> ToolDef {
        ToolDef {
            name: SAY.into(),
            description: "Post to the arena and give the floor to members: they speak one at a time in the order \
                          of `to` (and to whom a member gives it with `@name`), then the floor comes back to you \
                          with their posts."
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
    use ioti_router::{Content, ScriptedLlm};
    use serde_json::json;

    use super::super::tests::{NOOP, bash, bot_inputs, filed, git, new_bot, status_is};
    use super::*;
    use crate::testutil::{self, eventually};

    fn input(title: &str, members: &[(&str, &str)]) -> TaskInput {
        TaskInput {
            members: members
                .iter()
                .map(|(name, view)| MemberInput {
                    name: (*name).into(),
                    view: (*view).into(),
                    role: None,
                })
                .collect(),
            ..TaskInput::brief(title, "Decide and do it together.")
        }
    }

    fn say(id: &str, to: &[&str], text: &str) -> Vec<Content> {
        ScriptedLlm::tool_call(id, SAY, json!({ "to": to, "text": text }))
    }

    /// The text of the `arena_say` results in the lead's thread.
    fn said(core: &Core, t: &Task) -> Vec<String> {
        thread::load_live(core, t.thread_id)
            .unwrap()
            .1
            .iter()
            .filter_map(|m| match m {
                Message::ToolResult {
                    tool_name, content, ..
                } if tool_name == SAY => Some(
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

    fn texts(core: &Core, thread_id: i64) -> Vec<String> {
        thread::load_live(core, thread_id)
            .unwrap()
            .1
            .iter()
            .filter(|m| !matches!(m, Message::ToolResult { .. }))
            .map(thread::visible_text)
            .filter(|t| !t.is_empty())
            .collect()
    }

    #[test]
    fn mentions_take_the_longest_name_after_each_at() {
        let m = |name: &str| Member {
            name: name.into(),
            view: String::new(),
            role: String::new(),
            model: String::new(),
            effort: None,
            thread_id: 0,
        };
        let members = [m("Bob"), m("Bobby"), m("ゆず"), m("Al")];
        let names = |text: &str, speaker: &str| -> Vec<String> {
            mentions(text, &members, speaker)
                .into_iter()
                .map(|m| m.name.clone())
                .collect()
        };
        assert_eq!(
            names("@Bobby, then @Bob and @Bobby again", "Al"),
            ["Bobby", "Bob"]
        );
        assert_eq!(
            names("@ゆずはどう思う? mail@example.com @Al", "Al"),
            ["ゆず"]
        );
        assert!(names("no one, @Carol, or @ alone", "Al").is_empty());
    }

    #[test]
    fn members_need_free_names_and_a_view() {
        let (core, _llm, _dir) = testutil::core(vec![], 200_000);
        let bot = new_bot(&core);
        for (members, error) in [
            (vec![("two words", "v")], "one word"),
            (vec![("@Al", "v")], "one word"),
            (vec![("Lead", "v")], "is taken"),
            (vec![("ann", "v")], "is taken"),
            (vec![("Al", "v"), ("al", "w")], "is taken"),
            (vec![("Al", " ")], "`view` is empty"),
        ] {
            let e = create(&core, bot.id, &input("T", &members)).unwrap_err();
            assert!(format!("{e:#}").contains(error), "{members:?}: {e:#}");
        }
        assert!(list(&core, None, true).unwrap().is_empty());
    }

    /// An arena from `task_create`'s members: the lead gives Alice the floor, Alice commits and hands it to Bob
    /// with `@Bob`, Bob reads her post and commits in the same worktree, the floor comes back to the lead, and the
    /// lead's turn without `arena_say` goes on to the report, the merge and the handover.
    #[tokio::test(flavor = "multi_thread")]
    async fn members_speak_in_turn_edit_the_same_worktree_and_the_task_merges() {
        let repo = crate::worktree::tests::temp_repo();
        let main = ioti_platform::fs::canonicalize(repo.path()).unwrap();
        let (core, llm, _dir) = testutil::core(
            vec![
                say("s1", &["Alice"], "Alice writes a.txt, then Bob reviews it."),
                bash("a1", "echo a > a.txt && git add -A && git commit -qm a"),
                ScriptedLlm::text("Wrote a.txt. @Bob please check it."),
                bash(
                    "b1",
                    "cat a.txt && echo b > b.txt && git add -A && git commit -qm b",
                ),
                ScriptedLlm::text("Checked a.txt and added b.txt."),
                ScriptedLlm::text("All done."),
                filed("arena ok"),
                ScriptedLlm::text("Reported."),
                ScriptedLlm::text("Relayed"),
                ScriptedLlm::text(NOOP),
            ],
            200_000,
        );
        let bot = new_bot(&core);
        let project = projects::create(&core, main.to_str().unwrap(), None, None)
            .unwrap()
            .project;
        let t = create(
            &core,
            bot.id,
            &TaskInput {
                project_id: Some(project.id),
                ..input(
                    "Pair",
                    &[("Alice", "writes the code"), ("Bob", "reviews it")],
                )
            },
        )
        .unwrap();
        assert_eq!(
            t.members
                .iter()
                .map(|m| m.name.as_str())
                .collect::<Vec<_>>(),
            ["Alice", "Bob"]
        );
        eventually(|| bot_inputs(&core, &bot).len() == 1).await;
        assert!(status_is(&core, t.id, "done"));
        let t = get(&core, t.id).unwrap();
        assert_eq!(t.merge_state, "merged");
        assert!(main.join("a.txt").exists() && main.join("b.txt").exists());
        assert_eq!(git(&main, &["log", "--format=%s", "main"]), "b\na\ninit");
        assert!(bot_inputs(&core, &bot)[0].contains("arena ok"));

        // The lead got both posts, in turn.
        assert_eq!(
            said(&core, &t),
            [
                "<post from=\"Alice\">\nWrote a.txt. @Bob please check it.\n</post>\n\n\
              <post from=\"Bob\">\nChecked a.txt and added b.txt.\n</post>"
            ]
        );
        let (alice, bob) = (&t.members[0], &t.members[1]);
        // Each member has its own conversation: the instruction, the posts since it last spoke, its work.
        let lead_post = "<post from=\"lead\">\nAlice writes a.txt, then Bob reviews it.\n</post>";
        let alice_post = "<post from=\"Alice\">\nWrote a.txt. @Bob please check it.\n</post>";
        let bob_post = "<post from=\"Bob\">\nChecked a.txt and added b.txt.\n</post>";
        let a = texts(&core, alice.thread_id);
        assert_eq!(
            a[1..],
            [lead_post, "Wrote a.txt. @Bob please check it.", bob_post]
        );
        let b = texts(&core, bob.thread_id);
        assert_eq!(
            b[1..],
            [lead_post, alice_post, "Checked a.txt and added b.txt."]
        );
        assert!(a[0].contains("# Goal\nDecide and do it together.") && a[0] == b[0]);

        let seen = llm.seen.lock().unwrap();
        let system =
            |i: usize| -> String { seen[i].system.iter().map(|b| b.text.clone()).collect() };
        let tools =
            |i: usize| -> Vec<String> { seen[i].tools.iter().map(|t| t.name.clone()).collect() };
        assert!(
            system(0).contains("# Arena")
                && system(0).contains("- `Bob` (role default): reviews it")
        );
        assert!(tools(0).contains(&SAY.to_owned()) && tools(0).contains(&"task_report".to_owned()));
        assert!(
            system(1).contains("You are `Alice`, a member of an arena")
                && system(1).contains("Your view: writes the code")
        );
        for i in [1, 3] {
            assert!(
                !tools(i)
                    .iter()
                    .any(|n| [SAY, "task_report", "report"].contains(&n.as_str())),
                "{:?}",
                tools(i)
            );
            assert!(tools(i).contains(&"bash".to_owned()));
        }
        drop(seen);
        let arena: Vec<i64> = core
            .db
            .with(|c| {
                let mut st = c.prepare(
                    "SELECT thread_id FROM requests WHERE thread_kind = 'arena' ORDER BY id",
                )?;
                let rows = st
                    .query_map([], |r| r.get(0))?
                    .collect::<rusqlite::Result<_>>()?;
                Ok(rows)
            })
            .unwrap();
        assert_eq!(
            arena,
            [
                alice.thread_id,
                alice.thread_id,
                bob.thread_id,
                bob.thread_id
            ]
        );
    }

    /// `@` handovers between members stop at `letter_chain_max` and the floor goes back to the lead; a message to
    /// the task reaches the members as a post.
    #[tokio::test(flavor = "multi_thread")]
    async fn handovers_stop_at_the_letter_cap() {
        let (core, _llm, _dir) = testutil::core(
            vec![
                say("s1", &["Alice"], "Argue it out."),
                ScriptedLlm::text("I say yes. @Bob"),
                ScriptedLlm::text("I say no. @Alice"),
                ScriptedLlm::text("Settled: no."),
                filed("argued"),
                ScriptedLlm::text("Reported."),
                ScriptedLlm::text("Relayed"),
                ScriptedLlm::text(NOOP),
                // The second turn, after the user's message.
                ScriptedLlm::text("Still no."),
                filed("again"),
                ScriptedLlm::text("Reported."),
                ScriptedLlm::text("Relayed"),
                ScriptedLlm::text(NOOP),
            ],
            200_000,
        );
        core.db.set_setting(letters::MAX_KEY, &1).unwrap();
        let bot = new_bot(&core);
        let t = create(
            &core,
            bot.id,
            &input("Argue", &[("Alice", "for"), ("Bob", "against")]),
        )
        .unwrap();
        eventually(|| bot_inputs(&core, &bot).len() == 1).await;
        let out = said(&core, &t);
        assert_eq!(
            out,
            ["<post from=\"Alice\">\nI say yes. @Bob\n</post>\n\n\
              <post from=\"Bob\">\nI say no. @Alice\n</post>\n\n\
              [arena_say] `Bob` gave the floor to `Alice` with `@`, but members may pass it between them only 1 \
              times in one `arena_say` (the setting `letter_chain_max`), so it came back to you."]
        );

        // A message from the user reaches the members as a post, for when they next speak.
        send(&core, t.id, "Ask Bob once more.".into()).unwrap();
        eventually(|| bot_inputs(&core, &bot).len() == 2).await;
        for m in &t.members {
            assert_eq!(
                texts(&core, m.thread_id).last().unwrap(),
                "<post from=\"user\">\nAsk Bob once more.\n</post>"
            );
        }
    }

    /// A member speaks with the lead's slot: a usage limit wait in its thread gives the slot back until the reset.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_member_waits_for_a_usage_limit_without_the_slot() {
        let (core, _llm, _dir) =
            testutil::core_limited(vec![ScriptedLlm::text("My post.")], 1, Some(now_ms() + 800));
        let bot = new_bot(&core);
        // A finished task the arena waits for, so that its lead does not run: `speak` runs by itself here.
        let done = core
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
        let t = create(
            &core,
            bot.id,
            &TaskInput {
                after: vec![done],
                ..input("Wait", &[("Alice", "for")])
            },
        )
        .unwrap();
        assert_eq!(t.status, "waiting");
        let slots = Slots::new(1);
        let none = CancellationToken::new();
        let held = slots.acquire(&none).await.unwrap();
        let slot = Arc::new(TurnSlot::new(slots.clone(), Some(held), Box::new(|_| {})));
        let alice = t.members[0].clone();
        let spoken = {
            let (core, t, slot, none, alice) = (
                core.clone(),
                t.clone(),
                slot.clone(),
                none.clone(),
                alice.clone(),
            );
            tokio::spawn(async move { speak(&core, &t, &alice, &none, Some(slot)).await })
        };
        // The wait is in the member's thread, and the slot is free meanwhile.
        eventually(|| {
            ioti_core::limits::get(&core, alice.thread_id)
                .unwrap()
                .is_some()
        })
        .await;
        eventually(|| slots.available() == 1).await;
        assert_eq!(spoken.await.unwrap().unwrap(), "My post.");
        assert!(slot.is_held() && slots.available() == 0);
        assert_eq!(
            ioti_core::limits::get(&core, alice.thread_id).unwrap(),
            None
        );
    }
}
