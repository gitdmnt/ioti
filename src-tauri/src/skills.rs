//! OWNER: CoreSkills. The ioti app's side of the skills (design-skills): the review judgement after a task
//! (`judge`), the review numbers and the projects' switches (`settings`) and a task's worktree, beside core's
//! (`crate::skills`, re-exported here).

mod judge;
mod settings;

use std::path::PathBuf;

use rusqlite::{Connection, OptionalExtension};

pub use ioti_core::skills::*;
pub use judge::*;
pub use settings::*;

/// The worktree of the task whose conversation is `thread_id`, when it has one on disk.
pub fn thread_tree(conn: &Connection, thread_id: i64) -> anyhow::Result<Option<Tree>> {
    let found = conn
        .query_row(
            "SELECT t.project_id, p.path, t.worktree FROM tasks t JOIN projects p ON p.id = t.project_id
              WHERE t.thread_id = ?1 AND t.isolation = 'worktree' AND t.worktree IS NOT NULL",
            [thread_id],
            |r| {
                Ok(Tree {
                    project: r.get(0)?,
                    repo: PathBuf::from(r.get::<_, String>(1)?),
                    dir: PathBuf::from(r.get::<_, String>(2)?),
                })
            },
        )
        .optional()?;
    Ok(found.filter(|t| t.dir.join(".git").exists()))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use ioti_core::now_ms;

    use super::*;

    #[test]
    fn review_numbers_say_when_there_is_nothing_to_report_and_projects_have_a_switch() {
        let dir = tempfile::tempdir().unwrap();
        let core = crate::testutil::open(
            dir.path().to_path_buf(),
            Arc::new(ioti_router::ScriptedLlm::new([])),
            Arc::new(ioti_router::Catalog::from_models(vec![])),
        )
        .unwrap();
        let s = review_stats(&core, 30).unwrap();
        assert_eq!((s.reviews, s.cost_usd), (None, None));
        core.db
            .with(|c| {
                c.execute_batch(&format!(
                    "INSERT INTO bots(id, name, model, created_at) VALUES (1, 'A', 'test/m', 0);
                     INSERT INTO threads(id, bot_id, created_at) VALUES (701, 1, 0);
                     INSERT INTO tasks(id, bot_id, thread_id, title, model, status, created_at, updated_at)
                       VALUES (701, 1, 701, 't', 'test/m', 'done', 0, 0);
                     INSERT INTO requests(ts, thread_id, thread_kind, provider, model, api, stop_reason, duration_ms,
                       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_input, cost_output,
                       cost_cache_read, cost_cache_write, cost_total, cost_no_cache, context_window)
                     VALUES ({0}, 7, 'skill', 'p', 'm', 'a', 'stop', 1, 0, 0, 0, 0, 0, 0, 0, 0, 0.25, 0.25, 1),
                            ({0}, 7, 'skill', 'p', 'm', 'a', 'stop', 1, 0, 0, 0, 0, 0, 0, 0, 0, 0.5, 0.5, 1);
                     UPDATE requests SET cost_known = 127;
                     INSERT INTO skill_reviews(ts, task_id, tool_calls, method, result) VALUES ({0}, 701, 9, 'fork', 'done');
                     INSERT INTO projects(id, name, path, default_branch, created_at) VALUES (1, 'web', '/r/web', 'main', 0);",
                    now_ms(),
                ))?;
                Ok(())
            })
            .unwrap();
        let s = review_stats(&core, 30).unwrap();
        assert_eq!((s.reviews, s.cost_usd), (Some(1), Some(0.75)));
        core.db
            .with(|c| {
                c.execute(
                    "UPDATE requests SET cost_known = 0 WHERE cost_total = 0.25",
                    [],
                )?;
                Ok(())
            })
            .unwrap();
        let s = review_stats(&core, 30).unwrap();
        assert_eq!(
            (s.cost_usd, s.cost_known_count, s.cost_unknown_count),
            (Some(0.5), 1, 1)
        );
        assert!(
            project_switches(&core).unwrap()[0].repo_autofix,
            "on by default"
        );
        set_repo_autofix(&core, 1, false).unwrap();
        assert!(!core.db.with(|c| repo_autofix(c, 1)).unwrap());
    }
}
