// `tauri dev` without file watching. Reloads happen only on request (`bun run reload [web|rust]`):
//   web  -> Vite GET /__reload: the webview reloads with the current sources.
//   rust -> POST :1423/rust here: stop `tauri dev`, start it again (cargo rebuilds what changed).
import type { Subprocess } from "bun";

const PORT = 1423;
let child: Subprocess;
let restarting = false;

const start = () => {
  // Extra args go to `tauri dev` (e.g. `--config <json>`).
  child = Bun.spawn(["bun", "run", "tauri", "dev", "--no-watch", ...process.argv.slice(2)], {
    // Own process group, so a restart also stops vite, cargo and the app (SIGINT to `bun run` alone orphans them).
    detached: true,
    stdio: ["inherit", "inherit", "inherit"],
    env: { ...process.env, HARNESS_MANUAL_RELOAD: "1" },
  });
  // Window closed or build failed to launch: end the runner too (a restart replaces `child` first).
  const c = child;
  c.exited.then((code) => c === child && !restarting && process.exit(code ?? 1));
};

async function stop() {
  process.kill(-child.pid, "SIGINT");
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
    } finally {
      restarting = false;
    }
    return new Response("restarting; build output is in the dev log\n");
  },
});

// Ctrl-C reaches this runner twice (from the terminal and forwarded by `bun run dev:manual`): stop once, or the app
// gets a second INT and ends at once instead of quitting.
let quitting = false;
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    if (quitting) return;
    quitting = true;
    void stop().then(() => process.exit(0));
  });
start();
