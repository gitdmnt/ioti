//! OWNER: CoreBots. What is typed in a conversation's message box and not sent yet: `bots.draft` for a bot's
//! conversation, `tasks.draft` for a task's. The UI is its only writer (it empties it when it sends); deleting the
//! bot or the task takes it along.

use ioti_core::Core;
use rusqlite::OptionalExtension;
use serde::Deserialize;

/// The conversation a message box belongs to: `{"bot": id}` or `{"task": id}`.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Chat {
    Bot(i64),
    Task(i64),
}

impl Chat {
    fn row(self) -> (&'static str, i64) {
        match self {
            Chat::Bot(id) => ("bots", id),
            Chat::Task(id) => ("tasks", id),
        }
    }
}

/// The saved draft; empty when there is none or the conversation is gone.
pub fn get(core: &Core, chat: Chat) -> anyhow::Result<String> {
    let (table, id) = chat.row();
    core.db.with(|c| {
        let text: Option<String> = c
            .query_row(
                &format!("SELECT draft FROM {table} WHERE id = ?1"),
                [id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(text.unwrap_or_default())
    })
}

/// Replaces the draft (empty: none). A conversation deleted meanwhile is left alone.
pub fn set(core: &Core, chat: Chat, text: &str) -> anyhow::Result<()> {
    let (table, id) = chat.row();
    core.db.with(|c| {
        c.execute(
            &format!("UPDATE {table} SET draft = ?2 WHERE id = ?1"),
            rusqlite::params![id, text],
        )?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bots::{self, BotInput};
    use crate::testutil;

    #[tokio::test]
    async fn each_conversation_keeps_its_own_draft_until_it_goes() {
        let (core, _llm, _dir) = testutil::core(vec![], 200_000);
        let mk = |name: &str| {
            bots::create(
                &core,
                &BotInput {
                    name: name.into(),
                    model: "test/m".into(),
                    ..Default::default()
                },
            )
            .unwrap()
        };
        let (ann, bob) = (mk("Ann"), mk("Bob"));
        let task = core
            .db
            .with(|c| {
                c.execute(
                    "INSERT INTO threads(bot_id, created_at) VALUES (?1, 1)",
                    [ann.id],
                )?;
                c.execute(
                    "INSERT INTO tasks(id, bot_id, thread_id, title, model, status, created_at, updated_at) VALUES (?1, ?2, ?3, 't', 'test/m', 'running', 1, 1)",
                    rusqlite::params![bob.id, ann.id, c.last_insert_rowid()],
                )?;
                Ok(bob.id)
            })
            .unwrap();
        // The task has the same id as Bob: the kind of conversation keeps them apart.
        assert_eq!(task, bob.id);

        set(&core, Chat::Bot(ann.id), "to Ann").unwrap();
        set(&core, Chat::Task(task), "to the task").unwrap();
        assert_eq!(get(&core, Chat::Bot(ann.id)).unwrap(), "to Ann");
        assert_eq!(get(&core, Chat::Bot(bob.id)).unwrap(), "");
        assert_eq!(get(&core, Chat::Task(task)).unwrap(), "to the task");

        // Sent: the UI empties it.
        set(&core, Chat::Bot(ann.id), "").unwrap();
        assert_eq!(get(&core, Chat::Bot(ann.id)).unwrap(), "");

        // Gone with its row; a late write to it is a no-op.
        set(&core, Chat::Bot(bob.id), "to Bob").unwrap();
        core.db
            .with(|c| Ok(c.execute("DELETE FROM tasks WHERE id = ?1", [task])?))
            .unwrap();
        bots::delete(&core, bob.id).unwrap();
        set(&core, Chat::Task(task), "late").unwrap();
        assert_eq!(get(&core, Chat::Task(task)).unwrap(), "");
        assert_eq!(get(&core, Chat::Bot(bob.id)).unwrap(), "");
    }
}
