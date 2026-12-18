//! The sub-agent's checklist (`task_checklist`): the steps of its work and where each stands, kept in
//! `tasks.checklist`. Every write also sets the task's `note` (the item in progress, else the next one) and
//! `percent` (the share of items done or skipped), which the task list shows. A turn that ends with no checklist,
//! or with items still pending or in progress, is sent back (`reminder`).

use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemStatus {
    Pending,
    InProgress,
    Done,
    Skipped,
}

impl ItemStatus {
    fn finished(self) -> bool {
        matches!(self, Self::Done | Self::Skipped)
    }

    fn name(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::InProgress => "in_progress",
            Self::Done => "done",
            Self::Skipped => "skipped",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChecklistItem {
    pub text: String,
    pub status: ItemStatus,
}

/// The checklist of `tasks.checklist`; None = not made yet (NULL, or text that is not a checklist).
pub(super) fn parse(json: Option<String>) -> Option<Vec<ChecklistItem>> {
    serde_json::from_str(&json?).ok()
}

/// The checklist as the sub-agent reads it: one numbered line per item.
pub fn render(items: &[ChecklistItem]) -> String {
    if items.is_empty() {
        return "The checklist is empty.".into();
    }
    (items.iter().enumerate())
        .map(|(i, it)| format!("{}. [{}] {}", i + 1, it.status.name(), it.text))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The note (the items in progress, else the first pending one, else empty) and the percent (items done or
/// skipped; None for an empty checklist).
fn summary(items: &[ChecklistItem]) -> (String, Option<i64>) {
    let with = |s: ItemStatus| (items.iter()).filter(move |it| it.status == s);
    let doing: Vec<&str> = with(ItemStatus::InProgress)
        .map(|it| it.text.as_str())
        .collect();
    let note = if doing.is_empty() {
        (with(ItemStatus::Pending).next()).map_or(String::new(), |it| it.text.clone())
    } else {
        doing.join("; ")
    };
    let finished = items.iter().filter(|it| it.status.finished()).count();
    let percent = (!items.is_empty()).then(|| (finished * 100 / items.len()) as i64);
    (note, percent)
}

/// The task's checklist (None = not made yet).
pub fn get(core: &Core, id: i64) -> anyhow::Result<Option<Vec<ChecklistItem>>> {
    core.db.with(|c| {
        let json = c.query_row("SELECT checklist FROM tasks WHERE id = ?1", [id], |r| {
            r.get::<_, Option<String>>(0)
        })?;
        Ok(parse(json))
    })
}

/// Rewrites task `id`'s checklist with what `change` makes of the current one (None = not made yet) and sets the
/// note and percent from it; emits TaskChanged. Err: `change` refused, or the task does not exist.
fn write(
    core: &Core,
    id: i64,
    change: impl FnOnce(Option<Vec<ChecklistItem>>) -> anyhow::Result<Vec<ChecklistItem>>,
) -> anyhow::Result<Vec<ChecklistItem>> {
    let (items, bot_id, status) = core.db.with(|c| {
        let (json, bot_id, status): (Option<String>, i64, String) = c.query_row(
            "SELECT checklist, bot_id, status FROM tasks WHERE id = ?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let items = change(parse(json))?;
        let (note, percent) = summary(&items);
        c.execute(
            "UPDATE tasks SET checklist = ?2, note = ?3, percent = ?4, updated_at = ?5 WHERE id = ?1",
            params![id, serde_json::to_string(&items)?, note, percent, now_ms()],
        )?;
        Ok((items, bot_id, status))
    })?;
    emit(core, id, bot_id, &status);
    Ok(items)
}

/// `set`: the whole checklist (made, or rewritten to add, change, reorder or remove items).
pub fn set(core: &Core, id: i64, items: Vec<ChecklistItem>) -> anyhow::Result<Vec<ChecklistItem>> {
    let items: Vec<ChecklistItem> = (items.into_iter())
        .map(|it| ChecklistItem {
            text: it.text.trim().to_string(),
            ..it
        })
        .collect();
    anyhow::ensure!(
        items.iter().all(|it| !it.text.is_empty()),
        "an item's `text` is empty"
    );
    write(core, id, |_| Ok(items))
}

/// `update`: the status, and the text when given, of item `item` (1-based).
pub fn update(
    core: &Core,
    id: i64,
    item: usize,
    status: ItemStatus,
    text: Option<&str>,
) -> anyhow::Result<Vec<ChecklistItem>> {
    let text = text.map(str::trim).filter(|t| !t.is_empty());
    write(core, id, |items| {
        let mut items = items.ok_or_else(|| {
            anyhow::anyhow!("there is no checklist yet: make one with action `set`")
        })?;
        let n = items.len();
        let it = (item.checked_sub(1))
            .and_then(|i| items.get_mut(i))
            .ok_or_else(|| anyhow::anyhow!("there is no item {item} (the checklist has {n})"))?;
        it.status = status;
        if let Some(text) = text {
            it.text = text.to_string();
        }
        Ok(items)
    })
}

/// The `<system-input>` that sends a turn back when task `id` has no checklist or one with items still pending
/// or in progress; None when every item is done or skipped.
pub(super) fn reminder(core: &Core, id: i64) -> anyhow::Result<Option<String>> {
    let text = match get(core, id)? {
        None => "[checklist] Your turn ended without a checklist. Call `task_checklist` with action `set` now: \
                 list the steps of this work with the status each has (`done` for what you did, `skipped` for \
                 what turned out not to be needed, `pending` for what is left), then do what is left and end your \
                 turn again."
            .to_string(),
        Some(items) if items.iter().any(|it| !it.status.finished()) => format!(
            "[checklist] Your turn ended with items not done:\n{}\nFinish them now, or mark each that is not \
             needed `skipped` with `task_checklist` action `update`, then end your turn again.",
            render(&items)
        ),
        Some(_) => return Ok(None),
    };
    Ok(Some(format!("<system-input>\n{text}\n</system-input>")))
}

/// A scripted turn of a sub-agent that makes a checklist of one item, done: a turn that starts with it ends
/// without being sent back.
#[cfg(test)]
pub(crate) fn done_turn() -> Vec<ioti_router::Content> {
    ioti_router::ScriptedLlm::tool_call(
        "checklist",
        crate::tools::tasks::CHECKLIST,
        serde_json::json!({"action": "set", "args": {"items": [{"text": "the work", "status": "done"}]}}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(text: &str, status: ItemStatus) -> ChecklistItem {
        ChecklistItem {
            text: text.into(),
            status,
        }
    }

    #[test]
    fn summary_takes_the_item_in_progress_and_counts_skipped_as_finished() {
        use ItemStatus::*;
        let items = vec![
            item("read", Done),
            item("write", InProgress),
            item("test", Pending),
            item("docs", Skipped),
        ];
        assert_eq!(summary(&items), ("write".into(), Some(50)));
        let items = vec![
            item("read", Done),
            item("test", Pending),
            item("ship", Pending),
        ];
        assert_eq!(summary(&items), ("test".into(), Some(33)));
        assert_eq!(summary(&[item("read", Done)]), (String::new(), Some(100)));
        assert_eq!(summary(&[]), (String::new(), None));
    }
}
