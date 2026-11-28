//! OWNER: CoreBots. Routines on a bot's default conversation, over core's routines of a thread
//! (`crate::routines`, re-exported here).

use ioti_core::Core;

use crate::bots;

pub use ioti_core::routines::*;

/// The default conversation of the input's bot.
fn thread_of(core: &Core, input: &RoutineInput) -> anyhow::Result<i64> {
    Ok(bots::get(core, input.bot_id)?.thread_id)
}

/// A routine of the bot's default conversation.
pub fn create(core: &Core, input: &RoutineInput) -> anyhow::Result<Routine> {
    create_in(core, thread_of(core, input)?, input)
}

/// The routines of the bot's default conversation; every routine for None.
pub fn list(core: &Core, bot_id: Option<i64>) -> anyhow::Result<Vec<Routine>> {
    let thread = bot_id.map(|b| bots::get(core, b).map(|b| b.thread_id));
    match thread.transpose() {
        Ok(thread) => list_in(core, thread),
        // An unknown bot has none.
        Err(_) => Ok(Vec::new()),
    }
}

/// Moves the routine to the bot's default conversation with `input`.
pub fn update(core: &Core, id: i64, input: &RoutineInput) -> anyhow::Result<Routine> {
    update_in(core, id, thread_of(core, input)?, input)
}
