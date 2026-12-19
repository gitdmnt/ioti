# IOTI

IOTI is a desktop app for macOS, Windows and Linux (Tauri v2, Rust and React) that keeps LLM bots
running in the background. Each bot has a name, a role, a model and one
persistent thread. You talk to a bot like a coworker; it hands real work to
sub-agent tasks, keeps long-term memory, and asks you for decisions through a
report queue.

The project is developed for personal use and changes quickly. What differs
between operating systems lives in one crate, `ioti-platform` (in ioti-core);
CI builds and tests on macOS, Windows and Linux.

## Features

- **Persistent bots**: one long-lived thread per bot, with context compaction.
  A per-bot `SOUL.md` and a shared `USER.md` describe the persona and the user.
- **Sub-agent tasks**: the main agent manages tasks; tasks do the work with
  tools (shell, file read and hashline edits, grep and glob, web search and
  fetch, image generation). Tasks on a registered git repository run in their
  own worktree, and their commits are integrated into the default branch.
- **Report queue**: tasks file reports with decisions (choices, yes/no, free
  text); you answer them in one place, and the answers go back to the task.
- **Memory**: persistent memories with a visibility per memory (pinned, indexed
  or search only), a token budget for the prompt, and triggers and expiry for
  invalidation.
- **Forgetting**: a separate agent finds what you ask it to forget across
  threads, memories and tasks, shows a preview, and deletes it after you approve.
- **Model router**: a bundled catalog of thousands of models across many
  providers, API keys and subscription logins (OAuth), a hand-written wire layer
  per protocol, effort levels and model roles per bot.
- **Usage limits and statistics**: 5-hour and weekly subscription usage, cost,
  cache and latency statistics, budgets, and OpenTelemetry (OTLP/HTTP) export.
  Statistics store numbers and IDs only, never message text.
- **Notifications and routines**: OS notifications, the app icon badge and a
  Discord webhook; cron routines that send a prompt to a bot.
- **Discord chat**: give a bot its own Discord bot token and talk to it in a
  Discord DM, in the same conversation as in the app (`docs/discord.md`).
- **UI** in English and Japanese, with light and dark themes.

Credentials are stored in the system's credential store (Keychain, Windows
Credential Manager, Secret Service) in release builds.

## Building

The app depends on [ioti-core](https://github.com/gitdmnt/ioti-core) (`ioti-platform`, `ioti-router`,
`ioti-core` and `ioti-discord`) as a git dependency pinned to a commit (`rev`), so no sibling checkout is needed.
The dependency is declared once, in `[workspace.dependencies]` of `Cargo.toml`.

Requirements: [Rust](https://rustup.rs/) (stable, edition 2024), [Bun](https://bun.sh/), git with `bash`
(on Windows: [Git for Windows](https://gitforwindows.org/), whose bash runs the bots' commands), and what
[Tauri needs on your system](https://tauri.app/start/prerequisites/) (Xcode command line tools, WebView2 and
the MSVC build tools, or the WebKitGTK packages).

```sh
bun install
bun tauri dev       # run in development, rebuilding on save
bun tauri build     # build the release app bundle
```

`bun run dev:manual` starts the dev build without file watching; `bun run
reload` then reloads the webview on request.

On macOS, run `scripts/dev-signing-setup.sh` once: it makes the self-signed certificate "IOTI Dev Signing" in a
keychain of its own (`~/Library/Keychains/ioti-dev-signing.keychain-db`), and every debug build of `ioti` is then
signed with it after linking (`.cargo/config.toml`, `scripts/macos-dev-linker.sh`). The app's designated
requirement then stays the same across rebuilds, so "Always Allow" on the keychain prompt for its MCP sign-ins
holds. Without it the build stays ad-hoc signed, with one linker warning saying so.

Checks (the same as CI):

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
bun run build
bun test
```

## Repository layout

| Path | Contents |
|---|---|
| `../ioti-core` | separate repository: `ioti-platform` (everything that differs between operating systems), `ioti-router` (model catalog, authentication, wire layer, usage limits) and `core` (the app core without Tauri: bots, tasks, agent loop, memory, tools, web, projects, statistics, notifications) |
| `src-tauri` | the Tauri shell: tray, notifications, deep links, commands |
| `src` | the React UI |
| `docs` | design notes and the roadmap (in Japanese) |

## License

MIT, see [LICENSE](LICENSE). Parts are derived from [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT), and the icons are [Uicons by Flaticon](https://www.flaticon.com/uicons); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
