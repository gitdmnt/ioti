//! OWNER: CoreBots. The ioti app's tools beside core's (`crate::tools`, re-exported here): the `task` group over
//! the bot's own tasks, report and ask_user, the `project` and `dev_server` groups, the `bot` group, and the tools
//! of a task's sub-agent.

pub mod dev_servers;
pub mod letters;
pub mod projects;
pub mod reports;
pub mod tasks;

use std::sync::Arc;

use ioti_core::Core;
use ioti_core::agent::Tool;

pub use ioti_core::tools::*;

/// Registers the app's tools on `reg` after core's (`register_base`): the `task` group over the bot's own tasks,
/// report (report cards with answer forms), ask_user (quick forms for what must be asked right away), the `project`
/// and `dev_server` groups, and the `bot` group (letters to the user's other bots). A list naming some of a group's
/// actions or old tool names (`task_create`) gets the group narrowed to them. image_generate is registered again so
/// it records for the bot of the thread and takes the bot's image model.
pub fn register_app(reg: &ToolRegistry) {
    reg.register_group(
        tasks::GROUP,
        members(tasks::GROUP, &tasks::ACTIONS),
        make(|core, turn| Some(Arc::new(tasks::group(core, bot_of(core, turn)?)))),
    );
    reg.register(
        "report",
        make(|core, turn| {
            Some(Arc::new(reports::BotReport {
                core: core.clone(),
                bot_id: bot_of(core, turn)?,
            }))
        }),
    );
    reg.register(
        "ask_user",
        make(|core, turn| {
            Some(Arc::new(reports::AskUser {
                core: core.clone(),
                bot_id: bot_of(core, turn)?,
            }))
        }),
    );
    reg.register_group(
        projects::GROUP,
        members(projects::GROUP, &projects::ACTIONS),
        make(|core, turn| Some(Arc::new(projects::group(core, bot_of(core, turn)?)))),
    );
    reg.register_group(
        dev_servers::GROUP,
        members(dev_servers::GROUP, &dev_servers::ACTIONS),
        make(|core, turn| {
            Some(Arc::new(dev_servers::group(
                core,
                bot_of(core, turn)?,
                None,
                None,
            )))
        }),
    );
    reg.register_group(
        letters::GROUP,
        members(letters::GROUP, &letters::ACTIONS),
        make(|core, turn| Some(Arc::new(letters::group(core, bot_of(core, turn)?)))),
    );
    reg.register(
        image::NAME,
        make(|core, turn| {
            let bot = bot_of(core, turn).unwrap_or_default();
            Some(Arc::new(image::ImageGenerate {
                core: core.clone(),
                scope: Some(crate::bots::scope(bot)),
                roles: Box::new(move |core| Ok(crate::bots::get(core, bot)?.model_roles)),
            }))
        }),
    );
}

/// The bot of the turn's thread (the app's `threads.bot_id`). The app's tools are not made for a thread of no bot.
fn bot_of(core: &Core, turn: &Turn<'_>) -> Option<i64> {
    crate::bots::of_thread(core, turn.thread_id)
}

/// The action of tool `tool` (`<group>_<action>`) in group `group`.
fn action(group: &str, tool: &'static str) -> &'static str {
    tool.strip_prefix(group)
        .and_then(|a| a.strip_prefix('_'))
        .unwrap_or(tool)
}

/// The names a list may allow group `group` by: its actions and their tools' names (`actions`: tool name and its
/// line in the group's description).
fn members(group: &str, actions: &[(&'static str, &str)]) -> Vec<String> {
    (actions.iter())
        .flat_map(|&(tool, _)| [action(group, tool).to_string(), tool.to_string()])
        .collect()
}

/// Group `name` of the tools of `actions` (tool name `<name>_<action>` and its line in the description), each made
/// by `tool` from its name.
fn group(
    name: &'static str,
    summary: &'static str,
    actions: &[(&'static str, &'static str)],
    tool: impl Fn(&'static str) -> Arc<dyn Tool>,
) -> ToolGroup {
    let actions = (actions.iter())
        .map(|&(t, summary)| Action {
            action: action(name, t),
            summary,
            tool: tool(t),
        })
        .collect();
    ToolGroup::new(name, summary, actions)
}

/// task_progress, report and task_report for its task (sub-agents).
pub fn sub_agent_tools(core: &Arc<Core>, task_id: i64) -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(tasks::Progress {
            core: core.clone(),
            task_id,
        }),
        Arc::new(reports::TaskMidReport {
            core: core.clone(),
            task_id,
        }),
        Arc::new(reports::TaskReport {
            core: core.clone(),
            task_id,
        }),
    ]
}
