// `tauri dev` without file watching. Reloads happen only on request (`bun run reload [web|rust]`):
//   web  -> Vite GET /__reload: the webview reloads with the current sources.
//   rust -> POST :1423/rust here: stop `tauri dev`, start it again (cargo rebuilds what changed).
import type { Subprocess } from "bun";
import { dlopen } from "bun:ffi";

const PORT = 1423;
const windows = process.platform === "win32";
let child: Subprocess;
let restarting = false;

// How `tauri dev` and everything under it (vite, cargo, the app) is asked to quit, the way Ctrl-C in a terminal
// does, so the app quits properly instead of being killed. This is the one place that differs by OS:
//   Unix:    the child leads its own process group, and SIGINT goes to that group. A terminal's Ctrl-C does not
//            reach the group, so the runner passes it on.
//   Windows: there are no such groups to signal. The child shares the runner's console, and a Ctrl+C event goes to
//            every process of that console (bun's `kill` would only end `bun run`, leaving the rest running). The
//            runner gets that event too and ignores it once. A real Ctrl+C reaches the child without help.
//            This needs a console, i.e. a start from a terminal.
const console32 = windows ? dlopen("kernel32.dll", { GenerateConsoleCtrlEvent: { args: ["u32", "u32"], returns: "i32" } }).symbols : null;
const CTRL_C_EVENT = 0;
let ownInterrupt = false;

function interrupt() {
  if (!console32) return void process.kill(-child.pid, "SIGINT");
  ownInterrupt = true;
  if (!console32.GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0)) {
    ownInterrupt = false;
    throw new Error("no console to send Ctrl+C through: start `bun run dev:manual` from a terminal");
  }
}

const start = () => {
  // Extra args go to `tauri dev` (e.g. `--config <json>`).
  child = Bun.spawn([process.execPath, "run", "tauri", "dev", "--no-watch", ...process.argv.slice(2)], {
    detached: !windows,
    stdio: ["inherit", "inherit", "inherit"],
    env: { ...process.env, HARNESS_MANUAL_RELOAD: "1" },
  });
  // Window closed or build failed to launch: end the runner too (a restart replaces `child` first).
  const c = child;
  c.exited.then((code) => c === child && !restarting && process.exit(code ?? 1));
};

async function stop() {
  interrupt();
  await child.exited;
}

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    if (req.method !== "POST" || new URL(req.url).pathname !== "/rust") return new Response("POST /rust\n", { status: 404 });
    if (restarting) return new Response("already restarting\n", { status: 409 });
    restarting = true;
    try {
      await stop();
      start();
    } catch (e) {
      return new Response(`${e instanceof Error ? e.message : e}\n`, { status: 500 });
    } finally {
      restarting = false;
    }
    return new Response("restarting; build output is in the dev log\n");
  },
});

// Ctrl-C reaches this runner twice (from the terminal and forwarded by `bun run dev:manual`): stop once, or the app
// gets a second INT and ends at once instead of quitting. On Windows the console has already told the child
// (Ctrl+C, Ctrl+Break or the console closing), so the runner only waits for it.
let quitting = false;
for (const sig of windows ? (["SIGINT", "SIGBREAK", "SIGHUP"] as const) : (["SIGINT", "SIGTERM", "SIGHUP"] as const))
  process.on(sig, () => {
    if (sig === "SIGINT" && ownInterrupt) {
      ownInterrupt = false;
      return;
    }
    if (quitting) return;
    quitting = true;
    void (windows ? child.exited : stop()).then(() => process.exit(0));
  });
start();
