//! OWNER: CoreBots. A thread's events as its transcript shows them.
//!
//! A compaction re-appends the last few user-facing messages after its summary, at the new epoch, so the model
//! keeps them (core's `compaction::tail`). The transcript shows every epoch, so it already has each of them above
//! the summary: here they are left out, and the user's message and the reply show once.

use std::collections::HashMap;

use ioti_core::Core;
use ioti_core::thread::{self, EventItem, EventRow};
use ioti_router::Message;
use rusqlite::params;

/// The newest `limit` events with id < `before_id`, ascending, without the copies a compaction re-appended.
/// Fewer than `limit` only at the start of the thread, so the transcript knows when there is nothing older.
pub fn events(
    core: &Core,
    thread_id: i64,
    mut before_id: Option<i64>,
    limit: usize,
) -> anyhow::Result<Vec<EventRow>> {
    let summaries = summaries(core, thread_id)?;
    let mut out: Vec<EventRow> = Vec::new();
    while out.len() < limit {
        let want = limit - out.len();
        let page = thread::events(core, thread_id, before_id, want)?;
        let Some(first) = page.first() else { break };
        before_id = Some(first.id);
        let end = page.len() < want;
        let mut kept = Vec::with_capacity(page.len());
        for r in page {
            if !is_copy(core, thread_id, &summaries, &r)? {
                kept.push(r);
            }
        }
        out.splice(0..0, kept);
        if end {
            break;
        }
    }
    Ok(out)
}

/// The summary of each epoch of the thread: its id and when it was written.
fn summaries(core: &Core, thread_id: i64) -> anyhow::Result<HashMap<i64, (i64, i64)>> {
    core.db.with(|c| {
        let mut stmt = c.prepare(
            "SELECT epoch, id, created_at FROM events WHERE thread_id = ?1 AND kind = 'summary'",
        )?;
        let rows = stmt.query_map([thread_id], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    })
}

/// Whether `r` is a message a compaction re-appended: it follows its epoch's summary, was written before it, and
/// an earlier row of the thread is the same message (same role and `timestamp`, which the copy keeps, and the same
/// text: the copy keeps only the text blocks).
fn is_copy(
    core: &Core,
    thread_id: i64,
    summaries: &HashMap<i64, (i64, i64)>,
    r: &EventRow,
) -> anyhow::Result<bool> {
    let EventItem::Message { message } = &r.item else {
        return Ok(false);
    };
    let ts = match message {
        Message::User { timestamp, .. } | Message::Assistant { timestamp, .. } => *timestamp,
        Message::ToolResult { .. } => return Ok(false),
    };
    let Some(&(summary_id, summary_at)) = summaries.get(&r.epoch) else {
        return Ok(false);
    };
    if r.id < summary_id || ts >= summary_at {
        return Ok(false);
    }
    let text = thread::visible_text(message);
    core.db.with(|c| {
        // Newest first: the original is among the last messages before the summary.
        let mut stmt = c.prepare(
            "SELECT body FROM events WHERE thread_id = ?1 AND id < ?2 AND kind = 'message'
             AND json_extract(body, '$.timestamp') = ?3 ORDER BY id DESC",
        )?;
        let mut rows = stmt.query(params![thread_id, summary_id, ts])?;
        while let Some(row) = rows.next()? {
            let Ok(m) = serde_json::from_str::<Message>(&row.get::<_, String>(0)?) else {
                continue;
            };
            if std::mem::discriminant(&m) == std::mem::discriminant(message)
                && thread::visible_text(&m) == text
            {
                return Ok(true);
            }
        }
        Ok(false)
    })
}

#[cfg(test)]
mod tests {
    use ioti_core::now_ms;
    use ioti_router::{Content, StopReason, Usage};

    use super::*;
    use crate::testutil;

    fn user(text: &str, timestamp: i64) -> Message {
        Message::User {
            content: vec![Content::Text { text: text.into() }],
            timestamp,
        }
    }

    fn reply(content: Vec<Content>, timestamp: i64) -> Message {
        Message::Assistant {
            content,
            provider: "p".into(),
            model: "m".into(),
            api: "a".into(),
            usage: Usage::default(),
            stop_reason: StopReason::Stop,
            error: None,
            timestamp,
        }
    }

    fn texts(rows: &[EventRow]) -> Vec<String> {
        rows.iter()
            .map(|r| match &r.item {
                EventItem::Summary { .. } => "[summary]".to_string(),
                EventItem::Message { message } => thread::visible_text(message),
            })
            .collect()
    }

    /// A compaction re-appends the user's message and the reply after its summary, as core does (text blocks
    /// only); the transcript shows each once, above the summary, and a message queued before the summary that
    /// came after it still shows.
    #[test]
    fn a_compactions_copies_show_once() {
        let (core, _llm, _dir) = testutil::core(vec![], 200_000);
        let t = thread::create(&core, None).unwrap();
        let at = now_ms() - 60_000;
        let ask = user("hello", at);
        let answer = reply(
            vec![
                Content::Thinking {
                    thinking: "hm".into(),
                    signature: None,
                    redacted: false,
                },
                Content::Text { text: "hi".into() },
            ],
            at + 1,
        );
        thread::append_input(&core, t, &ask, "human").unwrap();
        thread::append_message(&core, t, &answer).unwrap();
        let copy = reply(vec![Content::Text { text: "hi".into() }], at + 1);
        thread::commit_compaction(&core, t, "sum", &[ask.clone(), copy]).unwrap();
        // Queued before the compaction, stored after it: older than the summary, but no copy.
        thread::append_input(&core, t, &user("again", at + 2), "human").unwrap();
        thread::append_message(
            &core,
            t,
            &reply(vec![Content::Text { text: "ok".into() }], now_ms()),
        )
        .unwrap();

        assert_eq!(thread::events(&core, t, None, 200).unwrap().len(), 7);
        let rows = events(&core, t, None, 200).unwrap();
        assert_eq!(texts(&rows), ["hello", "hi", "[summary]", "again", "ok"]);

        // Paging fills each page past the copies, and says the end by a short page.
        let newest = events(&core, t, None, 3).unwrap();
        assert_eq!(texts(&newest), ["[summary]", "again", "ok"]);
        let older = events(&core, t, Some(newest[0].id), 3).unwrap();
        assert_eq!(texts(&older), ["hello", "hi"]);
    }
}
