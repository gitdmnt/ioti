//! OWNER: TaskCore. Speculative work after a mid-work `report`: the task goes on as if the user chose its
//! recommendations instead of waiting for the answers.
//!
//! When a task in a git worktree files a `report` whose decisions have recommendations, `fork` saves the
//! worktree as it is (uncommitted changes included) as a commit at `refs/ioti/task-<task>/fork-<id>`, a ref
//! outside the branch namespace, and keeps a `task_forks` row with the ids of those decisions. While the task
//! has a row, `worktree::integrate` holds its branch (`Outcome::Speculating`), at the end of a turn and on
//! `task_merge` alike. The answers settle every row of the task (`answered`, from `reports::answered`): when
//! each answer is the recommendation, the rows and refs go and the turn the answers reopen ends in the merge as
//! usual; when one differs, the earliest fork point with such a decision is kept as the one to go back to
//! (`rewind = 1`) and the others go. The next turn of the task first puts its worktree back there (`rewind`),
//! so nothing made after the fork point is merged, and the task redoes the work with the answers. A card closed
//! without an answer (dismissed, or resolved by the bot) settles the open rows as matching (`closed`).
//!
//! Off for a task made with `speculate: false` (`tasks.speculate`) and for a `report` with `speculate: false`:
//! the report does not block either, and the task is told not to assume the answers. Rows and refs survive a
//! restart.

use std::collections::HashSet;
use std::path::PathBuf;

use rusqlite::params;

use super::*;
use crate::forms::{Answer, Form, Question};
use crate::reports::Decision;

/// A saved fork point.
pub(crate) struct Fork {
    pub id: i64,
    pub refname: String,
    /// The decisions the task goes on with its recommendation for.
    pub decisions: Vec<String>,
}

pub(crate) fn refname(task_id: i64, fork_id: i64) -> String {
    format!("refs/ioti/task-{task_id}/fork-{fork_id}")
}

/// The repository the task's refs live in and its worktree on disk, when it works in one.
fn place(core: &Core, task: &Task) -> anyhow::Result<Option<(PathBuf, Option<PathBuf>)>> {
    let Some(pid) = task.project_id.filter(|_| task.isolation == "worktree") else {
        return Ok(None);
    };
    let repo = PathBuf::from(projects::get(core, pid)?.path);
    let tree = task
        .worktree
        .as_ref()
        .map(PathBuf::from)
        .filter(|t| worktree::is_tree(t));
    Ok(Some((repo, tree)))
}

/// Saves the fork point of a `report` with `decisions` (validated): None when the task does not speculate (no
/// worktree, `speculate: false` at its creation) or no decision has a recommendation.
pub(crate) fn fork(
    core: &Core,
    task_id: i64,
    decisions: &[Decision],
) -> anyhow::Result<Option<Fork>> {
    let assumed: Vec<String> = decisions
        .iter()
        .filter(|d| d.recommended.is_some())
        .map(|d| d.id.clone())
        .collect();
    let task = get(core, task_id)?;
    let on: bool = core.db.with(|c| {
        Ok(c.query_row(
            "SELECT speculate FROM tasks WHERE id = ?1",
            [task_id],
            |r| r.get(0),
        )?)
    })?;
    let Some((_, Some(tree))) = place(core, &task)? else {
        return Ok(None);
    };
    if !on || assumed.is_empty() {
        return Ok(None);
    }
    let id = core.db.with(|c| {
        c.execute(
            "INSERT INTO task_forks(task_id, decisions, created_at) VALUES (?1, ?2, ?3)",
            params![task_id, serde_json::to_string(&assumed)?, now_ms()],
        )?;
        Ok(c.last_insert_rowid())
    })?;
    let refname = refname(task_id, id);
    if let Err(e) = worktree::save_fork(&tree, &refname) {
        delete(core, id)?;
        return Err(e.context("could not save the fork point"));
    }
    Ok(Some(Fork {
        id,
        refname,
        decisions: assumed,
    }))
}

/// The report card that asked the fork's decisions.
pub(crate) fn attach(core: &Core, fork_id: i64, entry_id: i64) -> anyhow::Result<()> {
    core.db.with(|c| {
        c.execute(
            "UPDATE task_forks SET entry_id = ?2 WHERE id = ?1",
            params![fork_id, entry_id],
        )?;
        Ok(())
    })
}

/// Drops a fork point whose report could not be filed.
pub(crate) fn forget(core: &Core, task_id: i64, fork: &Fork) {
    if let Err(e) = drop_rows(core, task_id, &[fork.id]) {
        tracing::warn!("task {task_id} fork point: {e:#}");
    }
}

fn delete(core: &Core, id: i64) -> anyhow::Result<()> {
    core.db.with(|c| {
        c.execute("DELETE FROM task_forks WHERE id = ?1", [id])?;
        Ok(())
    })
}

/// Deletes the rows and their refs.
fn drop_rows(core: &Core, task_id: i64, ids: &[i64]) -> anyhow::Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let repo = place(core, &get(core, task_id)?)?.map(|(repo, _)| repo);
    for &id in ids {
        if let Some(repo) = &repo {
            worktree::drop_ref(repo, &refname(task_id, id));
        }
        delete(core, id)?;
    }
    Ok(())
}

/// (id, decision ids, entry id, rewind) of the task's rows, oldest first.
type Row = (i64, Vec<String>, Option<i64>, bool);

fn rows(core: &Core, task_id: i64) -> anyhow::Result<Vec<Row>> {
    core.db.with(|c| {
        Ok(c.prepare(
            "SELECT id, decisions, entry_id, rewind FROM task_forks WHERE task_id = ?1 ORDER BY id",
        )?
        .query_map([task_id], |r| {
            Ok((
                r.get(0)?,
                serde_json::from_str(&r.get::<_, String>(1)?).unwrap_or_default(),
                r.get(2)?,
                r.get(3)?,
            ))
        })?
        .collect::<rusqlite::Result<_>>()?)
    })
}

/// The task's branch waits for answers or for the reset to a fork point: `worktree::integrate` holds it.
pub(crate) fn pending(core: &Core, task_id: i64) -> anyhow::Result<bool> {
    Ok(!rows(core, task_id)?.is_empty())
}

/// The decisions the task goes on with its recommendation for and that wait for their answers. Its
/// end-of-turn report keeps them on the card even when it does not list them (`reports::submit`).
pub(crate) fn assumed(core: &Core, task_id: i64) -> HashSet<String> {
    rows(core, task_id)
        .unwrap_or_default()
        .into_iter()
        .filter(|r| !r.3)
        .flat_map(|r| r.1)
        .collect()
}

/// Whether the answer is the recommendation the task went on with. A note beside the recommended option
/// does not change the choice; it reaches the task with the answers. No answer counts as agreeing.
fn agrees(q: &Question, a: Option<&Answer>) -> bool {
    let (Some(rec), Some(a)) = (&q.recommended, a) else {
        return true;
    };
    let picked = a.selected.len() == 1 && &a.selected[0] == rec;
    if q.options.is_empty() {
        picked || (a.selected.is_empty() && a.other.trim() == rec)
    } else {
        picked
    }
}

/// The user answered the task's card `f`: settles every fork point of the task waiting for answers (they are
/// all on that card, the task's one open report). Returns the lines for the task after the answers and
/// whether its worktree goes back to a fork point; None when the task did not speculate.
pub(crate) fn answered(
    core: &Core,
    task_id: i64,
    f: &Form,
) -> anyhow::Result<Option<(String, bool)>> {
    let all = rows(core, task_id)?;
    let open: Vec<&Row> = all.iter().filter(|r| !r.3).collect();
    if open.is_empty() {
        return Ok(None);
    }
    let differs = |r: &Row| -> Vec<String> {
        r.1.iter()
            .filter(|id| {
                f.questions
                    .iter()
                    .find(|q| &q.id == *id)
                    .is_some_and(|q| !agrees(q, f.answers.iter().find(|a| &a.id == *id)))
            })
            .cloned()
            .collect()
    };
    // A fork point to go back to from before (its reset failed) is earlier than any open one.
    let earlier = all.iter().find(|r| r.3);
    let target = open.iter().copied().find(|r| !differs(r).is_empty());
    let back = earlier.or(target);
    let other: Vec<i64> = open
        .iter()
        .map(|r| r.0)
        .filter(|&id| Some(id) != back.map(|b| b.0))
        .collect();
    drop_rows(core, task_id, &other)?;
    let Some(back) = back else {
        return Ok(Some((
            "(harness) [speculation] Every answer is the recommendation you went on with: keep your work. \
             Your branch is no longer held for them, so the end of this turn integrates it as usual."
                .into(),
            false,
        )));
    };
    if earlier.is_none() {
        core.db.with(|c| {
            c.execute("UPDATE task_forks SET rewind = 1 WHERE id = ?1", [back.0])?;
            Ok(())
        })?;
    }
    let ids: Vec<String> = open.iter().flat_map(|r| differs(r)).collect();
    let why = if ids.is_empty() {
        "These answers match the recommendations you went on with, but an earlier fork point is still to \
         go back to."
            .to_owned()
    } else {
        format!(
            "The answer to [{}] is not the recommendation you went on with.",
            ids.join("], [")
        )
    };
    let card = match back.2 {
        Some(e) => format!("report card #{e}"),
        None => "your report".into(),
    };
    Ok(Some((
        format!(
            "(harness) [speculation] {why} Before this turn the harness puts your worktree back where it was \
             when you filed {card} (`{}`): the commits and changes you made since are dropped, and what was \
             uncommitted then is back as unstaged changes. Redo the work from there following the answers \
             above; nothing of the dropped work is merged.",
            refname(task_id, back.0)
        ),
        true,
    )))
}

/// The task's card closed without an answer (dismissed, or resolved by the bot): the fork points waiting for
/// answers go, and the work done since stays.
pub(crate) fn closed(core: &Core, task_id: i64) {
    let r = rows(core, task_id).and_then(|all| {
        let ids: Vec<i64> = all.iter().filter(|r| !r.3).map(|r| r.0).collect();
        drop_rows(core, task_id, &ids)
    });
    if let Err(e) = r {
        tracing::warn!("task {task_id} fork points: {e:#}");
    }
}

/// The task moves out of its repository (`task_move`): its fork points go with nothing to go back to.
pub(crate) fn drop_all(core: &Core, task_id: i64) -> anyhow::Result<()> {
    let ids: Vec<i64> = rows(core, task_id)?.iter().map(|r| r.0).collect();
    drop_rows(core, task_id, &ids)
}

/// Start of a turn, after `worktree::ensure`: puts the worktree back at the fork point an answer sent it to.
/// Returns the system input that tells the task, if there was one.
pub(crate) fn rewind(core: &Core, task_id: i64) -> Option<String> {
    let r = (|| -> anyhow::Result<Option<String>> {
        let Some(target) = rows(core, task_id)?.into_iter().find(|r| r.3) else {
            return Ok(None);
        };
        let task = get(core, task_id)?;
        let refname = refname(task_id, target.0);
        let done = match place(core, &task)? {
            Some((_, Some(tree))) => {
                worktree::rewind(&tree, &worktree::branch_name(task_id), &refname)
            }
            _ => Err(anyhow::anyhow!("the task has no worktree")),
        };
        Ok(Some(match done {
            Ok(head) => {
                drop_rows(core, task_id, &[target.0])?;
                let short: String = head.chars().take(7).collect();
                format!(
                    "[speculation] Your worktree is back at the fork point: branch `{}` at {short}, with what \
                     was uncommitted then as unstaged changes.",
                    worktree::branch_name(task_id)
                )
            }
            Err(e) => format!(
                "[speculation] The harness could not put your worktree back at the fork point `{refname}`: \
                 {e:#}. Your branch stays unmerged and the harness tries again when your next turn starts. Do \
                 no work now: end this turn and say so in your report."
            ),
        }))
    })();
    match r {
        Ok(text) => text.map(|t| format!("<system-input>\n{t}\n</system-input>")),
        Err(e) => {
            tracing::warn!("task {task_id} rewind: {e:#}");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use ioti_router::ScriptedLlm;
    use serde_json::json;

    use super::super::tests::{
        PASS, bash, call_tool, filed, git, new_bot, project_task, status_is,
    };
    use super::*;
    use crate::testutil::{self, eventually};

    /// The task's mid-work `report` with one decision and its recommendation (sqlite).
    fn ask(call: &str, speculate: Option<bool>) -> Vec<Content> {
        let mut args = json!({"explanation": "保存先を比べました。", "decisions": [
            {"id": "db", "question": "Which DB?", "options": ["sqlite", "pg"], "recommended": "sqlite", "reason": "one file"}
        ]});
        if let Some(s) = speculate {
            args["speculate"] = json!(s);
        }
        ScriptedLlm::tool_call(call, "report", args)
    }

    /// Answers every question of the bot's open card: `db` with `db`, the merge decision with its first option.
    fn answer(core: &Arc<Core>, bot_id: i64, db: &str) -> reports::Entry {
        let e = reports::list(core, Some(bot_id), 0).unwrap().remove(0);
        let f = crate::forms::get(core, e.form_id.unwrap()).unwrap();
        let answers: Vec<Answer> = f
            .questions
            .iter()
            .map(|q| Answer {
                id: q.id.clone(),
                selected: vec![if q.id == "db" {
                    db.to_owned()
                } else {
                    q.options[0].clone()
                }],
                other: String::new(),
            })
            .collect();
        crate::forms::answer(core, f.id, &answers).unwrap();
        e
    }

    fn texts(core: &Core, t: &Task) -> String {
        thread::load_live(core, t.thread_id)
            .unwrap()
            .1
            .iter()
            .map(|m| serde_json::to_string(m).unwrap())
            .collect()
    }

    fn has_ref(repo: &std::path::Path, name: &str) -> bool {
        worktree::git(repo, &["rev-parse", "--verify", "--quiet", name]).is_ok()
    }

    fn refs(repo: &std::path::Path) -> String {
        git(repo, &["for-each-ref", "refs/ioti"])
    }

    /// The task goes on after its `report`: the fork point (with the uncommitted file) is saved, the branch is
    /// held, also on `task_merge`. Answers that match release it: the turn they reopen ends in the merge, and
    /// the ref goes.
    #[tokio::test(flavor = "multi_thread")]
    async fn matching_answers_release_the_branch_and_it_is_merged() {
        let (core, _llm, _dir) = testutil::core_bots_apart(
            vec![
                bash(
                    "c1",
                    "echo a > a.txt && git add -A && git commit -qm a && echo wip > wip.txt",
                ),
                ask("q1", None),
                ScriptedLlm::text(PASS),
                // It does not stop: it goes on with sqlite.
                bash("c2", "git add -A && git commit -qm b"),
                ScriptedLlm::text("Done"),
                filed("went on with sqlite"),
                ScriptedLlm::text("Reported."),
                ScriptedLlm::text("Kept"),
                filed("kept"),
                ScriptedLlm::text("Reported."),
            ],
            // The owner bot's turns on the reports.
            (0..4)
                .map(|_| ScriptedLlm::text("Nothing to do."))
                .collect(),
        );
        let bot = new_bot(&core);
        let (repo, t) = project_task(&core, &bot);
        let main = repo.path();
        eventually(|| status_is(&core, t.id, "done")).await;
        let forks = rows(&core, t.id).unwrap();
        assert_eq!(forks.len(), 1);
        assert_eq!(forks[0].1, ["db"]);
        let name = refname(t.id, forks[0].0);
        // The fork point: the commit before the report plus the uncommitted file.
        assert_eq!(
            git(main, &["log", "-1", "--format=%s", &format!("{name}^")]),
            "a"
        );
        assert!(git(main, &["ls-tree", "--name-only", &name]).contains("wip.txt"));
        assert!(texts(&core, &t).contains(&format!("Fork point saved as `{name}`")));
        // Held: nothing reaches main, also not the commit from before the report.
        assert_eq!(get(&core, t.id).unwrap().merge_state, "held");
        assert_eq!(git(main, &["log", "--format=%s", "main"]), "init");
        let done = || {
            reports::list(&core, Some(bot.id), 5)
                .unwrap()
                .into_iter()
                .find(|e| e.status == "resolved")
        };
        eventually(|| done().is_some()).await;
        let done = done().unwrap();
        assert!(
            done.body
                .outcome
                .contains("Not merged yet: the task went on with its recommendations"),
            "{done:?}"
        );
        let line = merge(&core, t.id, None).await.unwrap();
        assert!(line.starts_with("Not merged yet"), "{line}");
        assert_eq!(git(main, &["log", "--format=%s", "main"]), "init");

        let e = answer(&core, bot.id, "sqlite");
        assert_eq!(e.kind, "ask");
        eventually(|| {
            status_is(&core, t.id, "done") && get(&core, t.id).unwrap().merge_state == "merged"
        })
        .await;
        assert_eq!(git(main, &["log", "--format=%s", "main"]), "b\na\ninit");
        assert!(git(main, &["ls-tree", "--name-only", "main"]).contains("wip.txt"));
        assert!(!has_ref(main, &name) && refs(main).is_empty());
        assert!(rows(&core, t.id).unwrap().is_empty());
        assert!(texts(&core, &t).contains("[speculation] Every answer is the recommendation"));
    }

    /// An answer that differs: the next turn starts with the worktree back at the fork point (the uncommitted
    /// file back, the later commit and file gone), and what the task does from there is merged. The answer is
    /// off the recommendation, so the owner bot gets a turn of its own beside the task's (`BotsApart`).
    #[tokio::test(flavor = "multi_thread")]
    async fn a_differing_answer_puts_the_worktree_back_at_the_fork_point() {
        let (core, _llm, _dir) = testutil::core_bots_apart(
            vec![
                bash(
                    "c1",
                    "echo a > a.txt && git add -A && git commit -qm a && echo wip > wip.txt",
                ),
                ask("q1", None),
                ScriptedLlm::text(PASS),
                bash(
                    "c2",
                    "git add -A && git commit -qm b && echo late > late.txt",
                ),
                ScriptedLlm::text("Done"),
                filed("went on with sqlite"),
                ScriptedLlm::text("Reported."),
                // Reopened by the answer: back at the fork point.
                bash("c3", "git status --porcelain && git log --format=%s"),
                bash("c4", "git add -A && git commit -qm c"),
                ScriptedLlm::text("Redone"),
                filed("redone with pg"),
                ScriptedLlm::text("Reported."),
            ],
            (0..4).map(|_| ScriptedLlm::text(r#"{"ops":[]}"#)).collect(),
        );
        let bot = new_bot(&core);
        let (repo, t) = project_task(&core, &bot);
        let main = repo.path();
        eventually(|| status_is(&core, t.id, "done")).await;
        let name = refname(t.id, rows(&core, t.id).unwrap()[0].0);
        assert_eq!(git(main, &["log", "--format=%s", "main"]), "init");

        let e = answer(&core, bot.id, "pg");
        // The answer reaches the task's thread when its next turn starts.
        let said = format!(
            "[speculation] The answer to [db] is not the recommendation you went on with. Before this turn \
             the harness puts your worktree back where it was when you filed report card #{} (`{name}`)",
            e.id
        );
        eventually(|| texts(&core, &t).contains(&said)).await;
        eventually(|| {
            status_is(&core, t.id, "done") && get(&core, t.id).unwrap().merge_state == "merged"
        })
        .await;
        let told = texts(&core, &t);
        assert!(
            told.contains("[speculation] Your worktree is back at the fork point"),
            "{told}"
        );
        assert!(told.contains("?? wip.txt\\na\\ninit"), "{told}");
        // Commit b and late.txt are gone; a, the restored file and what came after it are merged.
        assert_eq!(git(main, &["log", "--format=%s", "main"]), "c\na\ninit");
        let files = git(main, &["ls-tree", "--name-only", "main"]);
        assert!(
            files.contains("wip.txt") && !files.contains("late.txt"),
            "{files}"
        );
        assert!(!has_ref(main, &name) && refs(main).is_empty());
        assert!(rows(&core, t.id).unwrap().is_empty());
    }

    /// `speculate: false` in `task_create` and in `report`: no fork point, the task is told not to assume the
    /// answers, and its branch is merged at the end of the turn while the card is still open.
    #[tokio::test(flavor = "multi_thread")]
    async fn speculate_false_in_task_create_or_report_turns_it_off() {
        let (core, _llm, _dir) = testutil::core_bots_apart(
            vec![
                bash("c1", "echo a > a.txt && git add -A && git commit -qm a"),
                ask("q1", None),
                ScriptedLlm::text(PASS),
                ScriptedLlm::text("Done"),
                filed("asked"),
                ScriptedLlm::text("Reported."),
                bash("c2", "echo b > b.txt && git add -A && git commit -qm b"),
                ask("q2", Some(false)),
                ScriptedLlm::text(PASS),
                ScriptedLlm::text("Done"),
                filed("asked"),
                ScriptedLlm::text("Reported."),
            ],
            // The owner bot's turns on the reports.
            (0..4)
                .map(|_| ScriptedLlm::text("Nothing to do."))
                .collect(),
        );
        let bot = new_bot(&core);
        let repo = crate::worktree::tests::temp_repo();
        let project = projects::create(&core, repo.path().to_str().unwrap(), None, None)
            .unwrap()
            .project;
        let (out, err) = call_tool(
            &core,
            &bot,
            "task_create",
            json!({"title": "A", "goal": "g", "scope": {"paths": ["**"], "invariants": "none"},
                   "acceptance": "done", "solution_space": "one fix", "project": project.id, "speculate": false}),
        )
        .await;
        assert!(!err, "{out}");
        let a = list(&core, Some(bot.id), true).unwrap().remove(0);
        eventually(|| status_is(&core, a.id, "done")).await;
        let (b_repo, b) = project_task(&core, &bot);
        eventually(|| status_is(&core, b.id, "done")).await;

        for (t, main, log) in [(a, repo.path(), "a\ninit"), (b, b_repo.path(), "b\ninit")] {
            let told = texts(&core, &t);
            assert!(
                told.contains("Do not assume the answer to [db]") && !told.contains("Fork point"),
                "{told}"
            );
            assert!(rows(&core, t.id).unwrap().is_empty());
            assert!(refs(main).is_empty());
            assert_eq!(get(&core, t.id).unwrap().merge_state, "merged");
            assert_eq!(git(main, &["log", "--format=%s", "main"]), log);
        }
        // Both cards are still open.
        assert_eq!(reports::list(&core, Some(bot.id), 0).unwrap().len(), 2);
    }

    /// With `hold_merge` the card asks about the merge and keeps the decision the task went on with, though
    /// its end-of-turn report does not list it. Matching answers and 「取り込む」 merge the branch.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_held_merge_and_the_assumed_decision_share_the_card() {
        let held = |id: &str| {
            ScriptedLlm::tool_call(
                id,
                "task_report",
                json!({"outcome": "wrote a", "decisions": [], "hold_merge": true}),
            )
        };
        let (core, _llm, _dir) = testutil::core(
            vec![
                ask("q1", None),
                ScriptedLlm::text(PASS),
                bash("c1", "echo a > a.txt && git add -A && git commit -qm a"),
                ScriptedLlm::text("Done"),
                held("r1"),
                ScriptedLlm::text("Reported."),
                ScriptedLlm::text("Go"),
                held("r2"),
                ScriptedLlm::text("Reported."),
            ],
            200_000,
        );
        let bot = new_bot(&core);
        let (repo, t) = project_task(&core, &bot);
        let main = repo.path();
        // The end-of-turn report replaces the card the `report` made.
        let open = || reports::list(&core, Some(bot.id), 0).unwrap();
        eventually(|| open().first().is_some_and(|e| e.kind == "report")).await;
        let open = open();
        assert_eq!(open.len(), 1);
        let ids: Vec<&str> = open[0]
            .body
            .decisions
            .iter()
            .map(|d| d.id.as_str())
            .collect();
        assert_eq!(ids, [reports::HOLD_ID, "db"]);
        assert_eq!(get(&core, t.id).unwrap().merge_state, "held");

        answer(&core, bot.id, "sqlite");
        eventually(|| {
            status_is(&core, t.id, "done") && get(&core, t.id).unwrap().merge_state == "merged"
        })
        .await;
        assert_eq!(git(main, &["log", "--format=%s", "main"]), "a\ninit");
        let told = texts(&core, &t);
        assert!(
            told.contains("[speculation] Every answer")
                && told.contains("[hold_merge] The user approves"),
            "{told}"
        );
        assert!(refs(main).is_empty());
    }
}
