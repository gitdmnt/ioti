// Dumps the omp bundled model catalog (pi-catalog) into crates/router/catalog.json.
// Usage: bun scripts/dump-catalog.ts
import { homedir } from "node:os";
import { join } from "node:path";

// The package lives in the per-user global bun dir, so its path is only known at runtime.
const piCatalog = join(homedir(), ".bun/install/global/node_modules/@oh-my-pi/pi-catalog/src/index.ts");
const { getBundledModels, getBundledProviders } = await import(piCatalog);

// Wire APIs the router can send (genai adapters + the Gemini CLI adapter).
const APIS: Record<string, true> = {
	"openai-completions": true,
	openrouter: true,
	"anthropic-messages": true,
	"openai-responses": true,
	"azure-openai-responses": true,
	"openai-codex-responses": true,
	"bedrock-converse-stream": true,
	"google-generative-ai": true,
	"google-vertex": true,
	"google-gemini-cli": true,
	"ollama-chat": true,
};

// Fallbacks for rows whose limits pi-catalog leaves unknown (null).
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 16_384;

const rows: Record<string, unknown>[] = [];
for (const provider of getBundledProviders()) {
	for (const m of getBundledModels(provider)) {
		if (m.kind || !APIS[m.api]) continue;
		const compat: Record<string, unknown> = {};
		if (m.requestModelId && m.requestModelId !== m.id) compat.request_model_id = m.requestModelId;
		if (m.omitMaxOutputTokens) compat.omit_max_tokens = true;
		if (m.api === "openai-completions") {
			if (m.compat?.maxTokensField) compat.max_tokens_field = m.compat.maxTokensField;
			if (m.compat?.supportsUsageInStreaming === false) compat.no_stream_usage = true;
			if (m.compat?.thinkingFormat && m.compat.thinkingFormat !== "openai") {
				compat.thinking_format = m.compat.thinkingFormat;
			}
		}
		rows.push({
			provider: m.provider,
			id: m.id,
			name: m.name,
			api: m.api,
			base_url: m.baseUrl ?? "",
			reasoning: Boolean(m.reasoning),
			input: m.input,
			// pi-catalog rates are already USD per million tokens.
			cost: {
				input: m.cost?.input ?? 0,
				output: m.cost?.output ?? 0,
				cache_read: m.cost?.cacheRead ?? 0,
				cache_write: m.cost?.cacheWrite ?? 0,
			},
			context_window: m.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
			max_tokens: m.maxTokens ?? DEFAULT_MAX_TOKENS,
			headers: m.headers ?? {},
			...(Object.keys(compat).length ? { compat } : {}),
		});
	}
}

rows.sort((a, b) => `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`));
const out = join(import.meta.dir, "../crates/router/catalog.json");
await Bun.write(out, `[\n${rows.map(r => JSON.stringify(r)).join(",\n")}\n]\n`);
console.log(`wrote ${rows.length} models to ${out}`);
