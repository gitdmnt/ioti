---
name: real-db-probe
description: "Measuring or tuning IOTI core behaviour (memory search, recall thresholds, sizes) on a copy of the real harness.db through a temporary ignored Rust test."
---

# Probing core code on a copy of the real DB

Use when a task asks you to measure something on real data ("実データで測る", choose a threshold by looking at recent messages, chars added per message) in the IOTI core. The core is no longer in my-harness: it is the sibling repository ioti-core (`/Users/naot/programs/ioti-core`, crates `core` = package `ioti-core`, `router` = `ioti-router`). From a my-harness task, clone it into the worktree's ignored `target/` (`git clone -q /Users/naot/programs/ioti-core target/ioti-core-x && cp -cR /Users/naot/programs/ioti-core/target target/ioti-core-x/target` for a fast build), work there, hand the result over as a patch outside the worktree, and delete the clone at the end.

To check a judge prompt (`judge.rs` questions) against a real model without the app's credentials: render it in the probe with `judge::render(&req)` into `.system`/`.user` files, then `claude -p --model haiku --system-prompt-file X.system --tools= < X.user` (the bots' `judge` role is haiku with low effort; run each case 3 times, it is noisy). Real cases come from `sqlite3 -readonly` on the live DB: `select body from events where thread_id=<t> and kind='message' and id between <a> and <b>` gives one `Message` JSON per line.

## Steps

1. Copy, never open the live DB:
   `mkdir -p /tmp/<task> && sqlite3 ~/Library/Application\ Support/net.udama.ioti/harness.db ".backup /tmp/<task>/harness.db"`
   Keep the backup consistent with `.backup`. A plain `cp` misses the WAL.
2. Add a temporary `#[cfg(test)] mod probe` at the end of the module under study with one `#[test] #[ignore] fn probe()`. Build the Core on the copy with the private constructor. Child modules see it:
   ```rust
   let rt = tokio::runtime::Runtime::new().unwrap();
   let core = Core::with_db(crate::db::Db::open(Path::new(&std::env::var("PROBE_DB").unwrap())).unwrap(),
       PathBuf::from(std::env::var("PROBE_DIR").unwrap()),
       Arc::new(router::ScriptedLlm::new(vec![])), Arc::new(router::Catalog::from_models(vec![])),
       Arc::new(router::AuthStore::in_memory()), rt.handle().clone());
   ```
   - The user's own messages are in `events` with `origin = 'human'` (the Discord ones are `'discord'`), in the bot's `thread_id` (`bots::get`). Parse `body` as `router::Message`.
   - The frozen prefix is `prefix::load(core, thread_id, None)`.
3. Run it with `PROBE_DB=/tmp/<task>/harness.db PROBE_DIR=/tmp/<task>/data cargo test -p ioti-core --lib <module>::probe -- --ignored --nocapture` inside the ioti-core clone. The package is `ioti-core` (formerly `harness-core`), not `core`.
4. To compare with an earlier measurement, also run the old logic in the probe (a copy of the old function) on the same copy. The data moves between copies, so compare against the old logic rerun, not only the old numbers.
5. For a sweep over constants, write a script that rewrites the constant with `sed` from a backup of the source, runs the probe, greps the summary lines and restores the backup at the end.
6. Remove the probe module before committing. Delete the copy, the scripts and the outputs: `/tmp/<task>` and any scratch dir in the worktree.

## Pitfalls

- Long `cargo` runs get cut when the app restarts. macOS has no `setsid`, so detach with
  `nohup python3 -c 'import os,subprocess; os.setsid(); subprocess.run(["bash","script.sh"])' >/dev/null 2>&1 &`
  and have the script write to a log file you read afterwards.
- Tool output over about 4 KB is truncated, and `read` refuses paths outside the worktree. Write the probe output to a hidden dir inside the worktree (for example `.probe/`), read it with `read` in ranges, and delete it at the end.
- Memories created after a message were not there when it was sent. Mark them (`created_at > event created_at`) when you judge relevance by eye.
- bm25 idf is computed over the whole `memories_fts` table, all bots together. Unit tests with a few memories make every word common, so any score threshold kills everything. In tests, insert about 1000 filler memories of no scope (`bot_id` and `project_id` both NULL) with one recursive-CTE INSERT, about as long as the test's long memories.
- Report the numbers side by side with the earlier ones, together with kept and dropped examples (id, title, score) and the misses on both sides.
