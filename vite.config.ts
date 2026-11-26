import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;
// Set by scripts/dev.ts: nothing is watched; `bun run reload` (GET /__reload) refreshes the webview.
const manual = !!process.env.HARNESS_MANUAL_RELOAD;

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

/** Bundled fonts (@fontsource): keep only the woff2 files. The webview reads woff2, and the woff copies would double the app's fonts. */
const woff2Only = (): Plugin => ({
  name: "woff2-only",
  enforce: "pre",
  transform(code, id) {
    if (!id.includes("@fontsource") || !id.split("?")[0].endsWith(".css")) return null;
    return code.replace(/,\s*url\([^)]*\.woff\)\s*format\(['"]woff['"]\)/g, "");
  },
});

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: manual ? [react(), woff2Only(), manualReload()] : [react(), woff2Only()],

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
