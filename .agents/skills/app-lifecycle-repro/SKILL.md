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
- On SIGINT the tauri CLI (with a beforeDevCommand) kills the beforeDev process tree and exits 130 at once; it
  neither kills nor waits for the app. So an app slow in `RunEvent::Exit` does not hold up dev.ts: the reload
  returns, the new app starts and the old one keeps quitting beside it (PPID 1, still in the old group). The app's
  stderr is a pipe to the CLI, its stdout is inherited.
- A build under another identifier starts on its own data dir (see `data_home` in `src-tauri/src/lib.rs`) and its
  own WebKit data store (`own_webview_store` there): `~/Library/WebKit/ioti/WebsiteDataStore/<UUID>`, the UUID fixed
  by the identifier and printed at start (`webview data store ...` in the log). So a test instance never opens the
  user's localStorage under `~/Library/WebKit/ioti/WebsiteData`. Always pass an identifier other than
  `net.udama.ioti`: under that one the instance shares the user's harness.db and webview storage.
- An agent's `bash` finds `bun`, `cargo`, `node`, `npm`, `npx` first as shims in
  `~/Library/Caches/net.udama.ioti/build/bin` (hard links of the app binary). Each waits for a file-lock slot
  `build/<name>-lock.N` (limits in `build/limits.json`) and says nothing while it waits. `bun`, `bunx`, `node`,
  `npm` and `npx` share `build/node-lock.N`, so any of them can hold up another. So a bot's
  `bun run reload rust` that "hangs" may never have reached dev.ts. Before blaming the quit, check who holds
  the slot: `lsof -F pc ~/Library/Caches/net.udama.ioti/build/node-lock.1`. Then `sample <pid> 1` on the waiting
  process: `shim::slot_for` with `sleep` on the stack is a slot wait. Shims left over from an app that has quit
  (PPID 1, an older inode in `lsof -d txt`) keep their slot forever. To run your own test runner without the
  wait, call real bun by its path (`~/.bun/bin/bun`).
- Bun.serve in dev.ts closes a request after 10 s of idle by default. A stop that takes longer shows as a failed
  reload while the restart still goes on.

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
   A bot turn needs no API key: write `custom-models.json` in the test data dir
   (`[{"provider":"fake","id":"m","name":"m","api":"openai-completions","base_url":"http://127.0.0.1:<port>/v1","reasoning":false,"input":["text"],"cost":{"input":0,"output":0,"cache_read":0,"cache_write":0},"context_window":100000,"max_tokens":4000}]`),
   run a small `Bun.serve` that answers `POST /v1/chat/completions` with SSE `chat.completion.chunk` lines (a
   `tool_calls` delta for `bash` with `{"command":"sleep 300"}`, or text one chunk a second to stay mid-stream),
   and in `setup` call `bots::create` (model `fake/m`) and `bots::send_user_message` a few seconds after start.
   To see where a quit hangs, spawn a thread on the first quit signal that runs
   `/usr/bin/sample <own pid> 3 -file /tmp/...` after 8 s.
4. To reproduce the user's real runner, copy `scripts/dev.ts` to `/tmp`, change `PORT` (1423 is the user's) and add
   `cwd: <worktree>` to the `Bun.spawn` options. Put it in a `/tmp` package.json script, start it in its own group
   (`perl -e 'setpgrp(0,0); exec @ARGV' bun run m`), then act:
   Ctrl-C = `kill -INT -<group of bun run m>`, reload = `curl -X POST 127.0.0.1:<port>/rust`,
   crash = `kill -KILL <app pid>`.
5. Observe with `ps -axo pid,ppid,pgid,command | grep -E "t<task>|<worktree path>"` (never a looser filter: it
   shows the user's own app and vite) at +1 s and +5 s, and `lsof -nP -iTCP:<port> -sTCP:LISTEN`.
   Leftovers show PPID 1. Races need several trials (loop the script 3 to 4 times).
   For the user's terminal case run the runner under a pty instead of perl: `sleep 99999 | script -q /dev/null bun run m`.
   dev.ts then sits in a session of its own, which `dev_server` stop does not reach: first
   `kill -INT -<dev.ts group>`, wait until the copy's `PORT` is free, then stop the dev server.
   To keep off the user's vite, give the copy `--config` with `"beforeDevCommand":"bun run dev --port 1431","devUrl":"http://localhost:1431"`.
6. For a past incident, the macOS unified log shows when the user's app ended:
   `log show --start "<time>" --end "<time>" --style compact --predicate 'eventMessage CONTAINS "appDeath" OR eventMessage CONTAINS "Entering exit handler"'`.
   "Entering exit handler" means the process called `exit()` (not killed by a signal). The thread id of that line
   does not tell the main thread from others: tauri's normal exit also runs it off the main thread.
   Process start times come from `ps -o lstart` lines bots printed in harness.db events, or from `ps -o lstart` of
   the live runner (a dev.ts newer than the incident means the user started it again). `pmset -g log | grep
   "Display is turned"` tells whether the user was away. Crash reports are in `~/Library/Logs/DiagnosticReports/ioti-*.ips`.
7. Reading a crash report: the `.ips` file is one JSON header line and then JSON (`json.loads` of the rest);
   `threads[faultingThread].frames` with `usedImages[imageIndex].name`, plus `procLaunch`, `procStartAbsTime`,
   `procExitAbsTime` (ticks of 1/24 MHz) and the `ioti` image's `uuid` (which build it was). A SIGABRT whose main
   thread shows `objc_exception_rethrow` under `-[NSAppleEventManager dispatchRawAppleEvent:...]` and no Rust frame
   is a Rust panic that unwound through an AppKit callback, usually tauri's `panic!("Failed to setup app: {e}")` when
   the `setup` closure in `src-tauri/src/lib.rs` returned Err (setup runs inside the launch Apple Event). The panic
   text went only to the app's stderr (the user's terminal). `procLaunch` can be seconds or minutes before the first
   unified-log line of the pid; time the start from that line (`log show ... --predicate 'process == "ioti"'`).
   To confirm the mechanism, make setup fail in a test instance (hold the test harness.db with Python
   `sqlite3.connect(db, isolation_level=None).execute("BEGIN IMMEDIATE")` and sleep) and compare the new report.
8. To reproduce on the build of the incident: find the commit on main by its time (`git log --date=...`),
   `git archive <rev> | tar -x -C /tmp/<dir>`, `ln -s <worktree>/node_modules /tmp/<dir>/node_modules`, a dev.ts copy
   with that `cwd` and another `PORT`, started by `dev_server` with env `CARGO_TARGET_DIR=/tmp/<dir>-target` (never the
   main checkout's target) and another identifier. `tauri dev` waits for its `devUrl`, so keep a vite on 1431 running
   as a separate dev server and give the copy `"beforeDevCommand":"sleep 99999"`. A full build takes about 4 minutes.
   A cold start after a crash: start the dev server again by name. Run the same trial on the current build to show the fix.

## Clean up

Kill only what you started (by group), stop the test dev server, and delete the test data: the data dir
`~/Library/Application Support/net.udama.ioti.t<task>`, the `~/Library/Caches/` entry of the same identifier, and the
webview store `~/Library/WebKit/ioti/WebsiteDataStore/<UUID from the log, lowercase>` (never
`~/Library/WebKit/ioti/WebsiteData`, which is the user's), the `/tmp` copies (with any `/tmp` target), and the
`ioti-*.ips` crash reports your test instances added (by their time; keep the incident's). The dev server entry stays in the user's list until their app restarts.
The disk is often nearly full: if a build fails with "No space left on device", delete the worktree's
`target/debug/incremental` and rerun with `CARGO_INCREMENTAL=0`.
