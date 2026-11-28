//! OWNER: CoreBots. Built-in commands typed in the app, over core's (`crate::slash`, re-exported here).

use std::sync::Arc;

use ioti_core::Core;

use crate::bots;

pub use ioti_core::slash::*;

/// A message typed to the bot in the app: a built-in command runs (`Some`) in the bot's default conversation, `/tool`
/// going to its thread, and anything else goes to the conversation, with the skill it invokes
/// (`bots::send_user_message`). An entrance does the same in `platform::receive`.
pub async fn submit(core: &Arc<Core>, bot_id: i64, text: String) -> anyhow::Result<Option<Done>> {
    if let Some((b, args)) = builtin(&text) {
        let bot = bots::get(core, bot_id)?;
        return run(core, &CommandCx::owner_in(bot.thread_id), b, args)
            .await
            .map(Some);
    }
    bots::send_user_message(core, bot_id, text)?;
    Ok(None)
}
