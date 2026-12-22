// Typed wrappers over the Tauri commands in src-tauri/src/commands.
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

// ---------- router ----------
export interface ModelCost { input: number; output: number; cache_read: number; cache_write: number }
export interface Model {
  provider: string; id: string; name: string; api: string; base_url: string; reasoning: boolean;
  input: string[]; cost: ModelCost; context_window: number; max_tokens: number; headers: Record<string, string>;
  /** Unset = chat; "image" = image generation model (only for the `image` role); "judge" = judge-only model
   *  (typed questions in, typed answers out; only for the `judge` role, and it takes no effort). */
  kind?: string | null;
}
/** `efforts`: reasoning efforts the model serves, least to most intensive (empty: none to pick). */
export interface ModelInfo extends Model { ref: string; custom: boolean; efforts: Effort[] }
export interface ModelQuery {
  text?: string; provider?: string | null; reasoning?: boolean | null; image?: boolean | null;
  min_context?: number | null; max_input_cost?: number | null; limit?: number | null;
  /** Only models usable with the credentials configured in Settings (custom models always count). */
  configured?: boolean | null;
  /** What the picker lists (`PickerKind`); unset: chat models only. */
  kind?: PickerKind | null;
}

/** Models a picker lists: "image" image models only, "judge" chat and judge-only models, "any" all of them. */
export type PickerKind = "image" | "judge" | "any";
/** The picker kind of a role's row: the `judge` role also takes judge-only models, `image` only image models,
 *  every other role chat models only (undefined). */
export function roleModelKind(role: string): PickerKind | undefined {
  return role === "image" ? "image" : role === "judge" ? "judge" : undefined;
}
/** Whether a role row shows the effort picker for its model: never for `image`, nor for a judge-only model
 *  (it does not reason). `model`: the row's model, null while unknown. */
export function roleTakesEffort(role: string, model: Pick<Model, "kind"> | null): boolean {
  return role !== "image" && model?.kind !== "judge";
}

export interface CredentialStatus {
  provider: string; source: "oauth" | "api_key" | "env"; env_var: string | null; email: string | null; expires_at: number | null;
}
/** `warning` must be shown before starting the login (e.g. Antigravity ToS risk). */
export interface OAuthProviderInfo { id: string; name: string; warning: string | null }

export type Content =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; signature?: string; redacted: boolean }
  | { type: "image"; mime_type: string; data: string }
  | { type: "audio"; mime_type: string; data: string }
  | { type: "tool_call"; id: string; name: string; arguments: unknown };
export interface Cost { input: number | null; output: number | null; cache_read: number | null; cache_write: number | null; total: number | null }
export interface Usage { input: number; output: number; cache_read: number; cache_write: number; cost: Cost }
export type StopReason = "stop" | "length" | "tool_use" | "error" | "aborted";
export type Message =
  | { role: "user"; content: Content[]; timestamp: number }
  | {
      role: "assistant"; content: Content[]; provider: string; model: string; api: string; usage: Usage;
      stop_reason: StopReason; error?: string; timestamp: number;
    }
  | { role: "tool_result"; tool_call_id: string; tool_name: string; content: Content[]; is_error: boolean; timestamp: number };
/** A file embedded in a reply (`core_lib::embed::Embed`). */
export type Embed =
  | { kind: "text"; path: string; text: string; markdown: boolean; lang: string }
  | { kind: "missing" | "too_large" | "not_text"; path: string };
export interface RequestMetrics { ttft_ms: number | null; duration_ms: number; http_status: number | null; retries: number }
export type StreamEvent =
  | { type: "start" }
  | { type: "text_delta"; index: number; delta: string }
  | { type: "thinking_delta"; index: number; delta: string }
  | { type: "tool_call_start"; index: number; id: string; name: string }
  | { type: "tool_call_delta"; index: number; delta: string }
  | { type: "tool_call_end"; index: number; id: string; name: string; arguments: unknown }
  | { type: "done"; message: Message; metrics: RequestMetrics }
  | { type: "error"; message: Message; metrics: RequestMetrics };

// ---------- core events ----------
// `issue_done`, `issue_failed` and `review_ready` came from issue workers, which are gone.
export type NotificationKind =
  | "needs_input" | "budget_exceeded" | "quota_low" | "quota_exhausted" | "routine_result" | "bot_reply" | "disk_low" | "project_registered";
export interface Notification {
  kind: NotificationKind; title: string; body: string; link: string | null; bot_id: number | null;
}
export type CoreEvent =
  | { type: "stream"; thread_id: number; event: StreamEvent }
  | { type: "thread_changed"; thread_id: number }
  | { type: "bot_status"; bot_id: number; status: string }
  | { type: "bot_changed"; bot_id: number }
  | { type: "bot_unread"; bot_id: number; unread: number }
  | ({ type: "notification" } & Notification)
  | { type: "badge"; count: number }
  | { type: "forget_changed"; job_id: number; state: string }
  | { type: "quota_changed"; provider: string }
  | { type: "limit_wait"; thread_id: number; until: number | null }
  | { type: "task_changed"; task_id: number; bot_id: number; status: TaskStatus }
  | { type: "report_changed"; report_id: number; bot_id: number; status: QueueStatus }
  | { type: "form_changed"; form_id: number; bot_id: number; status: UserForm["status"] }
  | { type: "discord_changed"; bot_id: number }
  | { type: "queue_changed"; bot_id: number }
  | { type: "dev_servers_changed"; project_id: number }
  | { type: "mcp_input_changed" }
  | { type: "schedule_changed"; schedule_id: number; thread_id: number };

export type LoginUiEvent =
  | { type: "open_url"; provider: string; url: string }
  | { type: "device_code"; provider: string; code: string; url: string }
  | { type: "prompt"; provider: string; id: number; message: string }
  | { type: "prompt_closed"; provider: string; id: number }
  | { type: "done"; provider: string };

/** The conversation a message box belongs to (its draft's key). */
export type Chat = { bot: number } | { task: number };
export type Navigate = { kind: "bot" | "task"; id: number } | { kind: "stats"; id: null };

export const onCoreEvent = (f: (e: CoreEvent) => void): Promise<UnlistenFn> => listen<CoreEvent>("core-event", (e) => f(e.payload));
/** The forwarder dropped events (`core-event` lagged): re-read whatever is shown live. */
export const onResync = (f: () => void): Promise<UnlistenFn> => listen("core-resync", () => f());
export const onLoginUi = (f: (e: LoginUiEvent) => void): Promise<UnlistenFn> => listen<LoginUiEvent>("login-ui", (e) => f(e.payload));
export const onNavigate = (f: (n: Navigate) => void): Promise<UnlistenFn> => listen<Navigate>("navigate", (e) => f(e.payload));

// ---------- bots ----------
/** `limited`: the turn waits for a usage limit to reset, then resumes by itself. */
export type BotStatus = "idle" | "thinking" | "working" | "waiting" | "blocked" | "limited";
export interface Bot {
  id: number; name: string; title: string; avatar: string; role_prompt: string; model: string; effort: Effort | null; tools: string[]; tools_tasks_only: boolean;
  model_roles: ModelRoles;
  /** The creature its generated icon shows; "" = never drawn. */
  avatar_subject: string;
  status: BotStatus; thread_id: number; created_at: number;
  /** Replies that ended while its conversation was not on screen. */
  unread: number;
}
export interface BotInput {
  name: string; title: string; avatar: string; role_prompt: string; model: string; effort: Effort | null; tools: string[]; tools_tasks_only: boolean;
  model_roles: ModelRoles;
}
export type EventItem = { kind: "message"; message: Message } | { kind: "summary"; text: string };
/** `origin` (user-role rows): human (typed in the app), discord (the user wrote in Discord), bot (orchestrator → task), system (routines, task reports) or note (a harness note: a report card, or what became of one). */
export type Origin = "human" | "discord" | "bot" | "system" | "note";
export type EventRow = { id: number; epoch: number; created_at: number; origin?: Origin } & EventItem;

/** A bot's Discord connection (`core_lib::discord::Status`). `error`: the last problem, English. */
export interface DiscordStatus { state: "off" | "connecting" | "online" | "error"; user: string | null; invite_url: string | null; guilds: number; error: string | null }
/** One entry of the `discord_bots` setting, keyed by bot id. */
export interface DiscordConfig { allowed_users: string[]; server_mentions: boolean }

/** pinned: full text in the prompt; indexed: title + id in the prompt; search: search only. */
export type MemoryVisibility = "pinned" | "indexed" | "search";
export type Scope = { kind: "bot"; id: number } | { kind: "project"; id: number };
export interface Memory {
  id: number; bot_id: number | null; project_id: number | null; visibility: MemoryVisibility; title: string; text: string;
  source: string; created_at: number; updated_at: number; expires_at: number | null; last_used_at: number | null;
  hit_count: number; invalidate_note: string; stale: boolean;
}
/** Structured trigger: when target_kind:target_id emits `event`, `action` applies once (expire → search, review → stale). */
export interface MemoryTrigger { id: number; memory_id: number; target_kind: "task" | "memory"; target_id: number; event: string; action: "expire" | "review" }
export const TRIGGER_EVENTS: Record<MemoryTrigger["target_kind"], string[]> = {
  task: ["done", "failed", "ended"],
  memory: ["changed", "removed"],
};
/** Estimated tokens: rendered, budget, and what showing every memory of the section would take. */
export interface MemoryMeter { used: number; budget: number; wanted: number }
export interface MemoryUsage { total: MemoryMeter; pinned: MemoryMeter; ranked: MemoryMeter; index: MemoryMeter; project: MemoryMeter; hidden: number }
export interface ConsolidateReport { merged: number; rewritten: number; retitled: number; demoted: number; promoted: number; rejected: number; user_md: boolean; log_id: number }
/** SOUL.md (per bot) or USER.md (shared): its text, path, and the USER.md size cap in characters. */
export interface PersonaFile { text: string; path: string; max_chars: number | null }
export interface MemoryPatch { text?: string; visibility?: MemoryVisibility; title?: string; invalidate_note?: string; expires_at?: number | null }
export interface Routine { id: number; bot_id: number; cron: string; prompt: string; enabled: boolean; last_run_at: number | null; last_result: string | null }
/** A one-time schedule: `prompt` goes to the conversation on `thread_id` at `run_at`; `fired_at` is set once it has gone. */
export interface Schedule { id: number; thread_id: number; bot_id: number; run_at: number; prompt: string; created_at: number; fired_at: number | null }
export interface RoutineInput { bot_id: number; cron: string; prompt: string; enabled: boolean }

/** A sub-agent task delegated by a bot's orchestrator. `instruction` = first user message; `result` = last assistant text. */
export type TaskStatus = "waiting" | "queued" | "thinking" | "working" | "done" | "failed" | "cancelled";
export const isTaskActive = (s: TaskStatus) => s === "waiting" || s === "queued" || s === "thinking" || s === "working";
export interface Task {
  id: number; bot_id: number; thread_id: number; project_id: number | null; title: string; model: string; status: TaskStatus;
  /** Model role named at creation (null before roles); effort null = no reasoning request. */
  role: string | null; effort: Effort | null;
  note: string; percent: number | null; instruction: string; result: string | null; activity: string | null;
  /** The sub-agent's checklist (`task_checklist`); null = not made yet. `note` and `percent` follow it. */
  checklist: ChecklistItem[] | null;
  /** The turn waits for a usage limit to reset and then resumes by itself (active tasks only). */
  limit_wait: LimitWait | null;
  created_at: number; updated_at: number; finished_at: number | null;
}
export type ChecklistStatus = "pending" | "in_progress" | "done" | "skipped";
export interface ChecklistItem { text: string; status: ChecklistStatus }
/** A member the task's sub-agent called (`tasks/team.rs`), with its own conversation (`thread_id`): started from a copy
 * of the sub-agent's (`fork`) or empty (`fresh`). */
export interface TeamMember { name: string; start: "fork" | "fresh"; role: string; model: string; effort: string | null; thread_id: number; created_at: number; exchanges: TeamExchange[] }
/** A message of the sub-agent to a member and the member's reply: null while it works (`running`) or when its turn
 * ended without one (`error` says why, when known). */
export interface TeamExchange { text: string; files: string[]; reply: string | null; error: string | null; running: boolean; at: number }
/** A turn refused by a subscription window: it sends the request again at `until` (unix ms). `resets_at` null =
 * the reset is unknown, so it retries every 10 minutes. */
export interface LimitWait {
  thread_id: number; provider: string; window: string; resets_at: number | null; until: number; since: number; error: string;
}

/** Reports (`reports.rs`): what a task or a bot needs the user to decide, shown as a report card (the
 * explanation) in the bot's chat; its answer form waits in the form panel of the task tray. `queued` = open. */
export type QueueStatus = "queued" | "resolved" | "dismissed";
/** `by_bot`: the owner bot added it to a task's report. */
export interface QueueDecision { id: string; question: string; options: string[]; recommended: string | null; reason: string; multi?: boolean; by_bot?: boolean }
/** `explanation`: for the user, shown in the report card (empty: `outcome`). */
export interface QueueBody { explanation?: string; outcome: string; commits: string[]; files: string[]; checks: string[]; risks: string[]; decisions: QueueDecision[] }
/** `kind`: report (end of a task turn, or a bot's own) or ask (while the task works). `raw`: the task's final message. `task_id` null = the bot's own report. `note`: the answers, or why it closed. */
export interface QueueEntry {
  id: number; bot_id: number; task_id: number | null; task_title: string | null; kind: "report" | "ask"; status: QueueStatus;
  body: QueueBody; raw: string; note: string; created_at: number; updated_at: number; closed_at: number | null; form_id: number | null;
}
export const cardText = (b: QueueBody) => b.explanation || b.outcome;

/** An answer form (`forms.rs`): a report's decisions as the user answers them (`entry_id`), or a bot's quick
 * form of `ask_user` (`entry_id` null: questions only, under `title`). */
export interface FormQuestion { id: string; question: string; options: string[]; recommended: string | null; reason: string; multi: boolean }
export interface FormAnswer { id: string; selected: string[]; other: string }
export interface UserForm {
  id: number; bot_id: number; entry_id: number | null; task_id: number | null; task_title: string | null; status: "open" | "answered" | "dismissed";
  title: string; questions: FormQuestion[]; answers: FormAnswer[]; created_at: number; closed_at: number | null;
  /** Where an answered form was answered: `discord` (the bot recorded the user's Discord reply); null = in the app. */
  via: "discord" | null;
}
/** Why a form refused the user's late answer: it was withdrawn (its report was dismissed or superseded) or
 * already answered (the first answer wins), in the app or from Discord. */
export type FormClosedWhy = "withdrawn" | "answered" | "discord";
export function formClosedWhy(form: Pick<UserForm, "status" | "via">): FormClosedWhy {
  if (form.status !== "answered") return "withdrawn";
  return form.via === "discord" ? "discord" : "answered";
}

/** An approval an MCP server waits for in the middle of a tool call (`mcp_input.rs`): one form elicitation per
 * request, each with the server's message and the fields it asks for (`requestedSchema`). */
export interface McpElicitation { key: string; message: string; schema: unknown }
export interface McpApproval {
  id: number; bot_id: number | null; task_id: number | null; task_title: string | null; server: string; tool: string;
  arguments: unknown; elicitations: McpElicitation[]; created_at: number;
}
export type McpAction = "accept" | "decline" | "cancel";

/** A bot's `model_roles`: role name → model and reasoning effort. */
/** Least to most intensive; a model serves a subset (the router steps an unserved one down). */
/** `off` turns thinking off explicitly; an unset effort sends nothing. */
export const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
export interface RoleSpec { model?: string; effort?: Effort }
export type ModelRoles = Record<string, RoleSpec>;
export const BUILTIN_ROLES = ["default", "slow", "smol", "image", "judge"] as const;

// ---------- projects (docs/design-projects.md 3.3, 9.1) ----------
/** `local`: rebase and fast-forward into the default branch; `pr`: a GitHub pull request. */
export type Integrate = "local" | "pr";
export interface Project {
  id: number; name: string; path: string; default_branch: string; integrate: Integrate;
  /** Push remote and `owner/name`, both detected at registration (null: none). `pr` needs `github_repo`. */
  remote: string | null; github_repo: string | null;
  /** Relative paths cloned into each worktree; empty = detected automatically. */
  carry: string[];
  bot_id: number | null; archived_at: number | null; created_at: number;
}
/** A `projects_list` row: the project plus counts. A count is null when the core does not report it (yet). */
export interface ProjectRow extends Project {
  running_tasks: number | null; waiting_tasks: number | null; worktrees: number | null; branches: number | null;
}
/** What starts a development server. `cwd`: relative to the project's path or absolute ("" = the path). */
export interface DevServerSpec { name: string; command: string; cwd: string; env: Record<string, string>; port: number | null }
/** A development server kept in the project's settings. */
export interface DevServerConfig extends DevServerSpec { id: number; project_id: number }
/** `exited`: ended by itself, with `exit_code`, or `signal` when a signal killed it. */
export type DevServerStatus = "stopped" | "running" | "exited";
/** A configured server (started or not) or one started with a command of the moment (`config_id` null). */
export interface DevServer extends DevServerSpec {
  project_id: number; config_id: number | null; status: DevServerStatus; exit_code: number | null; signal: number | null;
  /** null: never started since the app started. */
  started_at: number | null;
  /** The bot that started it; null with `started_at` = by hand. */
  started_by: number | null;
}
/** `project_check`: `ok` registers as is, `init` registers after `git init`, `refused` gives the reason. */
export interface ProjectCheck {
  status: "ok" | "init" | "refused"; reason: string | null; path: string | null; name: string | null;
  /** `init` only: what the first commit would hold (null when the core does not say), and whether the folder is made first. */
  files: number | null; bytes: number | null; create_dir: boolean;
}
/** Fields `project_update` changes; omitted ones stay. `archived` sets or clears `archived_at`. */
export interface ProjectPatch { name?: string; default_branch?: string; integrate?: Integrate; carry?: string[]; archived?: boolean }
/** `existed`: the repository was registered before and comes back unchanged. */
export interface ProjectCreated { project: Project; initialized: boolean; existed: boolean }
/** `worktree_sizes`: bytes per task worktree and the free space of the volume they live on. */
export interface WorktreeSizes { tasks: { task_id: number; bytes: number }[]; free_bytes: number | null }

/** Tauri's rejection for a command the core does not register (yet). */
export const isMissingCommand = (e: unknown) => /command \S+ not found/i.test(String(e));
const num = (v: unknown) => (typeof v === "number" ? v : null);
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
/** Accepts the 9.1 shape and older or partial cores (missing columns get defaults, missing counts stay null). */
export function toProjectRow(r: Record<string, unknown>): ProjectRow {
  const carry = Array.isArray(r.carry) ? r.carry.filter((x): x is string => typeof x === "string") : [];
  return {
    id: r.id as number, name: String(r.name ?? ""), path: String(r.path ?? ""), default_branch: String(r.default_branch ?? ""),
    integrate: r.integrate === "pr" ? "pr" : "local", remote: str(r.remote), github_repo: str(r.github_repo), carry,
    bot_id: num(r.bot_id), archived_at: num(r.archived_at), created_at: num(r.created_at) ?? 0,
    running_tasks: num(r.running_tasks), waiting_tasks: num(r.waiting_tasks), worktrees: num(r.worktrees), branches: num(r.branches),
  };
}
export function toCheck(r: Record<string, unknown>): ProjectCheck {
  // Also reads the boolean form `{ ok, needs_init, reason }`.
  const status = r.status === "ok" || r.status === "init" || r.status === "refused" ? r.status
    : r.ok === false ? "refused" : r.needs_init || r.init ? "init" : r.ok === true ? "ok" : "refused";
  return { status, reason: str(r.reason), path: str(r.path), name: str(r.name), files: num(r.files), bytes: num(r.bytes), create_dir: r.create_dir === true };
}
/** `project_create` returns `{ project, initialized }`; a flat project with `initialized` is read too. */
export function toCreated(r: Record<string, unknown>): ProjectCreated {
  const p = (r.project && typeof r.project === "object" ? r.project : r) as Record<string, unknown>;
  return { project: toProjectRow(p), initialized: Boolean(r.initialized ?? p.initialized), existed: r.existed === true };
}

// ---------- skills ----------
export type SlashBuiltin = "compact" | "memory_sync" | "settings" | "stats" | "usage";
/** A slash command candidate: `name` follows the `/` (`skill:<name>` for a skill). */
export interface SlashEntry { name: string; builtin: SlashBuiltin | null; description: string; takes_args: boolean }
/** How a typed message reaches a busy bot: `interrupt` (Ctrl/Cmd+Shift+Enter) stops the running turn, `queue`
 *  (Ctrl/Cmd+Enter) waits for it (omp's steer and follow-up). */
export type SendMode = "interrupt" | "queue";
/** A message queued for a busy bot (`bots::Queued`). */
export interface Queued { id: number; text: string; created_at: number }

export type SlashDone =
  | { kind: "compacted" }
  | { kind: "nothing_to_compact" }
  | { kind: "consolidated"; report: ConsolidateReport }
  | { kind: "open"; builtin: SlashBuiltin };
export type SkillKind = "repo" | "bot" | "shared" | "external" | "bundled";
/** One `skills` row (`core_lib::skills::Entry`). `shadowed_by`: a stronger skill of the same name hides it from everyone;
 * `overridden_by`: stronger ones hide it only from the bots or projects they belong to. */
/** `reviews` and `cost_usd` null: no review was ever recorded (nothing to report, not zero). */
export interface SkillReviewStats { since: number; tasks_done: number; reviews: number | null; cost_usd: number | null; cost_unknown_count?: number; cost_known_count?: number }
export interface SkillProjectSwitch { id: number; name: string; repo_autofix: boolean }
export interface SkillEntry {
  id: number; kind: SkillKind; scope_kind: "project" | "bot" | "all"; scope_id: number | null; name: string; dir: string; description: string;
  hide: boolean; problem: string | null; missing_at: number | null; state: "active" | "stale" | "archived"; disabled: boolean; locked: boolean;
  patch_count: number; updated_at: number | null; created_task: number | null;
  read_count: number; last_read_at: number | null; shadowed_by: number | null; overridden_by: number[];
  pinned: boolean; archived_at: number | null; archive_reason: string | null; origin_dir: string | null;
  /** Days a task ran where the skill is seen since it was last read (design-skills 8.2); null when the clock does not run. */
  idle_days: number | null;
}
/** One skill a curation pass marked stale or put away (`core_lib::skills_curate::Change`). */
export interface CurationChange { skill_id: number; name: string; kind: SkillKind; action: "stale" | "archived"; days: number; reason: string | null; to: string | null }
export interface CurationFailed { skill_id: number; name: string; error: string }
export interface CurationReport { at: number; dry_run: boolean; changes: CurationChange[]; failed: CurationFailed[] }
export interface Curation {
  stale_days: number; archive_days: number;
  status: { first_at: number | null; last_at: number | null; last: CurationReport | null };
}
/** An external skill directory offered in the skills tab (`core_lib::skills::ExternalDir`). */
export interface SkillExternalDir { path: string; on: boolean; exists: boolean }
/** What the skills tab shows besides the rows: external directories, and each bot's list size in its prompt. */
export interface SkillsSettings {
  external: SkillExternalDir[]; lock_new_external: boolean; sizes: { bot_id: number; chars: number }[]; list_budget: number;
}

// ---------- forget ----------
export type ForgetState = "searching" | "ready" | "applying" | "verifying" | "done" | "failed" | "discarded";
export interface Residual { kind: string; id: number | null; path: string | null }
export interface Audit {
  ts: number; deleted_memories: number; deleted_events: number; rewritten_events: number; rewritten_other: number; residual_hits: number;
}
export interface ForgetJob {
  id: number; bot_id: number | null; target: string; state: ForgetState; created_at: number; residuals: Residual[]; audit: Audit | null;
}
export interface PreviewItem {
  op: string; kind: string; id: number | null; path: string | null; field: string | null; reason: string; before: string; after: string | null;
}

/** A font family installed on this machine; `mono` when its Latin letters share one width. */
export interface FontFamily { name: string; mono: boolean }

// ---------- commands ----------

const tails = new Map<string, Promise<unknown>>();
/** Sends `run` once the call before it under `key` has ended: commands run on a thread pool in any order,
 *  so writes to one thing that the caller does not await go one at a time. */
function inOrder<T>(key: string, run: () => Promise<T>): Promise<T> {
  const p = (tails.get(key) ?? Promise.resolve()).then(run, run);
  tails.set(key, p);
  return p;
}

export const api = {
  fontFamilies: () => invoke<FontFamily[]>("font_families"),
  catalogSearch: (query: ModelQuery) => invoke<ModelInfo[]>("catalog_search", { query }),
  catalogGet: (modelRef: string) => invoke<ModelInfo | null>("catalog_get", { modelRef }),
  catalogProviders: (configured = false, kind: PickerKind | null = null) => invoke<string[]>("catalog_providers", { configured, kind }),
  customModels: () => invoke<Model[]>("custom_models"),
  customModelSave: (model: Model) => invoke<void>("custom_model_save", { model }),
  customModelRemove: (modelRef: string) => invoke<boolean>("custom_model_remove", { modelRef }),
  authStatus: () => invoke<CredentialStatus[]>("auth_status"),
  authStoreError: () => invoke<string | null>("auth_store_error"),
  authOauthProviders: () => invoke<OAuthProviderInfo[]>("auth_oauth_providers"),
  authSetApiKey: (provider: string, key: string) => invoke<void>("auth_set_api_key", { provider, key }),
  authRemove: (provider: string) => invoke<void>("auth_remove", { provider }),
  authLogin: (provider: string) => invoke<void>("auth_login", { provider }),
  loginPromptReply: (id: number, value: string | null) => invoke<boolean>("login_prompt_reply", { id, value }),

  botsList: () => invoke<Bot[]>("bots_list"),
  botsReorder: (ids: number[]) => inOrder("bots_reorder", () => invoke<void>("bots_reorder", { ids })),
  /** The bot whose conversation is shown (null: another view); it is read while the window is focused. */
  botOpen: (id: number | null) => inOrder("bot_open", () => invoke<void>("bot_open", { id })),
  botGet: (id: number) => invoke<Bot>("bot_get", { id }),
  /** What is typed in the conversation's message box and not sent yet ("" when nothing). */
  draftGet: (chat: Chat) => invoke<string>("draft_get", { chat }),
  draftSet: (chat: Chat, text: string) => invoke<void>("draft_set", { chat, text }),
  botCreate: (input: BotInput) => invoke<Bot>("bot_create", { input }),
  botUpdate: (id: number, input: BotInput) => invoke<Bot>("bot_update", { id, input }),
  botPatch: (id: number, patch: Partial<BotInput>) => invoke<Bot>("bot_patch", { id, patch }),
  /** Draws the icon again with the bot's image model: the same creature, or `newSubject` another one. */
  botIconRedraw: (id: number, newSubject: boolean) => invoke<Bot>("bot_icon_redraw", { id, newSubject }),
  botDelete: (id: number) => invoke<void>("bot_delete", { id }),
  /** A message, or a built-in slash command: then resolves when it is done, with what it did. `mode`: whether a
   *  message interrupts the running turn or waits for it (an idle bot gets either at once). */
  botSend: (id: number, text: string, mode: SendMode) => invoke<SlashDone | null>("bot_send", { id, text, mode }),
  /** Messages queued for the bot (Ctrl/Cmd+Enter while it works), oldest first, until each starts its turn. */
  botQueued: (id: number) => invoke<Queued[]>("bot_queued", { id }),
  /** Takes a queued message back before its turn: its text, or null when its turn already started. */
  botUnqueue: (id: number, queuedId: number) => invoke<string | null>("bot_unqueue", { id, queuedId }),
  /** Slash command candidates of a bot's conversation, or of a task's (`taskId`: skills only). */
  slashCommands: (botId: number, taskId: number | null) => invoke<SlashEntry[]>("slash_commands", { botId, taskId }),
  /** Stops the turn and takes back the queued messages (omp's Esc): their texts, oldest first, for the box. */
  botCancel: (id: number) => invoke<string[]>("bot_cancel", { id }),
  botPrewarm: (id: number) => invoke<void>("bot_prewarm", { id }),
  toolNames: () => invoke<string[]>("tool_names"),
  /** Saved MCP servers by name, each with the bots that use it. */
  mcpServers: () => invoke<{ servers: { name: string; bot_ids: number[] }[] }>("mcp_config_get").then((c) => c.servers),
  mcpBotServerSet: (botId: number, server: string, on: boolean) =>
    inOrder("mcp_bot_server_set", () => invoke<void>("mcp_bot_server_set", { botId, server, on })),
  /** Bytes of a local image: `image_generate` outputs (tool-outputs) and images in bot folders (bots), nothing else. */
  toolOutputImage: (path: string) => invoke<ArrayBuffer>("tool_output_image", { path }),
  /** Opens a local HTML file (under tool-outputs or a bot folder) in the default web browser. */
  openLocalHtml: (path: string) => invoke<void>("open_local_html", { path }),
  /** What a reply's `![[target]]` shows, read from the file now (`target`: the text between the brackets). */
  embedFile: (target: string) => invoke<Embed>("embed_file", { target }),
  threadEvents: (threadId: number, beforeId?: number | null, limit?: number) =>
    invoke<EventRow[]>("thread_events", { threadId, beforeId: beforeId ?? null, limit: limit ?? null }),
  memoryList: (scope: Scope, visibility?: MemoryVisibility | null) => invoke<Memory[]>("memory_list", { scope, visibility: visibility ?? null }),
  memoryAdd: (scope: Scope, visibility: MemoryVisibility, text: string, title?: string | null, expiresAt?: number | null) =>
    invoke<number>("memory_add", { scope, visibility, text, title: title || null, expiresAt: expiresAt ?? null }),
  /** Omitted fields stay as they are. */
  /** Any update clears `stale`; `{}` marks a memory reviewed. `expires_at: null` clears the expiry. */
  memoryUpdate: (id: number, patch: MemoryPatch) =>
    invoke<void>("memory_update", {
      id, text: patch.text ?? null, visibility: patch.visibility ?? null, title: patch.title ?? null,
      invalidateNote: patch.invalidate_note ?? null, setExpiry: "expires_at" in patch, expiresAt: patch.expires_at ?? null,
    }),
  memoryUsage: (scope: Scope) => invoke<MemoryUsage>("memory_usage", { scope }),
  memoryTriggers: (scope: Scope) => invoke<MemoryTrigger[]>("memory_triggers", { scope }),
  memoryTriggerAdd: (memoryId: number, target: string, event: string, action: MemoryTrigger["action"]) =>
    invoke<void>("memory_trigger_add", { memoryId, target, event, action }),
  memoryTriggerDelete: (id: number) => invoke<void>("memory_trigger_delete", { id }),
  memoryConsolidate: (botId: number) => invoke<ConsolidateReport>("memory_consolidate", { botId }),
  soulGet: (botId: number) => invoke<PersonaFile>("soul_get", { botId }),
  soulSet: (botId: number, text: string) => invoke<void>("soul_set", { botId, text }),
  userMdGet: () => invoke<PersonaFile>("user_md_get"),
  userMdSet: (text: string) => invoke<void>("user_md_set", { text }),
  memoryDelete: (id: number) => invoke<void>("memory_delete", { id }),
  memorySearch: (scope: Scope, query: string, visibility?: MemoryVisibility | null) =>
    invoke<Memory[]>("memory_search", { scope, query, visibility: visibility ?? null, limit: 100 }),
  routinesList: (botId?: number | null) => invoke<Routine[]>("routines_list", { botId: botId ?? null }),
  routineCreate: (input: RoutineInput) => invoke<Routine>("routine_create", { input }),
  routineUpdate: (id: number, input: RoutineInput) => invoke<Routine>("routine_update", { id, input }),
  routineDelete: (id: number) => invoke<void>("routine_delete", { id }),
  schedulesList: (botId: number) => invoke<Schedule[]>("schedules_list", { botId }),
  scheduleCancel: (id: number) => invoke<Schedule>("schedule_cancel", { id }),
  discordStatus: (botId: number) => invoke<DiscordStatus>("discord_status", { botId }),
  discordTokenSet: (botId: number, token: string) => invoke<DiscordStatus>("discord_token_set", { botId, token }),
  discordTokenRemove: (botId: number) => invoke<void>("discord_token_remove", { botId }),
  discordReconnect: (botId: number) => invoke<DiscordStatus>("discord_reconnect", { botId }),
  tasksList: (botId: number | null, includeFinished: boolean) => invoke<Task[]>("tasks_list", { botId, includeFinished }),
  taskGet: (id: number) => invoke<Task>("task_get", { id }),
  taskSend: (id: number, text: string) => invoke<void>("task_send", { id, text }),
  taskTeam: (id: number) => invoke<TeamMember[]>("task_team", { id }),
  taskCancel: (id: number) => invoke<void>("task_cancel", { id }),
  reportsList: (botId: number | null, closed: number) => invoke<QueueEntry[]>("reports_list", { botId, closed }),
  /** One report, any status (a report card reads it). */
  reportGet: (id: number) => invoke<QueueEntry>("report_get", { id }),
  /** The card's 「破棄」: closes the report and its form; nobody is told. */
  reportDismiss: (id: number) => invoke<QueueEntry>("report_dismiss", { id }),
  /** Submits a report's form: a task's report's answers go straight to the task, a bot's own to the bot. The
   * first answer wins: a form that is no longer open refuses it (nothing is sent). */
  formAnswer: (id: number, answers: FormAnswer[]) => invoke<UserForm>("form_answer", { id, answers }),
  /** Sends the user's questions about some of a form's questions to its bot as the user's message: one bot turn, the form stays open. */
  formExplain: (id: number, asks: { id: string; text: string }[]) => invoke<void>("form_explain", { id, asks }),
  /** One form, any status. */
  formGet: (id: number) => invoke<UserForm>("form_get", { id }),
  /** Open forms of the bot (null = every bot), oldest first: the form panel. */
  formsList: (botId: number | null) => invoke<UserForm[]>("forms_list", { botId }),
  /** The approvals MCP servers wait for, oldest first: the top of the form panel. */
  mcpApprovals: () => invoke<McpApproval[]>("mcp_approvals"),
  /** The user's answer; `content` is keyed by elicitation (only `accept` sends it). */
  mcpApprovalAnswer: (id: number, action: McpAction, content: Record<string, Record<string, unknown>>) => invoke<void>("mcp_approval_answer", { id, action, content }),
  /** 「破棄」 on a quick form: closes it unanswered; the bot is not told. */
  formDismiss: (id: number) => invoke<UserForm>("form_dismiss", { id }),

  /** Empty while the core has no `projects_list` (U1 can land before R1). */
  projectsList: () =>
    invoke<Record<string, unknown>[]>("projects_list").then((rs) => rs.map(toProjectRow), (e) => (isMissingCommand(e) ? [] : Promise.reject(e))),
  /** null while the core lacks the command; `project_create` still validates. */
  projectCheck: (path: string) =>
    invoke<Record<string, unknown>>("project_check", { path }).then(toCheck, (e) => (isMissingCommand(e) ? null : Promise.reject(e))),
  projectCreate: (path: string, name?: string | null) => invoke<Record<string, unknown>>("project_create", { path, name: name || null }).then(toCreated),
  projectUpdate: (id: number, patch: ProjectPatch) => invoke<Record<string, unknown>>("project_update", { id, patch }).then(toProjectRow),
  projectDelete: (id: number) => invoke<void>("project_delete", { id }),
  devServersList: () => invoke<DevServer[]>("dev_servers_list"),
  devServerConfigs: (projectId: number) => invoke<DevServerConfig[]>("dev_server_configs", { projectId }),
  /** `id` null adds one. */
  devServerSave: (projectId: number, id: number | null, spec: DevServerSpec) => invoke<DevServerConfig>("dev_server_save", { projectId, id, spec }),
  devServerDelete: (id: number) => invoke<void>("dev_server_delete", { id }),
  devServerStart: (projectId: number, name: string) => invoke<void>("dev_server_start", { projectId, name }),
  devServerStop: (projectId: number, name: string) => invoke<void>("dev_server_stop", { projectId, name }),
  devServerRestart: (projectId: number, name: string) => invoke<void>("dev_server_restart", { projectId, name }),
  /** The last `lines` lines of its log; null when it has none. */
  devServerLog: (projectId: number, name: string, lines: number) => invoke<string | null>("dev_server_log", { projectId, name, lines }),
  /** Slow (walks the worktrees). null while the core lacks the command (S1 adds it). */
  worktreeSizes: (projectId: number) =>
    invoke<WorktreeSizes>("worktree_sizes", { projectId }).catch((e) => (isMissingCommand(e) ? null : Promise.reject(e))),

  skillsList: () => invoke<SkillEntry[]>("skills_list"),
  skillSetDisabled: (id: number, disabled: boolean) => invoke<void>("skill_set_disabled", { id, disabled }),
  skillSetPinned: (id: number, pinned: boolean) => invoke<void>("skill_set_pinned", { id, pinned }),
  /** The lock (design-skills 7.4): never put away automatically. Only set here. */
  skillSetLocked: (id: number, locked: boolean) => invoke<void>("skill_set_locked", { id, locked }),
  /** SKILL.md as it is and the other files; not counted as a read. */
  skillPeek: (id: number) => invoke<{ text: string; files: string[] }>("skill_peek", { id }),
  /** Renames a skill (design-skills 7.8): its directory, its frontmatter and what other skills call it. */
  skillRename: (id: number, name: string) => invoke<void>("skill_rename", { id, name }),
  skillOpen: (id: number) => invoke<void>("skill_open", { id }),
  skillsSettings: () => invoke<SkillsSettings>("skills_settings"),
  skillsSetExternal: (path: string, on: boolean) => inOrder("skills_set_external", () => invoke<void>("skills_set_external", { path, on })),
  skillsSetLockNewExternal: (on: boolean) => invoke<void>("skills_set_lock_new_external", { on }),
  /** `botId` null = a global skill, every bot sees it; otherwise that bot's own. */
  skillCreate: (botId: number | null, name: string, description: string, body: string) => invoke<void>("skill_create", { botId, name, description, body }),
  /** Deletes an archived skill for good. */
  skillPurge: (id: number) => invoke<void>("skill_purge", { id }),
  skillsReviewStats: () => invoke<SkillReviewStats>("skills_review_stats"),
  skillsProjectSwitches: () => invoke<SkillProjectSwitch[]>("skills_project_switches"),
  skillProjectSetAutofix: (projectId: number, on: boolean) => invoke<void>("skill_project_set_autofix", { projectId, on }),
  skillMoveToShared: (id: number) => invoke<void>("skill_move_to_shared", { id }),
  skillsCuration: () => invoke<Curation>("skills_curation"),
  skillsCurationSetDays: (staleDays: number, archiveDays: number) => invoke<void>("skills_curation_set_days", { staleDays, archiveDays }),
  /** "Curate now"; `dryRun` only reports what it would do. */
  skillsCurateNow: (dryRun: boolean) => invoke<CurationReport>("skills_curate_now", { dryRun }),
  skillRestore: (id: number) => invoke<void>("skill_restore", { id }),
  /** Restores everything the last pass put away; returns what could not go back. */
  skillsRestorePass: () => invoke<CurationFailed[]>("skills_restore_pass"),
  /** Opens the global skills directory in the system's file manager (made if missing) and returns its path. */
  skillsOpenGlobal: () => invoke<string>("skills_open_global"),

  forgetStart: (botId: number | null, target: string) => invoke<number>("forget_start", { botId, target }),
  forgetList: () => invoke<ForgetJob[]>("forget_list"),
  forgetGet: (id: number) => invoke<ForgetJob>("forget_get", { id }),
  forgetPreview: (id: number) => invoke<PreviewItem[]>("forget_preview", { id }),
  forgetApply: (id: number) => invoke<void>("forget_apply", { id }),
  forgetDiscard: (id: number) => invoke<void>("forget_discard", { id }),

  settingsGet: <T,>(key: string) => invoke<T | null>("settings_get", { key }),
  settingsSet: (key: string, value: unknown) => inOrder(`settings_set:${key}`, () => invoke<void>("settings_set", { key, value })),
  openLink: (url: string) => invoke<void>("open_link", { url }),

  statsOverview: (filter: StatsFilter) => invoke<Totals>("stats_overview", { filter }),
  statsCalendar: (from: number, to: number) => invoke<CalendarInterval[]>("stats_calendar", { from, to }),
  statsHeatmap: (filter: StatsFilter, edges: number[]) => invoke<HeatCell[]>("stats_heatmap", { filter, edges }),
  statsTimeSeries: (filter: StatsFilter, bucketMs: number) => invoke<SeriesPoint[]>("stats_time_series", { filter, bucketMs }),
  statsBreakdown: (filter: StatsFilter, by: BreakdownBy) => invoke<BreakdownRow[]>("stats_breakdown", { filter, by }),
  statsBreakdownSeries: (filter: StatsFilter, by: BreakdownBy, bucketMs: number) =>
    invoke<BreakdownPoint[]>("stats_breakdown_series", { filter, by, bucketMs }),
  statsTools: (filter: StatsFilter) => invoke<ToolStats[]>("stats_tools", { filter }),
  statsLoad: (from: number | null, bucketMs: number) => invoke<Load>("stats_load", { from, bucketMs }),
  statsLeaderboard: (filter: StatsFilter) => invoke<LeaderboardRow[]>("stats_leaderboard", { filter }),
  statsProjects: (filter: StatsFilter) => invoke<ProjectCompareRow[]>("stats_projects", { filter }),
  statsCache: (filter: StatsFilter) => invoke<CacheDiagnostics>("stats_cache", { filter }),
  statsContext: (threadId: number, filter: StatsFilter) => invoke<ContextPoint[]>("stats_context", { threadId, filter }),
  statsProviderHealth: (filter: StatsFilter) => invoke<ProviderHealth[]>("stats_provider_health", { filter }),
  statsUsageLimits: () => invoke<UsageLimits>("stats_usage_limits"),
  statsBudgets: () => invoke<BudgetStatus[]>("stats_budgets"),
  targetSizeOver: () => invoke<TargetOver[]>("target_size_over"),
  statsMemory: (filter: StatsFilter) => invoke<MemoryStats>("stats_memory", { filter }),
  statsRequests: (filter: StatsFilter, limit: number, offset: number) => invoke<RequestRow[]>("stats_requests", { filter, limit, offset }),
  statsRequestDetail: (id: number) => invoke<[RequestRow, ToolCallRow[]] | null>("stats_request_detail", { id }),
  statsExportCsv: (table: "requests" | "tool_calls", filter: StatsFilter) => invoke<string>("stats_export_csv", { table, filter }),
  exportOtlpNow: () => invoke<number>("export_otlp_now"),
  quotaFetch: () => invoke<QuotaStatus[]>("quota_fetch"),
  notifyTest: (channel: "os" | "discord") => invoke<void>("notify_test", { channel }),
  badgeTest: (count: number) => invoke<void>("badge_test", { count }),
};

// ---------- stats ----------
/** Activity calendar block. start/end are clipped to the queried range; span_* are the real bounds (unix ms). */
export interface CalendarInterval {
  kind: "task" | "main"; bot_id: number | null; bot_name: string | null; project_id: number | null; project_name: string | null;
  task_id: number | null; title: string; start: number; end: number; span_start: number; span_end: number;
  status: string; running: boolean; model: string | null; role: string | null;
  requests: number; input_tokens: number; output_tokens: number; cost: number | null; cost_unknown_count?: number;
}
/** Heatmap cell between two of the edges sent (unix ms). `reported`: false outside the first record to now. */
export interface HeatCell {
  start: number; end: number; reported: boolean; agents: number; tokens: number; cost: number | null; requests: number; cost_unknown_count?: number;
}
export interface StatsFilter {
  from?: number | null; to?: number | null; project_id?: number | null; bot_id?: number | null;
  model?: string | null; provider?: string | null; thread_kind?: string | null;
}
export interface Totals {
  requests: number; errors: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number;
  cost: number | null; cost_unknown_count: number; cost_no_cache: number | null; cache_savings: number | null; cache_read_rate: number; error_rate: number;
  avg_ttft_ms: number | null; avg_duration_ms: number | null; output_tokens_per_s: number; premium_equivalent: number;
  /** Parts of `cost`. */
  cost_input: number | null; cost_output: number | null; cost_cache_read: number | null; cost_cache_write: number | null;
}
export type SeriesPoint = Totals & { ts: number };
export type BreakdownBy = "model" | "provider" | "project" | "bot" | "thread_kind";
export type BreakdownRow = Totals & { key: string; label: string | null };
/** One group in one time bucket (`key` as in `BreakdownRow`). */
export type BreakdownPoint = Totals & { ts: number; key: string };
export interface ToolStats {
  tool: string; calls: number; errors: number; error_rate: number; p50_ms: number | null; p95_ms: number | null;
  avg_args_chars: number; avg_result_chars: number; max_result_chars: number; truncation_rate: number;
}
/** One bucket of the load tab: the largest values it saw (`waits`: the sum, ms by command). `null` = no sample. */
export interface LoadPoint {
  ts: number; rss_bytes: number | null; history_bytes: number | null;
  /** Agent loops running at the bucket's busiest sample, by thread kind. */
  agents: Record<string, number>; tools: number; waits: Record<string, number>;
}
/** Time and peak resident memory of one tool's calls; the peaks are `null` when none was measured. */
export interface ToolSummary {
  tool: string; calls: number; total_ms: number; max_ms: number; measured: number;
  max_peak_rss_bytes: number | null; avg_peak_rss_bytes: number | null;
}
export interface WaitSummary { command: string; runs: number; waited: number; total_ms: number; max_ms: number }
export interface Load {
  points: LoadPoint[]; rss_latest: number | null; agents_avg: number | null; tools: ToolSummary[]; waits: WaitSummary[];
}
/** Finished tasks of one model and effort. `null` = nothing reported (never 0). The usage averages are over `measured` tasks. */
/** `project`: recorded with a project; `unassigned`: task threads without one; `bot`: the bots' own work. */
export interface ProjectCompareRow extends Totals {
  group: "project" | "unassigned" | "bot"; project_id: number | null; label: string | null;
  tasks: number; merged_tasks: number; model_ms: number; work_ms: number;
}
export interface LeaderboardRow {
  model: string; effort: string | null; tasks: number; done: number; failed: number; cancelled: number;
  success_rate: number; avg_duration_ms: number | null; measured: number; avg_requests: number | null;
  avg_input_tokens: number | null; avg_output_tokens: number | null; avg_cost: number | null; cost_unknown_count: number;
}
export interface CacheDiagnostics {
  breaks: { section: string; count: number; miss_cost: number | null; cost_unknown_count: number }[];
  miss_cost_total: number | null; miss_cost_unknown_count: number;
  by_epoch: { bot_id: number | null; thread_id: number | null; epoch: number | null; requests: number; cache_read_rate: number; miss_cost: number | null; cost_unknown_count: number }[];
  compactions: { request_id: number; thread_id: number; ts: number; gap_ms: number | null; warm: boolean }[];
}
export interface ContextPoint {
  request_id: number; ts: number; epoch: number | null; sections: Record<string, number>; prompt_tokens: number;
  context_window: number; utilization: number; compacted: boolean;
}
export interface ProviderHealth {
  provider: string; requests: number; http_429: number; http_5xx: number; auth_errors: number; network_errors: number; other_errors: number;
  rate_429: number; rate_5xx: number; retries: number; avg_ttft_ms: number | null; p50_duration_ms: number | null; p95_duration_ms: number | null;
}
export interface QuotaStatus {
  provider: string; window: string; used_fraction: number; resets_at: number | null; ts: number;
  burn_per_hour: number | null; exhausts_at: number | null; exhausts_before_reset: boolean | null;
  /** The provider refuses requests in this window until `resets_at`. */
  limited: boolean;
  /** `resets_at` has passed: the window has reset since the snapshot. */
  stale: boolean;
}
export type RateLimitDimension = "requests" | "tokens" | "input_tokens" | "output_tokens";
/** `stale`: `reset_at` has passed, so `used_fraction` no longer describes the current window. */
export interface RateLimitWindow {
  dimension: RateLimitDimension; limit: number | null; remaining: number | null; used_fraction: number | null;
  reset_at: number | null; ts: number; stale: boolean;
}
export interface RateLimitStatus { provider: string; model: string; windows: RateLimitWindow[] }
export interface UsageLimits { quota: QuotaStatus[]; rate_limits: RateLimitStatus[] }
export interface TargetOver { name: string; path: string; gb: number; limit_gb: number }
export interface BudgetStatus { scope: "daily" | "monthly"; period_start: number; limit_usd: number; spent_usd: number | null; exceeded: boolean | null; cost_unknown_count?: number; cost_known_count?: number }
export interface MemoryStats { ops: { op: string; layer: string | null; n: number }[]; layers: [string, number][]; search_hit_rate: number; forget_runs: number }
export interface RequestRow {
  id: number; ts: number; thread_id: number | null; epoch: number | null; thread_kind: string; bot_id: number | null; project_id: number | null;
  provider: string; model: string; api: string; stop_reason: string; error_kind: string | null;
  http_status: number | null; retries: number; duration_ms: number; ttft_ms: number | null; input_tokens: number; output_tokens: number;
  cache_read_tokens: number; cache_write_tokens: number; cost_input: number | null; cost_output: number | null; cost_cache_read: number | null;
  cost_cache_write: number | null; cost_total: number | null; cost_no_cache: number | null; context_window: number; sections: Record<string, number>;
  prefix_hashes: Record<string, string>; cache_break: string | null; cache_miss_cost: number | null;
}
export interface ToolCallRow { id: number; ts: number; tool: string; duration_ms: number; is_error: boolean; args_chars: number; result_chars: number; truncated: boolean }
