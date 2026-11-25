import { useEffect, useRef, useState } from "react";
import { api, BUILTIN_ROLES, EFFORTS, type Bot, type BotInput, type Effort, type ModelRoles, type Routine, type RoutineInput } from "../api";
import { Avatar, AvatarInput, Icon, ModelPicker, UsageBadge, useToast } from "../components";
import { attempt, fmtTime, useAsync, useCoreEvent } from "../util";
import { MemoryView } from "./Memory";
import { SoulEditor } from "./Persona";
import { ReportsView, useOpenReports } from "./Reports";
import { BotTasks } from "./TaskView";
import { Composer, ThreadLog } from "./Transcript";

type Tab = "chat" | "tasks" | "reports" | "memory" | "routines" | "edit";

export function BotView({ botId, onChanged, onDeleted, onForget, onOpenTask }: { botId: number; onChanged: () => void; onDeleted: () => void; onForget: () => void; onOpenTask: (taskId: number) => void }) {
  const [tab, setTab] = useState<Tab>("chat");
  const bot = useAsync(() => api.botGet(botId), [botId]);
  const toast = useToast();
  const openReports = useOpenReports(botId);
  useCoreEvent((e) => {
    if (e.type === "bot_status" && e.bot_id === botId) bot.setData((b) => b && { ...b, status: e.status as Bot["status"] });
  });
  if (bot.error) return <div className="page error">{bot.error}</div>;
  const b = bot.data;
  if (!b) return <div className="page muted">Loading…</div>;

  const setModel = (model: string) =>
    attempt(async () => {
      bot.setData(await api.botUpdate(b.id, { ...b, model }));
      onChanged();
    }, toast.error);

  return (
    <div className="bot-view">
      <header className="view-head">
        <Avatar avatar={b.avatar} name={b.name} status={b.status} size={36} />
        <div className="head-title">
          <h2 className="ellipsis" title={b.name}>{b.name}</h2>
          <div className="muted small ellipsis">{b.title} · {b.status}</div>
        </div>
        <div className="spacer" />
        <UsageBadge modelRef={b.model} />
        <ModelPicker value={b.model} onChange={setModel} />
        <div className="tabs" role="tablist">
          {([["chat", "comments"], ["tasks", "list-check"], ["reports", "memo"], ["memory", "brain"], ["routines", "calendar-clock"], ["edit", "pencil"]] as [Tab, string][]).map(([t, icon]) => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
              <Icon name={icon} /> {t}
              {t === "reports" && openReports > 0 && <span className="tab-badge" title={`${openReports} open`}>{openReports}</span>}
            </button>
          ))}
        </div>
        <button className="ghost" onClick={onForget} title="Forget memories of this bot"><Icon name="broom" /> forget…</button>
      </header>
      {tab === "chat" && <Chat bot={b} />}
      {tab === "tasks" && <BotTasks botId={b.id} onOpen={onOpenTask} />}
      {tab === "reports" && <ReportsView botId={b.id} onOpenTask={onOpenTask} />}
      {tab === "memory" && <MemoryView scope={{ kind: "bot", id: b.id }} />}
      {tab === "routines" && <Routines botId={b.id} />}
      {tab === "edit" && (
        <div className="page">
          <BotEditor bot={b} onSaved={(nb) => { bot.setData(nb); onChanged(); toast.push({ title: "Saved", kind: "info" }); }} />
          <hr />
          <SoulEditor botId={b.id} />
          <hr />
          <button
            className="danger"
            onClick={() => toast.ask(`Delete bot ${b.name} and its thread and memories?`).then((ok) => ok && attempt(async () => { await api.botDelete(b.id); onDeleted(); }, toast.error))}
          >
            <Icon name="trash" /> Delete bot
          </button>
        </div>
      )}
    </div>
  );
}

// ---------- chat ----------
// Last prewarm time per bot id; module-level so remounting the chat keeps the throttle.
const lastWarm = new Map<number, number>();

function Chat({ bot }: { bot: Bot }) {
  const toast = useToast();
  const busy = ["thinking", "working"].includes(bot.status);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  // Anthropic prompt-cache warmup (TTL 5 min). Skipped while a turn runs: the turn itself warms the cache.
  const prewarm = (minGapMs: number) => {
    if (busyRef.current) return;
    const now = Date.now();
    if (now - (lastWarm.get(bot.id) ?? 0) < minGapMs) return;
    lastWarm.set(bot.id, now);
    api.botPrewarm(bot.id).catch(() => {});
  };
  // Open/focus: at most once a minute.
  const prewarmOnAttention = () => prewarm(60_000);

  useEffect(() => {
    prewarmOnAttention();
    window.addEventListener("focus", prewarmOnAttention);
    return () => window.removeEventListener("focus", prewarmOnAttention);
  }, [bot.id]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="chat">
      <ThreadLog threadId={bot.thread_id} />
      <Composer
        placeholder={`Message ${bot.name}…`}
        onSend={(text) => attempt(() => api.botSend(bot.id, text), toast.error)}
        onStop={busy ? () => api.botCancel(bot.id) : undefined}
        onFocus={prewarmOnAttention}
        // Typing: at most once per 4 min per bot, so the cache stays warm within its 5 min TTL.
        onType={() => prewarm(240_000)}
      />
    </div>
  );
}

// ---------- routines ----------
function Routines({ botId }: { botId: number }) {
  const list = useAsync(() => api.routinesList(botId), [botId]);
  const [edit, setEdit] = useState<{ id: number | null; input: RoutineInput } | null>(null);
  const toast = useToast();
  const save = () =>
    edit &&
    attempt(async () => {
      if (edit.id == null) await api.routineCreate(edit.input);
      else await api.routineUpdate(edit.id, edit.input);
      setEdit(null);
      list.reload();
    }, toast.error);
  const toggle = (r: Routine) =>
    attempt(async () => {
      await api.routineUpdate(r.id, { bot_id: r.bot_id, cron: r.cron, prompt: r.prompt, enabled: !r.enabled });
      list.reload();
    }, toast.error);
  return (
    <div className="page">
      <div className="row">
        <h3>Routines</h3>
        <div className="spacer" />
        <button onClick={() => setEdit({ id: null, input: { bot_id: botId, cron: "0 9 * * *", prompt: "", enabled: true } })}><Icon name="plus" /> New routine</button>
      </div>
      {list.error && <div className="error">{list.error}</div>}
      {list.data?.map((r) => (
        <div key={r.id} className="card row">
          <input type="checkbox" checked={r.enabled} onChange={() => toggle(r)} title="enabled" />
          <code>{r.cron}</code>
          <div className="grow pre">{r.prompt}</div>
          <span className="muted small">last {fmtTime(r.last_run_at)}</span>
          <button className="ghost" onClick={() => setEdit({ id: r.id, input: { bot_id: r.bot_id, cron: r.cron, prompt: r.prompt, enabled: r.enabled } })}><Icon name="pencil" /> Edit</button>
          <button className="ghost danger" onClick={() => attempt(async () => { await api.routineDelete(r.id); list.reload(); }, toast.error)}><Icon name="trash" /> Delete</button>
        </div>
      ))}
      {list.data?.length === 0 && <p className="muted">No routines. Routines send a prompt to this bot on a cron schedule.</p>}
      {edit && (
        <div className="card form">
          <label>Cron (5 or 6 fields)<input value={edit.input.cron} onChange={(e) => setEdit({ ...edit, input: { ...edit.input, cron: e.target.value } })} /></label>
          <label>Prompt<textarea rows={4} value={edit.input.prompt} onChange={(e) => setEdit({ ...edit, input: { ...edit.input, prompt: e.target.value } })} /></label>
          <div className="row end">
            <button className="ghost" onClick={() => setEdit(null)}>Cancel</button>
            <button onClick={save}><Icon name="disk" /> Save</button>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- editor ----------
export function BotEditor({ bot, onSaved }: { bot?: Bot; onSaved: (b: Bot) => void }) {
  const [f, setF] = useState<BotInput>(
    bot
      ? { name: bot.name, title: bot.title, avatar: bot.avatar, role_prompt: bot.role_prompt, model: bot.model, tools: bot.tools, tools_tasks_only: bot.tools_tasks_only, model_roles: bot.model_roles }
      : { name: "", title: "", avatar: "", role_prompt: "", model: "", tools: [], tools_tasks_only: false, model_roles: {} },
  );
  const tools = useAsync(api.toolNames, []);
  const toast = useToast();
  const set = (patch: Partial<BotInput>) => setF({ ...f, ...patch });
  const allTools = f.tools.length === 0;
  const toggleTool = (t: string) => {
    const cur = allTools ? (tools.data ?? []) : f.tools;
    const nextTools = cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t];
    set({ tools: nextTools.length === (tools.data ?? []).length ? [] : nextTools });
  };
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        attempt(async () => onSaved(bot ? await api.botUpdate(bot.id, f) : await api.botCreate(f)), toast.error);
      }}
    >
      <div className="row">
        <label className="grow">Name<input required value={f.name} onChange={(e) => set({ name: e.target.value })} /></label>
        <label className="grow">Title<input value={f.title} onChange={(e) => set({ title: e.target.value })} /></label>
      </div>
      <AvatarInput value={f.avatar} name={f.name} onChange={(avatar) => set({ avatar })} />
      <RolesEditor model={f.model} roles={f.model_roles} onModel={(model) => set({ model })} onRoles={(model_roles) => set({ model_roles })} />
      <label>Role prompt<textarea rows={6} value={f.role_prompt} onChange={(e) => set({ role_prompt: e.target.value })} /></label>
      <div>
        <div className="muted small">
          Coding tools (none checked = all). {f.tools_tasks_only
            ? "Applied to: this bot's tasks (sub-agents) only. The bot's own chat orchestrates without file or shell tools."
            : "Applied to: this bot's own chat and its tasks (sub-agents)."}{" "}
          The bot's chat always has the memory and task tools; tasks always have memory_search and task_progress.
        </div>
        <div className="row wrap">
          {tools.data?.map((t) => (
            <label key={t} className="check"><input type="checkbox" checked={allTools || f.tools.includes(t)} onChange={() => toggleTool(t)} /> {t}</label>
          ))}
        </div>
        <label className="check"><input type="checkbox" checked={f.tools_tasks_only} onChange={(e) => set({ tools_tasks_only: e.target.checked })} /> Tasks only: keep these tools out of the bot's own chat (it delegates file and shell work to tasks)</label>
      </div>
      <div className="row end">
        <button type="submit" disabled={!f.name || !f.model}><Icon name={bot ? "disk" : "plus"} /> {bot ? "Save" : "Create bot"}</button>
      </div>
    </form>
  );
}

// ---------- model roles ----------
const ROLE_HINT: Record<string, string> = {
  default: "this bot's own chat, its tasks without a role, its projects' workers",
  slow: "strong and deep: hard reasoning, design",
  smol: "cheap and fast: simple or mechanical work, background memory passes",
  image: "image generation: the image_generate tool (image models only)",
};
const isBuiltin = (n: string) => (BUILTIN_ROLES as readonly string[]).includes(n);

/** Effort picker for one role: only the levels its model serves (every level while that is unknown), with
 * `off` where the model can stop thinking. A stored level the model does not serve stays listed; the router
 * steps it down to a served one, and runs `off` at the lowest level on a model that always reasons. */
function EffortSelect({ modelRef, value, label, unset, onChange }: {
  modelRef: string; value: Effort | null; label: string; unset: string; onChange: (e: Effort | null) => void;
}) {
  const { data } = useAsync(() => (modelRef ? api.catalogGet(modelRef) : Promise.resolve(null)), [modelRef]);
  const served: readonly Effort[] = data ? data.efforts : EFFORTS;
  const shown = EFFORTS.filter((e) => served.includes(e) || e === value);
  const none = data != null && data.efforts.length === 0;
  return (
    <select
      value={value ?? ""}
      aria-label={label}
      title={none ? "This model takes no reasoning effort" : undefined}
      onChange={(e) => onChange((e.target.value || null) as Effort | null)}
    >
      <option value="">{unset}</option>
      {shown.map((e) => <option key={e} value={e}>{effortLabel(e, served.includes(e))}</option>)}
    </select>
  );
}

function effortLabel(e: Effort, served: boolean): string {
  if (e === "off") return served ? "off (no thinking)" : "off (always reasons, runs at the lowest level)";
  return served ? e : `${e} (not served, stepped down)`;
}

/** The bot's role → model table. The `default` row's model is the bot's model itself (`onModel`). */
function RolesEditor({ model, roles, onModel, onRoles }: { model: string; roles: ModelRoles; onModel: (m: string) => void; onRoles: (r: ModelRoles) => void }) {
  const [name, setName] = useState("");
  const names = [...BUILTIN_ROLES, ...Object.keys(roles).filter((n) => !isBuiltin(n))];
  const update = (n: string, patch: { model?: string | null; effort?: Effort | null }) => {
    const spec = { ...roles[n], ...patch };
    const clean = Object.fromEntries(Object.entries(spec).filter(([, v]) => v != null));
    onRoles({ ...roles, [n]: clean });
  };
  const remove = (n: string) => onRoles(Object.fromEntries(Object.entries(roles).filter(([k]) => k !== n)));
  const add = () => {
    const n = name.trim();
    if (!n || names.includes(n)) return;
    onRoles({ ...roles, [n]: {} });
    setName("");
  };
  return (
    <div>
      <div className="muted small">
        Model roles. The bot picks a role when it creates a task; the role sets the task's model and reasoning effort. Unset fields fall back to
        <code> default</code>, whose model is this bot's model. Effort maps to Anthropic thinking, OpenAI/Codex reasoning effort and Gemini
        thinking; each list shows the levels the role's model serves, <code>off</code> turns thinking off where the model allows it, and models without reasoning ignore it.
      </div>
      {names.map((n) => {
        const spec = roles[n] ?? {};
        const isDefault = n === "default";
        // The image role never falls back to a chat model (image_generate fails until one is picked).
        const isImage = n === "image";
        const value = isDefault ? model || null : (spec.model ?? null);
        return (
          <div key={n} className="row role-row">
            <div className="role-name">
              <b>{n}</b>
              {ROLE_HINT[n] && <div className="muted small">{ROLE_HINT[n]}</div>}
            </div>
            <ModelPicker
              value={value}
              kind={isImage ? "image" : undefined}
              placeholder={isDefault ? "pick the bot's model" : isImage ? "pick an image model" : "default role's model"}
              onChange={(ref) => (isDefault ? onModel(ref) : update(n, { model: ref }))}
            />
            {!isDefault && spec.model && <button type="button" className="ghost small" title={isImage ? "Clear the image model" : "Use the default role's model"} onClick={() => update(n, { model: null })}><Icon name="undo" /> reset</button>}
            {!isImage && <label className="row">
              <Icon name="brain" />
              <EffortSelect
                modelRef={isDefault ? model : (spec.model ?? model)}
                value={spec.effort ?? null}
                label={`${n} reasoning effort`}
                unset={isDefault ? "unset (no reasoning request)" : "same as default"}
                onChange={(effort) => update(n, { effort })}
              />
            </label>}
            {!isBuiltin(n) && <button type="button" className="ghost danger small" aria-label={`Remove role ${n}`} title="Remove" onClick={() => remove(n)}><Icon name="trash" /></button>}
          </div>
        );
      })}
      <div className="row">
        <input
          placeholder="custom role name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
          autoComplete="off"
        />
        <button type="button" disabled={!name.trim() || names.includes(name.trim())} onClick={add}><Icon name="plus" /> Add role</button>
      </div>
    </div>
  );
}
