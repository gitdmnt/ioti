import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;
// Set by scripts/dev.ts: nothing is watched; `bun run reload` (GET /__reload) refreshes the webview.
// HERNESS_: a dev.ts started before the rename (it outlives `reload rust`) still sets the old name.
const manual = !!(process.env.HARNESS_MANUAL_RELOAD || process.env.HERNESS_MANUAL_RELOAD);

/** GET /__reload: drop every cached transform (files are not watched) and full-reload connected clients. */
const manualReload = (): Plugin => ({
  name: "manual-reload",
  apply: "serve",
  configureServer(server) {
    server.middlewares.use("/__reload", (_req, res) => {
      server.moduleGraph.invalidateAll();
      server.ws.send({ type: "full-reload" });
      res.end("reloaded\n");
    });
  },
});

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: manual ? [react(), manualReload()] : [react()],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1421,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1422,
        }
      : undefined,
    watch: manual
      ? null
      : {
          // 3. tell Vite to ignore watching `src-tauri`
          ignored: ["**/src-tauri/**"],
        },
  },
}));
