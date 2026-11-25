// Manual reload for `bun run dev:manual`: `bun run reload` (webview) or `bun run reload rust` (rebuild + restart).
const target = process.argv[2] ?? "web";
const res =
  target === "rust"
    ? await fetch("http://127.0.0.1:1423/rust", { method: "POST" })
    : target === "web"
      ? await fetch("http://localhost:1421/__reload")
      : (console.error("usage: bun run reload [web|rust]"), process.exit(2));
const body = await res.text();
// A Vite started without dev:manual answers /__reload with index.html.
if (!res.ok || body.startsWith("<")) {
  console.error(res.ok ? "dev server is not in manual mode (start it with `bun run dev:manual`)" : body);
  process.exit(1);
}
process.stdout.write(body);
