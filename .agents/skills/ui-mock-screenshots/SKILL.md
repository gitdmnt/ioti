---
name: ui-mock-screenshots
description: "Taking light and dark screenshots of a my-harness (IOTI) screen in a headless browser with a mocked Tauri invoke, when a task changed the UI and must show it without running the app."
---

## When to use

A task changed something under `src/` (a view, a label) and its acceptance asks for screenshots in light and dark, taken headless, without reloading or running the real app.

## Steps

1. Build first: `bun run build` in the worktree. The shots are taken from `dist/`.
2. Write the script in a temporary directory outside the repository (`mktemp -d /tmp/<name>.XXXX`). Import Playwright from the copy that is already on the machine: `import { chromium } from "/tmp/mh-shots/node_modules/playwright-core"`. If `/tmp/mh-shots` is gone, make a directory with `bun add playwright-core` instead. The browser is `~/Library/Caches/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-mac-arm64/chrome-headless-shell` (check which version directory exists).
3. Serve `dist/` with `Bun.serve({ port: 0, fetch })` that returns `Bun.file(join(dist, path === "/" ? "index.html" : path))`.
4. For each of `light` and `dark`: `chromium.launchPersistentContext(mkdtempSync("/tmp/<name>-profile-"), { executablePath, headless: true, args: ["--use-mock-keychain", "--password-store=basic"], viewport, colorScheme, locale: "ja-JP" })`. Remove the profile directory after `ctx.close()`.
5. Mock the IPC with `ctx.addInitScript`: set `window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} }` and `window.__TAURI_INTERNALS__ = { transformCallback: () => ++n, unregisterCallback() {}, async invoke(cmd, args) { ... } }`. `plugin:event|listen` returns a number. `bots_list` needs at least one bot or the app shows little. Return the data of the commands the screen under test calls (look them up in `src/api.ts`); for the rest, `[]` for list-like commands and `null` otherwise is enough.
6. Navigate by text: `.nav-item` with the label (Japanese with `locale: "ja-JP"`, e.g. `設定`), then the tab button. `waitForSelector` on text your mock data produces, then `page.screenshot({ path, fullPage: true })`. Log `page.on("pageerror")`.
7. Put the files under `~/Library/Caches/net.udama.ioti/shots/task-<id>/`, named `<screen>-light.png` and `<screen>-dark.png`.
8. Look at them. `read` shows neither images nor files outside the worktree: copy the PNGs into an untracked directory of the worktree, start `python3 -m http.server <port>` there detached, and open `http://localhost:<port>/<file>.png` with `web_fetch`. A plain `&` or `nohup` server dies (or hangs the call) when the `bash` call ends, because its process group is killed. macOS has no `setsid` command, so detach it with a double fork in Python (run in that directory):
   ```
   python3 -c "
   import os
   if os.fork()==0:
       os.setsid()
       if os.fork()==0:
           fd=os.open(os.devnull,os.O_RDWR); [os.dup2(fd,i) for i in (0,1,2)]
           os.execvp('python3',['python3','-m','http.server','<port>'])
       os._exit(0)
   "
   ``` Then check it with `curl -s -m 3 -o /dev/null -w "%{http_code}" http://localhost:<port>/<file>.png`. Afterwards run `pkill -f "http.server <port>"` and delete the copy.
9. Delete the script directory and any profile directory. `git status --short` must show nothing from this. Do NOT delete or retake the PNGs under `shots/task-<id>/` before `task_report` (or `report`) has been filed: a report whose Markdown image points at a missing or unreadable file is refused with a tool error, and the harness copies the images into the app's data folder only when the report is filed. Show them as `![説明](/absolute/path.png)`.

## Pitfalls

- The mock must match the shape in `src/api.ts` (a missing array field makes the view throw; the page error log says which).
- The `Bot` of `bots_list` needs every field of the interface, the string ones too (`title: ""`, `avatar: ""`, `avatar_subject: ""`, `role_prompt: ""`, `tools: []`, `model_roles: {}`, `status: "idle"`, `unread: 0`): without `avatar` the sidebar throws `Cannot read properties of undefined (reading 'startsWith')`, no `.nav-item` appears and the click times out.
- A settings sub-screen: click `.nav-item` `設定`, then the settings tab by its text (e.g. `スキル`), then the inner tab with `page.getByRole("tab", { name: "設定", exact: true })`.
- Settings > スキル (the list tab): mock `skills_list` (`SkillEntry[]`, every field incl. `overridden_by: []`; `state: "stale"` fills the band at the top, `state: "archived"` fills the `details` at the bottom), `skills_settings` (`{ external: [], lock_new_external: false, sizes: [], list_budget: 1000 }`), `skills_curation` (`{ stale_days, archive_days, status: { first_at: null, last_at: null, last: null } }`) and `skill_peek` (`{ text, files: [] }`). Open a row by clicking `.skill-item` and the archived list by clicking `details summary`; a 1200x1500 viewport holds both.
- A new setting (acceptance "the value is saved"): back `settings_get` and `settings_set` with one `store` object in the mock, and push each `settings_set` into `window.__sets`. Find a check box with `page.getByLabel("<its label>")`, shoot, click it, then log `isChecked()` and `page.evaluate(() => window.__sets)`: that shows the key and value the UI sends. Also check that the key is in `KEYS` of `src-tauri/src/commands/settings.rs`, which the mock does not check.
- When a write is to be checked (autosave, "when is it saved"): push every invoke that is not a read (filter out `*_get`, `*_list`, `stats_*`, `catalog_*` and so on) into `window.__calls`. After each step (`fill`, `press("Tab")`, a tab click, `wait(ms)` past a debounce), log `page.evaluate(() => window.__calls.splice(0))`: that shows exactly which command each step sent and with what arguments. Stateful mocks (`bot_patch` merging into the bot, `mcp_config_set` replacing the config, a file text that `*_set` updates and the test changes behind the UI's back) let you check conflicts as well.
- Any bot view, not only the transcript screen, calls `thread_events`: return `[]` (not `null`), or the transcript throws `Cannot read properties of null (reading '0')`.
- The settings tab for the appearance is `表示`, not `外観`; read the labels in `src/i18n/ja.ts` (`settings.tabs`) instead of guessing.
- The centre pane scrolls inside itself, so `fullPage` does not show what is below the fold: open the row or tab you changed so it is in view, or scroll that element.
- A bot's chat transcript: mock `bots_list` (one `Bot` with `thread_id`), `bot_get` (the same bot) and `thread_events` (an `EventRow[]` when `args.beforeId == null`, `[]` otherwise: else "load older" repeats the rows). An assistant row needs `message: { role: "assistant", content: [{ type: "text", text }], provider, model, api, usage: { input, output, cache_read, cache_write, cost: { input, output, cache_read, cache_write, total } }, stop_reason: "stop", timestamp }`. Then click `.nav-item` with the bot's name.
- A stats screen: click `.nav-item` `統計`, then `page.getByRole("tab", { name: "カレンダー" })` (or another stats tab). A mock returning `[]` for every `stats_*` and `_list` command and `null` for `stats_overview` is enough for the screens you do not test. Data keyed by time (calendar, heatmap) should be built from the `args` the view sends (`from`/`to`, `edges`) so it lands in the range on screen; `Date.now()` in the page is the real clock.
- To show a screen with something below it (e.g. a control and the view it drives), use a tall viewport (`{ width: 1440, height: 1300 }`) instead of scrolling: the shot then holds both.
- The chat screen (a bot's view) calls `stats_usage_limits`, which must return `{ quota: [], rate_limits: [] }`. A generic `stats_*` → `[]` there throws `Cannot read properties of undefined (reading 'find')`. Put that case before the generic one. Other array commands the bot view calls besides the `_list` ones include `bot_queued`, `slash_commands` and `tool_names`.
- A report card in a bot's chat: add to `thread_events` a user row `{ origin: "note", kind: "message", message: { role: "user", content: [{ type: "text", text: '<harness-note kind="report" entry="5">' }], timestamp } }` and have `report_get` return a `QueueEntry` with that `id` (`status: "queued"`, `form_id: null` for no form button, `body: { explanation, outcome, commits: [], files: [], checks: [], risks: [], decisions: [] }`, plus `task_id`/`task_title` for a task's card). The card shows `body.explanation` as Markdown.
- A bot's edit tab (role table, model pickers): after the chat-screen mocks, click `page.getByRole("tab", { name: "編集" })`. Also mock `soul_get` (`{ text: "", path: "/x/SOUL.md", max_chars: null }`), `discord_status` (`{ state: "off", user: null, invite_url: null, guilds: 0, error: null }`), `catalog_get` (the `ModelInfo` whose `ref` is `args.modelRef`, with `efforts`; each role's effort select reads it), `catalog_search` (filter on `args.query.kind`) and `catalog_providers` (`args.kind`). Shoot just the table with `page.locator(".role-row").first().locator("..").screenshot(...)`; to shoot an open picker, click the `.role-row` filtered by the role name, then its `.picker-btn`, and wait for a `.picker-item`.
- A task's screen (TaskView): mock `tasks_list` (a `Task[]`, also for the tray) and `task_get` (the `Task`), with `thread_events` keyed on `args.threadId` (the task's `thread_id`), and `task_team` (a `TeamMember[]`, `[]` for none; with members the screen shows the tabs `作業` and `チーム`). Open it by clicking `.task-row` in the always-visible task tray; no `.nav-item` leads there. A tool call row is `{ type: "tool_call", id, name, arguments }` in the assistant content, and its result a row `{ role: "tool_result", tool_call_id, tool_name, content: [{ type: "text", text }], is_error: false, timestamp }`.
- macOS has no `timeout` command. Bound the script with the `bash` tool's own timeout instead.
- `bun` runs through a shared lock (`bun のロックを N 秒待った` on stderr): the first run of the script can sit silent for minutes while another task builds. Run it once in the background with its output in a log file (`(bun shot.ts > log.txt 2>&1 &)`, then `sleep` and `cat log.txt`) before deciding it hangs; a `bash` timeout during the wait looks like a stuck browser.
- To show the user two layouts to choose from, switch between them in the view with a temporary `localStorage` key that the mock's init script sets, and shoot both from one build; remove the switch once the choice is made.
- When `waitForSelector` times out, log `e.stack` in `pageerror` and find the failing function in `dist/assets/index-*.js` at the line and column the stack gives. It names the field the mock lacks.
- These shots prove layout and theme only. Say in the report that the real Tauri app was not run.

## Check

Both themes exist for every screen changed, the new control is visible in them, and no temporary file is left in `/tmp` or the worktree.
- If `/tmp/mh-shots/node_modules/playwright-core` is missing or has no `package.json` (broken copy), or the `write` tool refuses `/tmp` (it writes only inside the worktree): make an untracked temporary directory inside the worktree, write `{"name":"shots","private":true}` to its `package.json` first (without it `bun add` climbs to the repository root and changes its `package.json`, `bun.lock` and `node_modules`), run `bun add playwright-core` there, write the script there, and delete the directory afterwards (`git status --short` clean).
