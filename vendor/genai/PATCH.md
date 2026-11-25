# Local genai patch

Vendored from crates.io `genai` 0.7.5 and wired in through the workspace `[patch.crates-io]`.
`tests/`, `examples/`, `docs/`, `dev/` and the dev-dependencies (with the `c12-otel` example entry) were dropped from
`Cargo.toml`; `Cargo.toml` is upstream's `Cargo.toml.orig` otherwise. Remove this directory and the patch entry once
upstream ships an equivalent hook.

## Why

genai exposes HTTP response headers only on a failed status (`webc::Error::headers`). Providers send rate-limit
headers (`anthropic-ratelimit-*`, `x-ratelimit-*`) on every response, so callers cannot track their usage from
successful streaming calls, and they do not see the real HTTP status of a successful stream.

## Change (upstream PR candidate)

A per-call callback on `ChatOptions` that receives the status and headers of each streaming HTTP response as soon as
they arrive, before any event is decoded. It fires for successful and failed statuses alike and costs nothing when unset.

- `src/chat/chat_options.rs`
  - `pub struct OnResponseFn(pub Arc<dyn Fn(reqwest::StatusCode, &reqwest::header::HeaderMap) + Send + Sync>)`
    with a placeholder `Debug` impl (so `ChatOptions` stays `Debug`).
  - `ChatOptions::on_response: Option<OnResponseFn>` (`#[serde(skip)]`) and the builder
    `ChatOptions::with_on_response(f)`.
  - `ChatOptionsSet::on_response()` resolving chat-level then client-level options, like `raw_frame_sink`.
- `src/webc/stream_transport.rs`: `StreamRequest` gets an `on_response` field (`None` from `new`) and
  `with_on_response(..)`; `send()` calls it right after `reqwest::RequestBuilder::send` returns a response.
  All streaming adapters (SSE, delimited, Bedrock event stream) go through `StreamRequest::send`, so no adapter
  changes are needed.
- `src/client/client_impl.rs`: `exec_chat_stream` passes `options_set.on_response()` to the `StreamRequest`.

Non-streaming `exec_chat` is untouched; an upstream PR could call the same hook from `WebClient::do_post`.

## Usage

```rust
let options = ChatOptions::default().with_on_response(|status, headers| {
	println!("{status} {:?}", headers.get("x-ratelimit-remaining-requests"));
});
let stream = client.exec_chat_stream(model, req, Some(&options)).await?;
```
