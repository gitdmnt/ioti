//! The ioti app's test Cores: core's helpers (`ioti_core::agent::testutil`, the `testutil` feature) on a database with
//! the app's schema and with the app registered, as `Core::open` opens it in `lib.rs`.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;

use ioti_core::Core;
use ioti_core::db::{Db, Schema};
use ioti_router::{Catalog, Content, Llm, ScriptedLlm};

pub use ioti_core::agent::testutil::*;

/// An in-memory Core with core's schema, then `hosts`, then the app's, and the app registered.
pub fn open_with(
    data_dir: PathBuf,
    llm: Arc<dyn Llm>,
    catalog: Arc<Catalog>,
    hosts: &[&Schema],
) -> anyhow::Result<Arc<Core>> {
    let mut all = hosts.to_vec();
    all.push(&crate::app::SCHEMA);
    let core = Core::open_in_memory_with(data_dir, llm, catalog, &all)?;
    crate::app::register(&core);
    Ok(core)
}

/// `open_with` without other schemas.
pub fn open(
    data_dir: PathBuf,
    llm: Arc<dyn Llm>,
    catalog: Arc<Catalog>,
) -> anyhow::Result<Arc<Core>> {
    open_with(data_dir, llm, catalog, &[])
}

/// The database at `path` with core's schema and the app's.
pub fn db(path: &Path) -> anyhow::Result<Db> {
    Db::open_with(path, &[&crate::app::SCHEMA])
}

/// `db` on a connection made by the test (a database of an earlier shape).
pub fn db_init(conn: rusqlite::Connection) -> anyhow::Result<Db> {
    Db::init_with(conn, &[&crate::app::SCHEMA])
}

/// `db` in memory.
pub fn db_in_memory() -> anyhow::Result<Db> {
    Db::open_in_memory_with(&[&crate::app::SCHEMA])
}

/// A Core of the ioti app with Discord as the app opens it: its database has the speaker table (`SPEAKERS`) and the
/// `speaker` kind is registered (`SpeakerTable`).
pub fn core(
    turns: Vec<Vec<Content>>,
    context_window: u64,
) -> (Arc<Core>, Arc<ScriptedLlm>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let llm = Arc::new(ScriptedLlm::new(turns));
    let catalog = Arc::new(Catalog::from_models(vec![model(context_window)]));
    let core = open_with(dir.path().to_path_buf(), llm.clone(), catalog, &[&SPEAKERS]).unwrap();
    core.scopes.register(Arc::new(SpeakerTable)).unwrap();
    (core, llm, dir)
}

/// `ScriptedLlm` for every request but those of the bots' own conversations and their memory upkeep (both
/// prompts name the "persistent assistant"), which `bots` answers: a bot turn that runs beside a task's does
/// not take the task's script.
pub struct BotsApart {
    pub bots: Arc<ScriptedLlm>,
    pub rest: Arc<dyn Llm>,
}

impl Llm for BotsApart {
    fn stream(
        &self,
        model: &ioti_router::Model,
        ctx: &ioti_router::Context,
        opts: &ioti_router::StreamOptions,
    ) -> ioti_router::EventStream {
        let bot = ctx
            .system
            .iter()
            .any(|b| b.text.contains("persistent assistant"));
        if bot {
            self.bots.stream(model, ctx, opts)
        } else {
            self.rest.stream(model, ctx, opts)
        }
    }
}

/// `core` whose bots' own conversations get `bot_turns` (see `BotsApart`); returns the script of the rest.
pub fn core_bots_apart(
    turns: Vec<Vec<Content>>,
    bot_turns: Vec<Vec<Content>>,
) -> (Arc<Core>, Arc<ScriptedLlm>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let rest = Arc::new(ScriptedLlm::new(turns));
    let llm = Arc::new(BotsApart {
        bots: Arc::new(ScriptedLlm::new(bot_turns)),
        rest: rest.clone(),
    });
    let catalog = Arc::new(Catalog::from_models(vec![model(200_000)]));
    let core = open_with(dir.path().to_path_buf(), llm, catalog, &[&SPEAKERS]).unwrap();
    core.scopes.register(Arc::new(SpeakerTable)).unwrap();
    (core, rest, dir)
}

/// All the registered tools of the default conversation of bot `bot_id` (thread 0 for no bot).
pub fn tools(core: &Arc<Core>, bot_id: i64) -> Vec<Arc<dyn ioti_core::agent::Tool>> {
    thread_tools(
        core,
        crate::bots::get(core, bot_id).map_or(0, |b| b.thread_id),
    )
}

/// The tool of `tools` that runs tool `name` with `args`, and its arguments: the tool itself, or the group of an
/// old tool name `<group>_<action>` with `{"action", "args"}`.
pub fn by_name(
    tools: &[Arc<dyn ioti_core::agent::Tool>],
    name: &str,
    args: serde_json::Value,
) -> (Arc<dyn ioti_core::agent::Tool>, serde_json::Value) {
    if let Some(t) = tools.iter().find(|t| t.def().name == name) {
        return (t.clone(), args);
    }
    tools
        .iter()
        .find_map(|t| {
            let group = t.def().name;
            let action = name.strip_prefix(&group)?.strip_prefix('_')?;
            Some((
                t.clone(),
                serde_json::json!({"action": action, "args": args}),
            ))
        })
        .unwrap_or_else(|| panic!("no tool {name}"))
}

/// The full definitions of group `group`'s actions, as a call without `action` returns them.
pub fn group_defs(group: &dyn ioti_core::agent::Tool) -> Vec<serde_json::Value> {
    let cx = ioti_core::agent::ToolCx {
        thread_id: 0,
        cwd: std::env::temp_dir(),
        cancel: Default::default(),
        spill_dir: None,
        model: None,
        writable: Vec::new(),
    };
    let out = futures::executor::block_on(group.call(serde_json::json!({}), &cx));
    let text: String = (out.content.iter())
        .filter_map(|c| match c {
            Content::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{e}: {text}"))
}

/// The bot's conversation in Discord channel `id` (`#general`, on the bot's connection) with the tools a Discord
/// channel starts with (`CHANNEL_TOOLS`).
pub fn channel(core: &Core, bot_id: i64, id: &str) -> crate::bots::Conversation {
    let t = crate::bots::ensure_channel(
        core,
        bot_id,
        &discord_channel(&format!("{bot_id}/{id}")),
        &channel_tools(),
    )
    .unwrap();
    crate::bots::conversation(core, t).unwrap().unwrap()
}

/// `core_hanging` whose bots' own conversations get `bot_turns` (see `BotsApart`); the hanging is the rest's.
pub fn core_hanging_bots_apart(
    turns: Vec<Vec<Content>>,
    hang: usize,
    bot_turns: Vec<Vec<Content>>,
) -> (Arc<Core>, Arc<ScriptedLlm>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let inner = Arc::new(ScriptedLlm::new(turns));
    let llm = Arc::new(BotsApart {
        bots: Arc::new(ScriptedLlm::new(bot_turns)),
        rest: Arc::new(Hanging {
            inner: inner.clone(),
            hang: AtomicUsize::new(hang),
        }),
    });
    let catalog = Arc::new(Catalog::from_models(vec![model(200_000)]));
    let core = open(dir.path().to_path_buf(), llm, catalog).unwrap();
    (core, inner, dir)
}

/// `core` without Discord, but the first `hang` requests hang (see `Hanging`).
pub fn core_hanging(
    turns: Vec<Vec<Content>>,
    hang: usize,
) -> (Arc<Core>, Arc<ScriptedLlm>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let inner = Arc::new(ScriptedLlm::new(turns));
    let llm = Arc::new(Hanging {
        inner: inner.clone(),
        hang: AtomicUsize::new(hang),
    });
    let catalog = Arc::new(Catalog::from_models(vec![model(200_000)]));
    let core = open(dir.path().to_path_buf(), llm, catalog).unwrap();
    (core, inner, dir)
}

/// `core` without Discord, but the first `refuse` requests are refused by a usage limit (see `Limited`).
pub fn core_limited(
    turns: Vec<Vec<Content>>,
    refuse: usize,
    resets_at: Option<i64>,
) -> (Arc<Core>, Arc<ScriptedLlm>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let inner = Arc::new(ScriptedLlm::new(turns));
    let llm = Arc::new(Limited {
        inner: inner.clone(),
        refuse: AtomicUsize::new(refuse),
        resets_at,
    });
    let catalog = Arc::new(Catalog::from_models(vec![model(200_000)]));
    let core = open(dir.path().to_path_buf(), llm, catalog).unwrap();
    (core, inner, dir)
}

/// The prefix of the bot's default conversation.
pub fn prefix_for_bot(
    core: &Core,
    bot: &crate::bots::Bot,
) -> anyhow::Result<ioti_core::prefix::Prefix> {
    ioti_core::prefix::for_thread(
        core,
        &core.turn_setup(bot.thread_id)?,
        bot.thread_id,
        None,
        true,
    )
}
