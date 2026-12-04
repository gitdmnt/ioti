---
name: app-lifecycle-repro
description: Reproducing IOTI (my-harness) quit, restart, crash or signal behaviour (what survives the app, what runs on exit) in an isolated test instance next to the user's running app, without `bun run reload` and without touching port 1421 or 1423.
---

# Reproducing app quit and restart behaviour

Use when a bug is about what happens when the app ends or restarts: child processes left behind, exit hooks that
do not run, state that does not match after a restart.

## Facts to start from

- The user runs `bun run dev:manual` in a terminal: `bun run` (terminal foreground group) -> `bun scripts/dev.ts`
  -> `bun run tauri dev --no-watch` in a new session (`detached: true`), whose group holds the tauri CLI and the app
  `target/debug/ioti`. `bun run reload rust` POSTs to dev.ts on 127.0.0.1:1423, which sends SIGINT to that group.
- Ctrl-C in the terminal reaches a child script of `bun run` twice: directly and forwarded by `bun run`.
  Any handler there must be idempotent.
- On SIGINT the tauri CLI (with a beforeDevCommand) kills the beforeDev process tree and exits 130; it does not
  kill the app. The app's stderr is a pipe to the CLI, its stdout is inherited.
- A build under another identifier starts on its own data dir (see `data_home` in `src-tauri/src/lib.rs`), but NOT
  on its own webview storage: an unbundled build keeps WebKit data per binary name, so every `target/debug/ioti`
  shares `~/Library/WebKit/ioti` (localStorage: appearance, task tray state, focus log) with the user's running app.
  Its writes there can make the user's app's localStorage writes fail with `database is locked` (517) until that app
  restarts. Keep test instances short, and check afterwards with
  `log show --last 1h --style compact --predicate 'process == "com.apple.WebKit.Networking" AND eventMessage CONTAINS "SQLiteStorageArea::"'`.

## Steps

1. Run the test instance as a dev server (so `bash` does not kill it), from the task's worktree:
   `dev_server_start` with command
   `bun run tauri dev --no-watch --config '{"identifier":"net.udama.ioti.t<task>","build":{"beforeDevCommand":"sleep 99999"}}'`.
   It builds into the worktree's target and loads the UI from the user's vite on 1421 (read-only use).
   The first build takes about a minute; wait for the app line in the log.
2. Seed its data: stop it once, then write rows into
   `~/Library/Application Support/net.udama.ioti.t<task>/harness.db` with `sqlite3` (for example a `projects` row
   pointing at the worktree and `dev_servers` rows on free ports).
3. Things that need a UI click or a tool call: add a temporary env-gated line in `setup` of `src-tauri/src/lib.rs`
   (for example start every configured dev server when `T<task>` is set), plus `tracing::warn!` lines on the paths in
   question (`RunEvent::Exit`, the second-signal exit). Remove them before committing (`git diff` must not show them).
4. To reproduce the user's real runner, copy `scripts/dev.ts` to `/tmp`, change `PORT` (1423 is the user's) and add
   `cwd: <worktree>` to the `Bun.spawn` options. Put it in a `/tmp` package.json script, start it in its own group
   (`perl -e 'setpgrp(0,0); exec @ARGV' bun run m`), then act:
   Ctrl-C = `kill -INT -<group of bun run m>`, reload = `curl -X POST 127.0.0.1:<port>/rust`,
   crash = `kill -KILL <app pid>`.
5. Observe with `ps -axo pid,ppid,pgid,command` at +1 s and +5 s, and `lsof -nP -iTCP:<port> -sTCP:LISTEN`.
   Leftovers show PPID 1. Races need several trials (loop the script 3 to 4 times).
6. For a past incident, the macOS unified log shows when the user's app ended:
   `log show --start "<time>" --end "<time>" --style compact --predicate 'eventMessage CONTAINS "appDeath" OR eventMessage CONTAINS "Entering exit handler"'`.
   "Entering exit handler" means the process called `exit()` (not killed by a signal). The thread id of that line
   does not tell the main thread from others: tauri's normal exit also runs it off the main thread.
   Process start times come from `ps -o lstart` lines bots printed in harness.db events.

## Clean up

Kill only what you started (by group), stop the test dev server, and delete the test data dir
(`~/Library/Application Support/net.udama.ioti.t<task>` and the `~/Library/Caches/` entry of the same identifier;
never `~/Library/WebKit/ioti`, which is the user's) and the `/tmp` copies. The dev server entry stays in the user's list until their app restarts.
The disk is often nearly full: if a build fails with "No space left on device", delete the worktree's
`target/debug/incremental` and rerun with `CARGO_INCREMENTAL=0`.
