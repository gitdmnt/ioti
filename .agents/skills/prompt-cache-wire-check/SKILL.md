---
name: prompt-cache-wire-check
description: Checking whether two requests of my-harness (e.g. a forked conversation and its source, a prompt change) share a prompt-cache prefix on each provider's wire body, through ioti-router against a local capture server, without real API calls.
---

# Prompt cache check on the wire

## When to use

A change must keep (or should not break) the provider prompt cache between two requests: a conversation started
from a copy of another, a new tool or prompt section, a session id change. Comparing `Context` values is not enough:
each wire protocol renders tools, system and messages differently and adds keys (`prompt_cache_key`, breakpoints).

## Steps

1. Get the two requests as `(Context, StreamOptions)` from a test: `ScriptedLlm` keeps them in `llm.seen` and
   `llm.seen_opts` (index = request order across every thread of the test Core).
2. In a temporary test (behind an env var, or `#[ignore]`), start `tokio::net::TcpListener::bind("127.0.0.1:0")`.
   Per connection: read until the header end `\r\n\r\n` plus `content-length` bytes, store the request line and the
   body, reply `HTTP/1.1 400 Bad Request` with `content-length: 2` and body `{}` (400, so the router does not retry).
3. For each protocol make a model `ioti_router::Model { provider, id: "m", api, base_url, ..testutil::model(200_000) }`
   with `base_url` = `http://127.0.0.1:<port>` + path, an `AuthStore::in_memory()` with `set_api_key(provider, "k")`,
   and `Router::new(Arc::new(Catalog::from_models(vec![model.clone()])), auth)`. Stream both requests and drain the
   streams (`while st.next().await.is_some() {}`).
   | provider | api | path |
   |---|---|---|
   | anthropic | anthropic-messages | /v1 |
   | openai | openai-responses | /v1 |
   | openai | openai-completions | /v1 |
   | openrouter | openrouter | /v1 |
   | google | google-generative-ai | /v1beta |
   | ollama | ollama-chat | (none) |
4. Write the bodies to a file in `/tmp` and compare them with a short Python script: every top-level key equal, and
   for the list key (`messages`, `input`, `contents`) the first request's list a prefix of the second's. For
   Anthropic, drop `cache_control` before comparing: only the breakpoint position differs, and a cache read looks
   back about 20 blocks from the breakpoint, so a breakpoint a few messages later still reads the earlier entry.
   Check `prompt_cache_key` (OpenAI, OpenRouter) is equal too: it routes the cache.
5. Delete the temporary test code and the `/tmp` files; report that no real API call was made.

## Pitfalls

- Not reachable this way: Antigravity CLI and Gemini CLI (`google-gemini-cli`, separate code paths with CLI
  processes), Bedrock (SigV4; the router sends no cache points, so it caches nothing anyway), Codex
  (`openai-codex-responses` needs OAuth). Say so instead of claiming them.
- Antigravity CLI keys a running process with its own transcript on `session_id`: two concurrent conversations must
  not share one there, even when sharing helps OpenAI.
- Tool definitions are sorted per group: the base tools, then the MCP ones appended after (`with_mcp` in
  `tasks.rs`). Two requests match only when both add the MCP tools the same way.
- A different model, or a different effort or thinking setting, misses the cache on Anthropic even with equal text.
