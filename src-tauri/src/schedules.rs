//! OWNER: CoreBots. One-time schedules of a bot's conversations, over core's schedules of a thread
//! (`crate::schedules`, re-exported here).

use ioti_core::Core;

use crate::bots;

pub use ioti_core::schedules::*;

/// The schedules of every conversation of the bot (`bots::conversations`: the default one and those with a channel),
/// by `run_at` then id, so the owner sees and can cancel the ones the bot made for a channel.
pub fn list(core: &Core, bot_id: i64) -> anyhow::Result<Vec<Schedule>> {
    let mut all = Vec::new();
    for conv in bots::conversations(core, bot_id)? {
        all.extend(list_in(core, Some(conv.thread_id))?);
    }
    all.sort_by_key(|s| (s.run_at, s.id));
    Ok(all)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bots::BotInput;
    use crate::testutil;

    #[test]
    fn list_has_the_bots_schedules_only_and_cancel_removes_one() {
        let (core, _llm, _dir) = testutil::core(vec![], 200_000);
        let new = |name: &str| {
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
        let (ann, bob) = (new("Ann"), new("Bob"));
        let later = ioti_core::now_ms() + 3_600_000;
        let b = create_in(&core, ann.thread_id, later + 1, "second").unwrap();
        let a = create_in(&core, ann.thread_id, later, "first").unwrap();
        create_in(&core, bob.thread_id, later, "other").unwrap();

        let ids =
            |bot: i64| -> Vec<i64> { list(&core, bot).unwrap().iter().map(|s| s.id).collect() };
        assert_eq!(ids(ann.id), vec![a.id, b.id]);
        cancel(&core, a.id).unwrap();
        assert_eq!(ids(ann.id), vec![b.id]);
    }
}
