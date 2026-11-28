//! OWNER: CoreBots. The bot's model roles: core's table and resolution (`crate::roles`, re-exported here) over a
//! bot's row, and the migrations of the tables the app keeps in `bots`.

use rusqlite::{Connection, OptionalExtension};

use crate::bots::Bot;
use ioti_core::Core;
use ioti_router::Effort;

pub use ioti_core::roles::*;

/// The global setting roles lived in before they became per bot; migrated into every bot at startup.
pub const LEGACY_KEY: &str = "model_roles";

/// `role` of `bot`.
pub fn for_bot(bot: &Bot, role: &str) -> anyhow::Result<Resolved> {
    resolve_in(&bot.model_roles, role, &bot.model, bot.effort)
}

/// Model and effort for one of the bot's internal background calls: the role's if its model is in the
/// catalog, else `fallback` with no effort.
pub fn model_for(
    core: &Core,
    bot: &Bot,
    role: &str,
    fallback: &ioti_router::Model,
) -> (ioti_router::Model, Option<Effort>) {
    model_in(
        core,
        &bot.model_roles,
        &bot.model,
        bot.effort,
        role,
        fallback,
    )
}

/// One-time move of the global setting into every bot that has no table yet (`model_roles IS NULL`),
/// then the setting is deleted. The global `default` model is not copied: the bot's own model was its
/// default role then, and an unset `default` model still falls back to it. Roles that inherited the global default model get it written in, so they keep resolving
/// to the same model.
pub(crate) fn migrate_legacy(conn: &Connection) -> anyhow::Result<()> {
    let Some(json) = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            [LEGACY_KEY],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    else {
        return Ok(());
    };
    let mut global: Roles = serde_json::from_str(&json).unwrap_or_else(|e| {
        tracing::warn!("setting {LEGACY_KEY} is invalid, dropped: {e}");
        Roles::new()
    });
    let global_default = global.get_mut(DEFAULT).and_then(|d| d.model.take());
    let bots: Vec<(i64, String)> = {
        let mut st = conn.prepare("SELECT id, model FROM bots WHERE model_roles IS NULL")?;
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?
    };
    for (id, bot_model) in bots {
        let mut roles = global.clone();
        if let Some(gm) = global_default.as_ref().filter(|gm| **gm != bot_model) {
            for b in ["slow", SMOL, "image"] {
                roles.entry(b.to_string()).or_default();
            }
            for (name, spec) in roles.iter_mut() {
                if name != DEFAULT && spec.model.is_none() {
                    spec.model = Some(gm.clone());
                }
            }
        }
        conn.execute(
            "UPDATE bots SET model_roles = ?2 WHERE id = ?1",
            rusqlite::params![id, serde_json::to_string(&roles)?],
        )?;
    }
    conn.execute("DELETE FROM settings WHERE key = ?1", [LEGACY_KEY])?;
    Ok(())
}

/// The bot's own effort leaves the `default` role, which becomes the sub-agents' only: the role's effort was
/// both the conversation's and the sub-agents', so it is copied into the new `bots.effort` and both stay as they
/// were. Runs once, when it adds the column (a new database has it from its `CREATE`).
pub(crate) fn migrate_own_effort(conn: &Connection) -> anyhow::Result<()> {
    if ioti_core::db::has_column(conn, "bots", "effort")? {
        return Ok(());
    }
    conn.execute_batch("ALTER TABLE bots ADD COLUMN effort TEXT")?;
    let bots: Vec<(i64, Option<String>)> = {
        let mut st = conn.prepare("SELECT id, model_roles FROM bots")?;
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?
    };
    for (id, json) in bots {
        if let Some(e) = decode(json.as_deref()).get(DEFAULT).and_then(|s| s.effort) {
            conn.execute(
                "UPDATE bots SET effort = ?2 WHERE id = ?1",
                rusqlite::params![id, e.as_str()],
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(model: Option<&str>, effort: Option<Effort>) -> RoleSpec {
        RoleSpec {
            model: model.map(String::from),
            effort,
        }
    }

    #[test]
    fn migrates_the_global_setting_into_each_bot() {
        let db = crate::testutil::db_in_memory().unwrap();
        db.with(|c| {
            c.execute_batch(
                r#"INSERT INTO bots(name, model, created_at) VALUES ('same', 'a/opus', 0), ('other', 'a/sonnet', 0);
                   INSERT INTO settings(key, value) VALUES ('model_roles',
                     '{"default":{"model":"a/opus","effort":"medium"},"slow":{"effort":"low"},"smol":{"model":"a/mini"}}');"#,
            )?;
            migrate_legacy(c)?;
            // Idempotent once the setting is gone.
            migrate_legacy(c)?;
            let rows: Vec<(String, String)> = c
                .prepare("SELECT name, model_roles FROM bots ORDER BY id")?
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?;
            let roles = |i: usize| decode(Some(&rows[i].1));
            let same = roles(0);
            assert_eq!(same[DEFAULT], spec(None, Some(Effort::Medium)));
            assert_eq!(resolve_in(&same, "slow", "a/opus", None).unwrap().model, "a/opus");
            assert!(!same.contains_key("image"));
            // A bot on another model keeps the global default model for roles that inherited it.
            let other = roles(1);
            assert_eq!(other["slow"], spec(Some("a/opus"), Some(Effort::Low)));
            assert_eq!(other["smol"], spec(Some("a/mini"), None));
            assert_eq!(other["image"], spec(Some("a/opus"), None));
            assert_eq!(resolve_in(&other, DEFAULT, "a/sonnet", None).unwrap().model, "a/sonnet");
            let left: i64 = c.query_row(
                "SELECT COUNT(*) FROM settings WHERE key = 'model_roles'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(left, 0);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn own_effort_is_copied_out_of_the_default_role_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ioti.db");
        let rows = |db: &ioti_core::Db, effort: &str| {
            db.with(|c| {
                Ok(c.prepare(&format!(
                    "SELECT model, {effort}, model_roles FROM bots ORDER BY id"
                ))?
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?)
            })
            .unwrap()
        };
        let before = {
            let db = crate::testutil::db(&path).unwrap();
            db.with(|c| {
                // A database from before `bots.effort`.
                c.execute_batch(
                    r#"ALTER TABLE bots DROP COLUMN effort;
                       INSERT INTO bots(name, model, created_at, model_roles) VALUES
                         ('high', 'a/opus', 0, '{"default":{"effort":"high"},"smol":{"model":"a/mini","effort":"low"}}'),
                         ('none', 'a/opus', 0, '{"slow":{"effort":"medium"}}'),
                         ('null', 'a/opus', 0, NULL);"#,
                )?;
                Ok(())
            })
            .unwrap();
            rows(&db, "NULL")
                .into_iter()
                .map(|(m, _, r)| {
                    let r = decode(r.as_deref());
                    // Before, the conversation ran on the bot's model with the default role's effort.
                    let own = Resolved {
                        model: m.clone(),
                        effort: r.get(DEFAULT).and_then(|s| s.effort),
                    };
                    let subs: Vec<_> = [DEFAULT, "slow", SMOL, JUDGE]
                        .map(|n| resolve_in(&r, n, &m, None).unwrap())
                        .into();
                    (own, subs)
                })
                .collect::<Vec<_>>()
        };
        let db = crate::testutil::db(&path).unwrap();
        let after = rows(&db, "effort");
        assert_eq!(after[0].1.as_deref(), Some("high"));
        assert_eq!(after[1].1, None);
        assert_eq!(after[2].1, None);
        for ((own, subs), (m, effort, r)) in before.iter().zip(&after) {
            let effort = effort.as_deref().and_then(parse_effort);
            assert_eq!(
                own,
                &Resolved {
                    model: m.clone(),
                    effort
                }
            );
            let r = decode(r.as_deref());
            let now: Vec<_> = [DEFAULT, "slow", SMOL, JUDGE]
                .map(|n| resolve_in(&r, n, m, effort).unwrap())
                .into();
            assert_eq!(subs, &now);
        }
        // Once: a later start keeps an effort set since.
        db.with(|c| Ok(c.execute_batch("UPDATE bots SET effort = 'low' WHERE name = 'high'")?))
            .unwrap();
        drop(db);
        let db = crate::testutil::db(&path).unwrap();
        assert_eq!(rows(&db, "effort")[0].1.as_deref(), Some("low"));
    }
}
