//! OWNER: Skills. Curation (design-skills 8, SK-C1 and SK-C2). The part without an LLM (8.2, 8.4) counts for
//! every skill the "days it could have been used" (local days on which a task ran in its scope) since it was last
//! read, marks it stale at 20 such days and puts it away at 40. The global and per-bot skills go to
//! `skills-stash/<skill id>/` and come back from `origin_dir`. External (N5), repository (N4) and bundled skills
//! are only marked stale ("soon put away", "unused"), never moved. Nothing is ever deleted here (K9).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use anyhow::ensure;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::skills::{self, Kind, PASS, Scope, Skill, stash_target};

use ioti_core::{Core, now_ms};

/// Settings: opportunity days unused before a skill is marked stale, and before it is put away (8.2).
pub const STALE_DAYS_KEY: &str = "skills_stale_days";
pub const ARCHIVE_DAYS_KEY: &str = "skills_archive_days";
pub const STALE_DAYS_DEFAULT: i64 = 20;
pub const ARCHIVE_DAYS_DEFAULT: i64 = 40;
/// Setting: `Status`, when curation first looked and last ran, and what the last pass did.
pub const STATUS_KEY: &str = "skills_curation";
/// An idle pass runs at most this often (8.1).
pub const INTERVAL_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// What a pass did (or, dry, would do) to one skill.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Change {
    pub skill_id: i64,
    pub name: String,
    pub kind: Kind,
    /// stale | archived
    pub action: String,
    /// Opportunity days since the skill was last read (or found, or restored).
    pub days: i64,
    /// archived: unused | project_removed (`skills.archive_reason` `scope_removed`)
    pub reason: Option<String>,
    /// archived: where the directory went (dry: would go).
    pub to: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Failed {
    pub skill_id: i64,
    pub name: String,
    pub error: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Report {
    pub at: i64,
    pub dry_run: bool,
    pub changes: Vec<Change>,
    pub failed: Vec<Failed>,
}

/// Kept in `STATUS_KEY`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Status {
    /// The first time curation looked. Days before it are not counted, so installing it does not put away
    /// every old skill at once (8.1, as Hermes does).
    pub first_at: Option<i64>,
    pub last_at: Option<i64>,
    /// The last pass that was not a dry run.
    pub last: Option<Report>,
}

pub fn status(core: &Core) -> anyhow::Result<Status> {
    Ok(core.db.setting(STATUS_KEY)?.unwrap_or_default())
}

/// (stale, archive) opportunity days from the settings; archive is never below stale.
pub fn thresholds(core: &Core) -> anyhow::Result<(i64, i64)> {
    let stale = core
        .db
        .setting(STALE_DAYS_KEY)?
        .unwrap_or(STALE_DAYS_DEFAULT)
        .max(1);
    let archive = core
        .db
        .setting(ARCHIVE_DAYS_KEY)?
        .unwrap_or(ARCHIVE_DAYS_DEFAULT)
        .max(stale);
    Ok((stale, archive))
}

/// Opportunity days of every present, loadable, not archived skill (the settings list shows "N days left").
pub fn idle_days(core: &Core) -> anyhow::Result<HashMap<i64, i64>> {
    let first_at = status(core)?.first_at;
    let skills = core.db.with(|c| skills::list(c))?;
    core.db.with(|c| days_of(c, &skills, first_at))
}

fn days_of(
    c: &Connection,
    skills: &[Skill],
    first_at: Option<i64>,
) -> anyhow::Result<HashMap<i64, i64>> {
    let activity = Activity::load(c, skills, first_at)?;
    let mut out = HashMap::new();
    for s in skills.iter().filter(|s| counted(s)) {
        out.insert(s.id, activity.since(c, s, first_at)?);
    }
    Ok(out)
}

/// A skill the clock runs for: on disk, loadable, not put away.
fn counted(s: &Skill) -> bool {
    s.state != "archived" && s.missing_at.is_none() && s.problem.is_none()
}

/// The local days on which a task made a request, with the task's bot and project.
struct Activity(Vec<(String, i64, Option<i64>)>);

impl Activity {
    fn load(c: &Connection, skills: &[Skill], first_at: Option<i64>) -> anyhow::Result<Self> {
        let since = skills
            .iter()
            .filter(|s| counted(s))
            .map(|s| start(s, first_at))
            .min()
            .unwrap_or(i64::MAX);
        let mut st = c.prepare(
            "SELECT date(r.ts / 1000, 'unixepoch', 'localtime') AS d, t.bot_id, t.project_id
             FROM requests r JOIN tasks t ON t.thread_id = r.thread_id
             WHERE r.ts > ?1 GROUP BY d, t.bot_id, t.project_id",
        )?;
        let rows = st
            .query_map([since], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Self(rows))
    }

    /// Days after the day the clock of `s` started on which a task ran where `s` is seen (8.2: a bot's own skill
    /// counts that bot's tasks, a project's its tasks, a global one every task).
    fn since(&self, c: &Connection, s: &Skill, first_at: Option<i64>) -> anyhow::Result<i64> {
        let from: String = c.query_row(
            "SELECT date(?1 / 1000, 'unixepoch', 'localtime')",
            [start(s, first_at)],
            |r| r.get(0),
        )?;
        let scope = s.scope();
        let mut days: Vec<&str> = self
            .0
            .iter()
            .filter(|(d, bot, project)| {
                *d > from
                    && match scope {
                        Scope::All => true,
                        Scope::Bot(id) => *bot == id,
                        Scope::Project(id) => *project == Some(id),
                    }
            })
            .map(|(d, _, _)| d.as_str())
            .collect();
        days.sort_unstable();
        days.dedup();
        Ok(days.len() as i64)
    }
}

/// When the clock of `s` started: its last read, else when it was found (`restore` counts as found again, 8.4).
fn start(s: &Skill, first_at: Option<i64>) -> i64 {
    [Some(s.created_at), s.last_read_at, first_at]
        .into_iter()
        .flatten()
        .max()
        .unwrap_or(s.created_at)
}

/// Puts a put-away skill back where it was (`skills::restore`); its clock starts again from now (8.4), so it
/// counts as found now.
pub fn restore(core: &Core, id: i64) -> anyhow::Result<Skill> {
    let s = skills::restore(core, id)?;
    core.db.with(|c| {
        c.execute(
            "UPDATE skills SET created_at = ?2 WHERE id = ?1",
            params![id, now_ms()],
        )?;
        Ok(())
    })?;
    Ok(core.db.with(|c| skills::get(c, id))?.unwrap_or(s))
}

/// Whether the skill may be moved away: the global and per-bot ones, unless locked (7.4: the lock is exactly
/// this), pinned, disabled (a switched-off skill is not read, which says nothing about its use, 8.4) or a link.
fn movable(s: &Skill) -> bool {
    matches!(s.kind, Kind::Bot | Kind::Shared)
        && !s.locked
        && !s.pinned
        && !s.disabled
        && !is_link(Path::new(&s.dir))
}

fn is_link(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink())
}

/// A pass now (the button). `dry_run` only says what would happen.
pub fn run(core: &Core, dry_run: bool) -> anyhow::Result<Report> {
    run_at(core, now_ms(), dry_run)
}

/// Whether an idle pass is due: never ran, or the last one was `INTERVAL_MS` ago.
pub fn due(core: &Core, now: i64) -> anyhow::Result<bool> {
    Ok(status(core)?.last_at.is_none_or(|l| now - l >= INTERVAL_MS))
}

/// The idle pass (in a bot's serial slot, `app.rs`). The very first one only starts the clock (8.1).
pub fn idle(core: &Core, now: i64) -> anyhow::Result<Option<Report>> {
    let st = status(core)?;
    if st.first_at.is_none() {
        core.db.set_setting(
            STATUS_KEY,
            &Status {
                first_at: Some(now),
                last_at: Some(now),
                last: None,
            },
        )?;
        return Ok(None);
    }
    run_at(core, now, false).map(Some)
}

pub fn run_at(core: &Core, now: i64, dry_run: bool) -> anyhow::Result<Report> {
    let _pass = PASS.lock().unwrap_or_else(|e| e.into_inner());
    skills::sync(core)?;
    let mut st = status(core)?;
    let first_at = Some(st.first_at.unwrap_or(now));
    let (stale_days, archive_days) = thresholds(core)?;
    let all = core.db.with(|c| skills::list(c))?;
    let days = core.db.with(|c| days_of(c, &all, first_at))?;
    let mut report = Report {
        at: now,
        dry_run,
        ..Report::default()
    };
    for s in all.iter().filter(|s| counted(s) && !s.pinned) {
        let n = days[&s.id];
        let change = |action: &str, reason: Option<&str>, to: Option<String>| Change {
            skill_id: s.id,
            name: s.name.clone(),
            kind: s.kind,
            action: action.into(),
            days: n,
            reason: reason.map(Into::into),
            to,
        };
        if n >= archive_days && movable(s) {
            let to = stash_target(&core.data_dir, s, now)?;
            if !dry_run && let Err(e) = archive(core, s, "unused", &to) {
                report.failed.push(Failed {
                    skill_id: s.id,
                    name: s.name.clone(),
                    error: format!("{e:#}"),
                });
                continue;
            }
            report.changes.push(change(
                "archived",
                Some("unused"),
                Some(to.to_string_lossy().into_owned()),
            ));
        } else if n >= stale_days && s.state == "active" {
            if !dry_run {
                mark_stale(core, s)?;
            }
            report.changes.push(change("stale", None, None));
        }
    }
    if !dry_run {
        st.first_at = first_at;
        st.last_at = Some(now);
        st.last = Some(report.clone());
        core.db.set_setting(STATUS_KEY, &st)?;
    }
    Ok(report)
}

/// Stale stays in the list (8.4: the settings list shows it coming).
fn mark_stale(core: &Core, s: &Skill) -> anyhow::Result<()> {
    core.db.with(|c| {
        c.execute(
            "UPDATE skills SET state = 'stale' WHERE id = ?1 AND state = 'active'",
            [s.id],
        )?;
        Ok(())
    })
}

/// Moves the directory as it is to `to` (8.4): the row first, then the rename, and the row goes back if the
/// rename fails. The row's `dir` follows the directory; `origin_dir` keeps where it was.
// ponytail: rename only. The stash shares the data directory's volume with every skill moved here (links are
// not moved), so the copy-and-verify path for another volume is not written.
fn archive(core: &Core, s: &Skill, reason: &str, to: &Path) -> anyhow::Result<()> {
    let from = PathBuf::from(&s.dir);
    ensure!(
        !is_link(&from),
        "`{}` is a link; links are not moved",
        s.name
    );
    ensure!(from.is_dir(), "{} is not there", from.display());
    std::fs::create_dir_all(to.parent().expect("a stash path has a parent"))?;
    core.db.with(|c| {
        let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE skills SET state = 'archived', archived_at = ?2, archive_reason = ?3, origin_dir = dir,
               stash_dir = ?4, dir = ?4
             WHERE id = ?1 AND state != 'archived'",
            params![s.id, now_ms(), reason, to.to_string_lossy()],
        )?;
        std::fs::rename(&from, to)?;
        if let Err(e) = tx.commit() {
            let _ = std::fs::rename(to, &from);
            return Err(e.into());
        }
        Ok(())
    })
}

/// Restores every skill the last pass put away that is still put away. Returns the names it could not restore,
/// with why.
pub fn restore_last(core: &Core) -> anyhow::Result<Vec<Failed>> {
    let Some(last) = status(core)?.last else {
        return Ok(vec![]);
    };
    let mut failed = Vec::new();
    for c in last.changes.iter().filter(|c| c.action == "archived") {
        let still = core
            .db
            .with(|db| skills::get(db, c.skill_id))?
            .is_some_and(|s| s.state == "archived");
        if !still {
            continue;
        }
        if let Err(e) = restore(core, c.skill_id) {
            failed.push(Failed {
                skill_id: c.skill_id,
                name: c.name.clone(),
                error: format!("{e:#}"),
            });
        }
    }
    Ok(failed)
}

#[cfg(test)]
mod tests;
