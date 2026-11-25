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
		if (m.api === "openai-completions" || m.api === "openrouter") {
			const c = m.compat ?? {};
			if (c.maxTokensField) compat.max_tokens_field = c.maxTokensField;
			if (c.supportsUsageInStreaming === false) compat.no_stream_usage = true;
			if (c.thinkingFormat && c.thinkingFormat !== "openai" && c.thinkingFormat !== "openrouter") {
				compat.thinking_format = c.thinkingFormat;
			}
			// Flags whose absence makes the host reject the request.
			if (c.supportsMultipleSystemMessages) compat.multi_system = true;
			if (c.supportsSamplingParams === false) compat.no_sampling = true;
			if (c.requiresToolResultName) compat.tool_result_name = true;
			if (c.requiresMistralToolIds) compat.mistral_tool_ids = true;
			if (c.requiresAssistantAfterToolResult) compat.assistant_after_tool_result = true;
			if (c.requiresReasoningContentForToolCalls) {
				compat.reasoning_for_tool_calls = true;
				// Hosts accepting a placeholder get ".", strict ones (DeepSeek) an empty string.
				if (c.allowsSyntheticReasoningContentForToolCalls && ["openai", "openrouter", "zai"].includes(c.thinkingFormat)) {
					compat.synthetic_reasoning = true;
				}
			}
			if (c.requiresReasoningContentForAllAssistantTurns) compat.reasoning_all_turns = true;
			if (c.reasoningContentField && c.reasoningContentField !== "reasoning_content") {
				compat.reasoning_field = c.reasoningContentField;
			}
			if (c.supportsReasoningEffort === false) compat.no_reasoning_effort = true;
			if (c.supportsStrictMode) compat.strict_tools = true;
		}
		if (m.api === "anthropic-messages" && m.thinking?.mode === "anthropic-adaptive") {
			compat.anthropic_thinking = "adaptive";
		}
		// Hosted web search backend (`web_search` tool grounding) and its cheaper same-provider swap.
		if (m.webSearch) compat.web_search = m.webSearch;
		if (m.webSearchModel) compat.web_search_model = m.webSearchModel;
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
