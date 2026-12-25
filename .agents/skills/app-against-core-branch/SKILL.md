---
name: app-against-core-branch
description: "Building and testing my-harness (src-tauri) against a new ioti-core rev, pushed or on an unmerged branch: bumping the rev, following new struct fields, checking golden tool hashes, the real-DB migration test and the two-repo merge order."
---

# Checking the app against an ioti-core branch

Use this when a my-harness task follows an ioti-core change that is not yet on ioti-core's main (moved modules, a new `Core::open`, renamed paths). First look at how the workspace `Cargo.toml` takes ioti-core (`grep -n ioti Cargo.toml`): by a git `rev` from GitHub (the current form, below), or by path from `../ioti-core` (the older form: see "Path form" at the end).

## Steps

1. Pin the core commit and let cargo fetch it from the local ioti-core, since an unmerged commit is not on GitHub:
   ```
   sed -i '' 's/<old rev>/<full core commit>/g' Cargo.toml Cargo.lock   # check the core's own Cargo files did not change: git -C ~/programs/ioti-core diff --stat <old rev> <commit> -- '*Cargo.toml' Cargo.lock
   mkdir -p /tmp/<t> dist && touch dist/index.html   # tauri's build script needs it; dist/ is ignored
   export CARGO_TARGET_DIR=/tmp/<t>/target   # keep the shared target clean
   export CARGO_NET_GIT_FETCH_WITH_CLI=true GIT_CONFIG_COUNT=1 \
     GIT_CONFIG_KEY_0=url.$HOME/programs/ioti-core.insteadOf GIT_CONFIG_VALUE_0=https://github.com/gitdmnt/ioti-core
   ```
   Put the exports in `/tmp/<t>/env.sh` and source it in every `bash` call. The committed files then name GitHub and the real rev, so the branch builds elsewhere only once ioti-core's main has that commit **and is pushed**: say so in the report.
   When the commit is already on GitHub (`git -C ~/programs/ioti-core ls-remote origin | grep <commit>`), skip the `insteadOf` exports and the merge-order hold. A task worktree has its own `target/` (a copy-on-write clone), so you can leave `CARGO_TARGET_DIR` unset there. Only the main checkout's `target` must never be used.
   For a commit on GitHub's main, change only the short rev in `Cargo.toml` and run `cargo update -p ioti-core -p ioti-router -p ioti-discord -p ioti-platform`: it rewrites the lock's full hashes and adds the core's new dependencies, which a `sed` on `Cargo.lock` misses. When ioti-core's main moves again during the task, repeat this with the newer rev and run the golden step again.
   `bun test` and `bun run build` go through a shim that holds one slot for every bun, bunx, node, npm and npx on the machine together, so a hung `bun run reload` of another task can block them for an hour. Run them in the background with `nohup ... > /tmp/<t>/log &` and poll the log; `lsof -t ~/Library/Caches/net.udama.ioti/build/node-lock.1` shows who holds the slot. Never kill it.
2. From `src-tauri/`: `cargo check --tests`, `cargo test --lib`, `cargo clippy --all-targets`. Warnings from the workspace manifest show up too (for example "unused workspace dependency"). Fix them: src-tauri can take `serde.workspace = true`.
   Call cargo as plain `nice -n 19 cargo ...` (the IOTI shim must be first in `type -a cargo`; no absolute path, no `-j`, no `cargo build --all-targets`: the user's Mac gets slow). Run cargo and bun one at a time, save each output to a file and read the file instead of rerunning a build to see its output another way, and run clippy and the full `cargo test` once each at the end.
   A new field on a struct the app builds (`ToolCx`, `TurnSetup`): `cargo check --tests --message-format=short 2>&1 | grep -oE 'src-tauri/[^:]+:[0-9]+' | sort -u` lists every place at once. Give `ToolCx` the field's empty value everywhere, including the skill-review wrapper in `skills_review/files.rs` (it must stay confined to the skill directory).
   The core's history between two revs is in cargo's git db: `cd ~/.cargo/git/db/ioti-core-*/ && git log --oneline <old>..<new> && git diff <old> <new> -- core/src`.
3. Real DB migration: make a copy with `sqlite3 'file:<data dir>/harness.db?mode=ro' "VACUUM INTO '/tmp/<t>/copy.db'"` (about 600 MB, takes a few seconds). Then run `HARNESS_DB_COPY=/tmp/<t>/copy.db cargo test --lib -- --ignored real_copy`. On a copy of the current shape, `migrates_a_real_copy` also checks that two starts change neither the tables nor the row counts.
4. Patches from an earlier task: if main has not moved since they were made, `git am 0001-*.patch 0002-*.patch` applies them as they are. To check a bundle against them: `git fetch <bundle>`, then `git diff --stat FETCH_HEAD <your head>` should be empty.
5. Clean up: `rm -rf /tmp/<t> dist`.

## Pitfalls

- Flaky tests: many tests moved from core wait for one state change (`eventually(status == "done")`, `unread == 1`) and then check something the code writes a moment later (`record_turn` after `set_status`, the notification after the unread count). In a normal run they fail about once in 50. Fix the test by waiting for the thing it checks, never the code. To reproduce, run the test binary `$CARGO_TARGET_DIR/debug/build/my-harness/*/out/app_lib-*` (filter by module name) 8 times in parallel, several rounds. With the full suite 4 at a time, more timing tests fail. Those failures come only from the load, so leave them.
- Golden hash files (`src-tauri/src/testdata/*_golden.json`): regenerate with `U1_GOLDEN_WRITE=1 S2_GOLDEN_WRITE=1 cargo test --lib`. That run fails after it has written the files, so it is not a pass. Then run `cargo test --lib` again with no env vars; that run is the real check. There are three: `u1_golden.json` and `s2_tools_golden.json` (bots.rs) and `s2_task_tools_golden.json` (`tasks::tests::a_tasks_tools_are_those_of_before_the_registry`, which a `golden` filter misses).
  - Before you accept new hashes, find which tool changed: list each case's tool names next to its hash (`python3 -c` over the JSON), see which sets changed and which kept their hash, and the tool in every changed set and no kept one is the cause. Then find its description change in the core diff (`git diff <old> <new> -- core/src | grep -n '^[+-]\s*description'`; `read`, `grep` and others keep theirs in long string constants, so also grep for a sentence). Report the commit as the reason.
  - The `system` hashes in `u1_golden.json` are of texts with the temporary data dir in them: they change on every run and the test does not compare them. Put the old values back so the diff shows only the real changes.
- A core change that adds a tool or tool group (`register_base`): the app follows in `ORCHESTRATION` in the tests of `src-tauri/src/bots.rs` (one name per group, not per action), both golden files (the S2 one is written by `a_conversations_tools_are_those_of_before_the_registry`, which a `golden` filter misses: also run `S2_GOLDEN_WRITE=1 cargo test --workspace tools_are_those`), `GROUPS` in `src/toolCall.ts`, the `toolsAlways` line in `src/i18n/ja.ts` and `en.ts`, and any role-prompt sentence in `bots.rs` that lists where `<system-input>` comes from.
- `clippy --fix` on a test can write `let _: () = assert_eq!(..)`. Rewrite that by hand. Check every file you touch with `rustfmt --edition 2024 --check <file>`, and do not run a whole-crate fmt.
- A test that takes a file lock, drops it and takes it again in the same directory (`shim::tests`) can fail under the full parallel `cargo test` but pass alone: a child another test forks can keep the dropped lock until it execs. Give each round its own directory.
- Merge order: my-harness on the new core does not build against ioti-core's old main, and the other way round. Hold the my-harness merge (`hold_merge`). In the report, say that ioti-core's main is fast-forwarded first (`git -C ~/programs/ioti-core merge-base --is-ancestor main <branch>` shows whether `--ff-only` works), and that this branch goes in right after.

## Path form

When `Cargo.toml` takes ioti-core by path from `../ioti-core` (the sibling of the worktree, normally missing in a task worktree): `git -C ~/programs/ioti-core worktree add --detach /tmp/<t>/ioti-core <core branch>` and `ln -s /tmp/<t>/ioti-core ../ioti-core` instead of step 1 (with main as the target, `ln -s ~/programs/ioti-core ../ioti-core` is enough). Clean up with `rm ../ioti-core` and `git -C ~/programs/ioti-core worktree remove --force /tmp/<t>/ioti-core && git -C ~/programs/ioti-core worktree prune`.
