import { useEffect, useRef, useState } from "react";
import { AutoSave } from "../autosave";
import { CommitInput, required, useAutoSave } from "../fields";
import { api, BUILTIN_ROLES, EFFORTS, roleModelKind, roleTakesEffort, type Bot, type BotInput, type Effort, type ModelRoles, type Queued, type Routine, type RoutineInput, type Schedule, type Scope, type SlashBuiltin, type SlashDone } from "../api";
import { Avatar, AvatarInput, Icon, ModelPicker, UsageBadge, useUi } from "../components";
import { t } from "../i18n";
import { attempt, errText, fmtTime, useAsync, useCoreEvent } from "../util";
import { DiscordSettings } from "./Discord";
import { MemoryView } from "./Memory";
import { SoulEditor } from "./Persona";
import { BotTasks } from "./TaskView";
import { Composer, ThreadLog } from "./Transcript";

export type BotTab = "chat" | "tasks" | "memory" | "routines" | "edit";

/** `onOpenScreen`: a slash command (`/settings`, `/stats`, `/usage`) opens that screen. */
export function BotView({ botId, tab, onTabChange, bots, onChanged, onDeleted, onForget, onOpenTask, onOpenScreen }: { botId: number; tab: BotTab; onTabChange: (tab: BotTab) => void; bots: Bot[]; onChanged: () => void; onDeleted: () => void; onForget: () => void; onOpenTask: (taskId: number) => void; onOpenScreen: (screen: SlashBuiltin) => void }) {
  const bot = useAsync(() => api.botGet(botId), [botId]);
  const ui = useUi();
  useCoreEvent((e) => {
    if (e.type === "bot_status" && e.bot_id === botId) bot.setData((b) => b && { ...b, status: e.status as Bot["status"] });
    if (e.type === "bot_changed" && e.bot_id === botId) bot.reload();
  });
  if (bot.error) return <div className="page error">{bot.error}</div>;
  const b = bot.data;
  if (!b) return <div className="page muted">{t.common.loading}</div>;

  const setModel = (model: string) => {
    bot.setData({ ...b, model });
    const q = botQueue(b.id, ui);
    q.stage({ model });
    void q.flush();
  };

  return (
    <div className="bot-view">
      <header className="view-head">
        <Avatar avatar={b.avatar} name={b.name} status={b.status} size={36} />
        <div className="head-title">
          <h2 className="ellipsis" title={b.name}>{b.name}</h2>
          <div className="muted small ellipsis">{b.title}{t.common.sep}{t.botStatus[b.status]}</div>
        </div>
        <div className="spacer" />
        <UsageBadge modelRef={b.model} />
        <ModelPicker value={b.model} onChange={setModel} />
        <div className="tabs" role="tablist">
          {([["chat", "comments"], ["tasks", "list-check"], ["memory", "brain"], ["routines", "calendar-clock"], ["edit", "pencil"]] as [BotTab, string][]).map(([k, icon]) => (
            <button key={k} role="tab" aria-selected={tab === k} onClick={() => onTabChange(k)}>
              <Icon name={icon} /> {t.bot.tabs[k]}
            </button>
          ))}
        </div>
        <button className="ghost" onClick={onForget} title={t.bot.forgetTitle}><Icon name="broom" /> {t.bot.forget}</button>
      </header>
      {tab === "chat" && <Chat bot={b} bots={bots} onOpenScreen={onOpenScreen} onOpenTask={onOpenTask} />}
      {tab === "tasks" && <BotTasks bot={b} onOpen={onOpenTask} />}
      {tab === "memory" && <BotMemory bot={b} />}
      {tab === "routines" && <Routines botId={b.id} />}
      {tab === "edit" && (
        <div className="page">
          <BotEditor key={b.id} bot={b} onSaved={(nb) => { bot.setData(nb); onChanged(); }} />
          <SoulEditor key={b.id} botId={b.id} />
          <DiscordSettings key={b.id} botId={b.id} botName={b.name} />
          <hr />
          <div className="row">
            <button onClick={() => ui.ask(t.bot.confirmDelete(b.name)).then((ok) => ok && attempt(async () => { botSaves.get(b.id)?.discard(); await api.botDelete(b.id); onDeleted(); }, ui.error))}>
              <Icon name="trash" /> {t.bot.deleteBot}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- memory ----------
/** The bot's memory, and beside it the memory of each project it leads. Every project's memory, led or not, is in Settings › projects. */
function BotMemory({ bot }: { bot: Bot }) {
  const projects = useAsync(api.projectsList, []);
  const [scope, setScope] = useState<Scope>({ kind: "bot", id: bot.id });
  const led = (projects.data ?? []).filter((p) => p.archived_at == null && p.bot_id === bot.id);
  const targets: [Scope, string, string][] = [[{ kind: "bot", id: bot.id }, bot.name, "robot"], ...led.map((p): [Scope, string, string] => [{ kind: "project", id: p.id }, p.name, "folder"])];
  return (
    <>
      {led.length > 0 && (
        <div className="tabs pad-x memory-targets" role="tablist">
          {targets.map(([s, name, icon]) => (
            <button key={`${s.kind}:${s.id}`} role="tab" aria-selected={scope.kind === s.kind && scope.id === s.id} onClick={() => setScope(s)}><Icon name={icon} /> {name}</button>
          ))}
        </div>
      )}
      <MemoryView key={`${scope.kind}:${scope.id}`} scope={scope} />
    </>
  );
}

// ---------- chat ----------
// Last prewarm time per bot id; module-level so remounting the chat keeps the throttle.
const lastWarm = new Map<number, number>();

/** What a built-in slash command did, shown under the message box; a screen command opens its screen instead. */
function slashDoneText(done: SlashDone, open: (screen: SlashBuiltin) => void): string | true {
  switch (done.kind) {
    case "compacted":
      return t.slash.compacted;
    case "nothing_to_compact":
      return t.slash.nothingToCompact;
    case "consolidated": {
      const r = done.report;
      return `${t.memory.consolidated}: ${t.memory.consolidatedBody(r.merged, r.rewritten, r.retitled, r.demoted, r.promoted, !!r.user_md, r.log_id)}`;
    }
    case "open":
      open(done.builtin);
      return true;
  }
}

function Chat({ bot, bots, onOpenScreen, onOpenTask }: { bot: Bot; bots: Bot[]; onOpenScreen: (screen: SlashBuiltin) => void; onOpenTask: (taskId: number) => void }) {
  const ui = useUi();
  // limited: a turn waits for a usage limit; Stop ends the wait, and a prewarm would only be refused.
  const busy = ["thinking", "working", "limited"].includes(bot.status);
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

  // Messages sent with Ctrl/Cmd+Enter while the bot works wait here for their turn.
  const [queued, setQueued] = useState<Queued[]>([]);
  // Reads can finish out of order: only the latest one's answer is kept.
  const queuedRead = useRef(0);
  const loadQueued = () => {
    const n = ++queuedRead.current;
    return api.botQueued(bot.id).then((q) => n === queuedRead.current && setQueued(q), (e) => n === queuedRead.current && ui.error(errText(e)));
  };
  useEffect(() => {
    setQueued([]);
    loadQueued();
  }, [bot.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useCoreEvent((e) => {
    if (e.type === "queue_changed" && e.bot_id === bot.id) loadQueued();
  });
  // Taken back, a queued message goes into the box (omp).
  const put = useRef<((texts: string[]) => void) | null>(null);
  const unqueue = (q: Queued) =>
    attempt(async () => {
      const text = await api.botUnqueue(bot.id, q.id);
      if (text != null) put.current?.([text]);
    }, ui.error);
  const stop = () =>
    attempt(async () => {
      const texts = await api.botCancel(bot.id);
      if (texts.length) put.current?.(texts);
    }, ui.error);

  return (
    <div className="chat">
      <ThreadLog threadId={bot.thread_id} bots={bots} botName={bot.name} onOpenTask={onOpenTask} queued={queued} onUnqueue={unqueue} />
      <Composer
        key={bot.id}
        draft={{ bot: bot.id }}
        placeholder={t.bot.message(bot.name)}
        onSend={async (text, mode) => {
          try {
            const done = await api.botSend(bot.id, text, mode);
            return done ? slashDoneText(done, onOpenScreen) : true;
          } catch (e) {
            ui.error(errText(e));
            return false;
          }
        }}
        slash={() => api.slashCommands(bot.id, null)}
        onStop={busy ? stop : undefined}
        put={put}
        hint={busy ? t.transcript.queueHint : undefined}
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
  const ui = useUi();
  /** Unsaved routines by id. */
  const q = useAutoSave<Record<number, RoutineInput>>(async (edits) => {
    // One routine the backend rejects (a bad schedule) does not hold back the others.
    const failed = (await Promise.allSettled(Object.entries(edits).map(([id, input]) => api.routineUpdate(Number(id), input)))).find((r) => r.status === "rejected");
    list.reload();
    if (failed) throw failed.reason;
  }, { merge: (a, b) => ({ ...a, ...b }) });
  /** A routine opened from the list saves each change: the schedule when it is left, the prompt once typing pauses. */
  const change = (input: RoutineInput, typing = false) => {
    if (!edit) return;
    const { id } = edit;
    // A field of a routine closed meanwhile (committed as it unmounts) leaves the open one alone.
    setEdit((cur) => (cur?.id === id ? { id, input } : cur));
    if (id == null) return;
    if (typing) q.schedule({ [id]: input });
    else {
      q.stage({ [id]: input });
      void q.flush();
    }
  };
  const open = (next: typeof edit) => {
    void q.flush();
    setEdit(next);
  };
  const create = () =>
    edit &&
    attempt(async () => {
      await api.routineCreate(edit.input);
      setEdit(null);
      list.reload();
    }, ui.error);
  const toggle = (r: Routine) =>
    attempt(async () => {
      const input = { bot_id: r.bot_id, cron: r.cron, prompt: r.prompt, enabled: !r.enabled };
      if (edit?.id === r.id) return change({ ...edit.input, enabled: input.enabled });
      await api.routineUpdate(r.id, input);
      list.reload();
    }, ui.error);
  return (
    <div className="page">
      <div className="row">
        <h3>{t.bot.routines}</h3>
        <div className="spacer" />
        <button onClick={() => open({ id: null, input: { bot_id: botId, cron: "0 9 * * *", prompt: "", enabled: true } })}><Icon name="plus" /> {t.bot.newRoutine}</button>
      </div>
      {list.error && <div className="error">{list.error}</div>}
      {list.data?.map((r) => (
        <div key={r.id} className="card row wrap">
          <input type="checkbox" checked={r.enabled} onChange={() => toggle(r)} title={t.bot.enabled} />
          <code>{r.cron}</code>
          <div className="grow pre">{r.prompt}</div>
          <span className="muted small">{t.bot.lastRun(fmtTime(r.last_run_at))}</span>
          <button className="ghost" onClick={() => open({ id: r.id, input: { bot_id: r.bot_id, cron: r.cron, prompt: r.prompt, enabled: r.enabled } })}><Icon name="pencil" /> {t.common.edit}</button>
          <button className="ghost" onClick={() => attempt(async () => {
            if (edit?.id === r.id) { q.discard(); setEdit(null); }
            await api.routineDelete(r.id);
            list.reload();
          }, ui.error)}><Icon name="trash" /> {t.common.delete}</button>
          {r.last_result && <div className="pre muted small line-break">{r.last_result}</div>}
        </div>
      ))}
      {list.data?.length === 0 && <p className="muted">{t.bot.noRoutines}</p>}
      {edit && (
        <div className="card form">
          <label>{t.bot.cron}<CommitInput key={edit.id ?? "new"} value={edit.input.cron} parse={required} onCommit={(cron) => change({ ...edit.input, cron })} /></label>
          <label>{t.bot.prompt}<textarea rows={4} value={edit.input.prompt} onChange={(e) => change({ ...edit.input, prompt: e.target.value }, edit.id != null)} onBlur={() => void q.flush()} /></label>
          <div className="row end">
            {edit.id == null ? (
              <>
                <button className="ghost" onClick={() => setEdit(null)}>{t.common.cancel}</button>
                <button onClick={create}><Icon name="plus" /> {t.common.create}</button>
              </>
            ) : <button className="ghost" onClick={() => open(null)}>{t.common.close}</button>}
          </div>
        </div>
      )}
      <Schedules botId={botId} />
    </div>
  );
}

/** The bot's one-time schedules (made by its `schedule` tool, in any of its conversations): a pending one can be cancelled. */
function Schedules({ botId }: { botId: number }) {
  const list = useAsync(() => api.schedulesList(botId), [botId]);
  const ui = useUi();
  // The event names the thread only, and one may be a channel's conversation of this bot: any change reloads.
  useCoreEvent((e) => {
    if (e.type === "schedule_changed") list.reload();
  });
  const cancel = (s: Schedule) =>
    attempt(async () => {
      await api.scheduleCancel(s.id);
      list.reload();
    }, ui.error);
  return (
    <>
      <h3>{t.bot.schedules}</h3>
      {list.error && <div className="error">{list.error}</div>}
      {list.data?.map((s) => (
        <div key={s.id} className="card row wrap">
          <code>{fmtTime(s.run_at)}</code>
          <div className="grow pre">{s.prompt}</div>
          {s.fired_at == null
            ? <button className="ghost" onClick={() => cancel(s)}><Icon name="cross-small" /> {t.bot.cancelSchedule}</button>
            : <span className="muted small">{t.bot.scheduleFired}</span>}
        </div>
      ))}
      {list.data?.length === 0 && <p className="muted">{t.bot.noSchedules}</p>}
    </>
  );
}

/** Unsaved edits of each bot: shared by the editor and the header's model picker, and kept past the view. */
const botSaves = new Map<number, AutoSave<Partial<BotInput>>>();

function botQueue(id: number, ui: { error: (message: string) => void }) {
  let q = botSaves.get(id);
  if (!q) {
    // bot_patch emits bot_changed: the view and the bot list reload from it.
    q = new AutoSave<Partial<BotInput>>(async (patch) => void (await api.botPatch(id, patch)), { merge: (a, b) => ({ ...a, ...b }) });
    q.open();
    botSaves.set(id, q);
  }
  q.error = (e) => ui.error(errText(e));
  return q;
}

const botFields = (b: Bot): BotInput => ({ name: b.name, title: b.title, avatar: b.avatar, role_prompt: b.role_prompt, model: b.model, effort: b.effort, tools: b.tools, tools_tasks_only: b.tools_tasks_only, model_roles: b.model_roles });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Settings key (src-tauri KEYS): the model fields a new bot's form starts with (Settings > Custom models). */
export const DEFAULT_BOT_MODEL_KEY = "default_bot_model";
export type BotModelDefault = Pick<BotInput, "model" | "effort" | "model_roles">;

// ---------- editor ----------
/** Without `bot`: the form of a new bot and its create button. With it: every change is saved, the name when
 *  it is left, the free text once typing pauses, the rest at once. */
export function BotEditor({ bot, onSaved }: { bot?: Bot; onSaved: (b: Bot) => void }) {
  const [f, setF] = useState<BotInput>(
    bot ? botFields(bot) : { name: "", title: "", avatar: "", role_prompt: "", model: "", effort: null, tools: [], tools_tasks_only: false, model_roles: {} },
  );
  const tools = useAsync(api.toolNames, []);
  const mcp = useAsync(api.mcpServers, []);
  const ui = useUi();
  const latest = useRef(f);
  // A new bot's form starts with the default model fields, unless they were already picked.
  useEffect(() => {
    if (bot) return;
    api.settingsGet<BotModelDefault>(DEFAULT_BOT_MODEL_KEY).then((d) => {
      const cur = latest.current;
      if (!d || cur.model || cur.effort || Object.keys(cur.model_roles).length) return;
      latest.current = { ...cur, model: d.model, effort: d.effort ?? null, model_roles: d.model_roles ?? {} };
      setF(latest.current);
    }, (e) => ui.error(errText(e)));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  /** The bot as last loaded: a field still equal to it has no edit here. */
  const base = useRef(bot && botFields(bot));
  // A change made elsewhere (a drawn icon, the header's model picker, a save landing) shows in each field with no edit here.
  useEffect(() => {
    if (!bot) return;
    const loaded = botFields(bot);
    const prev = base.current ?? loaded;
    base.current = loaded;
    const next = { ...latest.current };
    for (const k of Object.keys(loaded) as (keyof BotInput)[]) if (same(next[k], prev[k])) (next as Record<string, unknown>)[k] = loaded[k];
    latest.current = next;
    setF(next);
  }, [bot]);
  useEffect(() => () => void (bot && botSaves.get(bot.id)?.flush()), [bot?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  /** `typing`: saved once typing pauses (and when the field is left), not at once. */
  const set = (patch: Partial<BotInput>, typing = false) => {
    latest.current = { ...latest.current, ...patch };
    setF(latest.current);
    if (!bot) return;
    const q = botQueue(bot.id, ui);
    if (typing) q.schedule(patch);
    else {
      q.stage(patch);
      void q.flush();
    }
  };
  const flush = () => void (bot && botSaves.get(bot.id)?.flush());
  const [drawing, setDrawing] = useState(false);
  const redraw = (newSubject: boolean) => {
    if (!bot) return;
    setDrawing(true);
    attempt(async () => onSaved(await api.botIconRedraw(bot.id, newSubject)), ui.error).finally(() => setDrawing(false));
  };
  const canDraw = !!bot?.model_roles.image?.model;
  const allTools = f.tools.length === 0;
  const toggleTool = (tool: string) => {
    const cur = allTools ? (tools.data ?? []) : f.tools;
    const nextTools = cur.includes(tool) ? cur.filter((x) => x !== tool) : [...cur, tool];
    set({ tools: nextTools.length === (tools.data ?? []).length ? [] : nextTools });
  };
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!bot) attempt(async () => onSaved(await api.botCreate(latest.current)), ui.error);
      }}
    >
      <div className="row">
        <label className="grow">{t.bot.name}{bot
          ? <CommitInput required value={f.name} parse={required} onCommit={(name) => set({ name })} />
          : <input required value={f.name} onChange={(e) => set({ name: e.target.value })} />}</label>
        <label className="grow">{t.bot.title}<input value={f.title} onChange={(e) => set({ title: e.target.value }, true)} onBlur={flush} /></label>
      </div>
      <AvatarInput
        value={f.avatar}
        name={f.name}
        onChange={(avatar) => set({ avatar })}
        actions={canDraw && (drawing ? <button type="button" className="ghost" disabled>{t.avatar.drawing}</button> : bot!.avatar_subject ? (
          <>
            <button type="button" className="ghost" onClick={() => redraw(false)}><Icon name="paint-brush" /> {t.avatar.redraw}</button>
            <button type="button" className="ghost" onClick={() => redraw(true)}><Icon name="dice" /> {t.avatar.otherCreature}</button>
          </>
        ) : <button type="button" className="ghost" onClick={() => redraw(true)}><Icon name="paint-brush" /> {t.avatar.draw}</button>)}
      />
      <div className="row role-row">
        <div className="role-name"><b>{t.bot.botModel}</b></div>
        <ModelPicker value={f.model || null} placeholder={t.bot.pickBotModel} onChange={(model) => set({ model })} />
        <EffortSelect role="default" modelRef={f.model} value={f.effort} label={t.bot.botEffort} unset={t.bot.effortUnset} onChange={(effort) => set({ effort })} />
      </div>
      <RolesEditor model={f.model} roles={f.model_roles} onRoles={(model_roles) => set({ model_roles })} />
      <label>{t.bot.rolePrompt}<textarea rows={6} value={f.role_prompt} onChange={(e) => set({ role_prompt: e.target.value }, true)} onBlur={flush} /></label>
      <div>
        <div className="muted small">
          {t.bot.toolsHead} {f.tools_tasks_only ? t.bot.toolsTasksOnly : t.bot.toolsBoth} {t.bot.toolsAlways}
        </div>
        <div className="row wrap">
          {tools.data?.map((tool) => (
            <label key={tool} className="check"><input type="checkbox" checked={allTools || f.tools.includes(tool)} onChange={() => toggleTool(tool)} /> {tool}</label>
          ))}
        </div>
        <label className="check"><input type="checkbox" checked={f.tools_tasks_only} onChange={(e) => set({ tools_tasks_only: e.target.checked })} /> {t.bot.tasksOnly}</label>
      </div>
      {bot && mcp.data && <div>
        <div className="muted small">{t.bot.mcpHead}</div>
        <div className="row wrap">
          {mcp.data.length === 0 ? <span className="muted small">{t.bot.noMcp}</span> : mcp.data.map((s) => (
            <label key={s.name} className="check"><input type="checkbox" checked={s.bot_ids.includes(bot.id)} onChange={(e) => attempt(() => api.mcpBotServerSet(bot.id, s.name, e.target.checked), ui.error).finally(mcp.reload)} /> {s.name}</label>
          ))}
        </div>
      </div>}
      {!bot && <div className="row end">
        <button type="submit" disabled={!f.name || !f.model}><Icon name="plus" /> {t.bot.createBot}</button>
      </div>}
    </form>
  );
}

// ---------- model roles ----------
const isBuiltin = (n: string) => (BUILTIN_ROLES as readonly string[]).includes(n);

/** Effort picker for one role row: only the levels its model serves (every level while that is unknown), with
 * `off` where the model can stop thinking. A stored level the model does not serve stays listed; the router
 * steps it down to a served one, and runs `off` at the lowest level on a model that always reasons. Not shown
 * where the row takes no effort (`roleTakesEffort`: the image role, a judge-only model). */
export function EffortSelect({ role, modelRef, value, label, unset, onChange }: {
  role: string; modelRef: string; value: Effort | null; label: string; unset: string; onChange: (e: Effort | null) => void;
}) {
  const { data } = useAsync(() => (modelRef ? api.catalogGet(modelRef) : Promise.resolve(null)), [modelRef]);
  if (!roleTakesEffort(role, data ?? null)) return null;
  const served: readonly Effort[] = data ? data.efforts : EFFORTS;
  const shown = EFFORTS.filter((e) => served.includes(e) || e === value);
  const none = data != null && data.efforts.length === 0;
  return (
    <label className="row">
      <Icon name="brain" />
      <select
        value={value ?? ""}
        aria-label={label}
        title={none ? t.bot.noEffort : undefined}
        onChange={(e) => onChange((e.target.value || null) as Effort | null)}
      >
        <option value="">{unset}</option>
        {shown.map((e) => <option key={e} value={e}>{effortLabel(e, served.includes(e))}</option>)}
      </select>
    </label>
  );
}

function effortLabel(e: Effort, served: boolean): string {
  if (e === "off") return served ? t.bot.effortOff : t.bot.effortOffForced;
  return served ? e : t.bot.effortNotServed(e);
}

export function RolesEditor({ model, roles, onRoles }: { model: string; roles: ModelRoles; onRoles: (r: ModelRoles) => void }) {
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
        {t.bot.rolesHint1} <code>default</code>{t.bot.rolesHint2} <code>off</code> {t.bot.rolesHint3}
      </div>
      {names.map((n) => {
        const spec = roles[n] ?? {};
        const isDefault = n === "default";
        // The image role never falls back to a chat model (image_generate fails until one is picked).
        const isImage = n === "image";
        const isJudge = n === "judge";
        const value = spec.model ?? null;
        return (
          <div key={n} className="row role-row">
            <div className="role-name">
              <b>{n}</b>
              {t.bot.roleHint[n] && <div className="muted small">{t.bot.roleHint[n]}</div>}
            </div>
            <ModelPicker
              value={value}
              kind={roleModelKind(n)}
              placeholder={isDefault ? t.bot.pickBotModel : isImage ? t.bot.pickImageModel : isJudge ? t.bot.judgeRoleModel : t.bot.defaultRoleModel}
              onChange={(ref) => update(n, { model: ref })}
            />
            {spec.model && <button type="button" className="ghost small" title={isDefault ? t.bot.useBotModel : isImage ? t.bot.clearImageModel : isJudge ? t.bot.useJudgeFallback : t.bot.useDefaultModel} onClick={() => update(n, { model: null })}><Icon name="undo" /> {t.bot.reset}</button>}
            <EffortSelect
              role={n}
              modelRef={spec.model ?? (isJudge ? roles.smol?.model : null) ?? (isDefault ? null : roles.default?.model) ?? model}
              value={spec.effort ?? null}
              label={t.bot.effortLabel(n)}
              unset={isDefault ? t.bot.sameAsBot : isJudge ? t.bot.sameAsSmol : t.bot.sameAsDefault}
              onChange={(effort) => update(n, { effort })}
            />
            {!isBuiltin(n) && <button type="button" className="ghost small" aria-label={t.bot.removeRole(n)} title={t.common.delete} onClick={() => remove(n)}><Icon name="trash" /></button>}
          </div>
        );
      })}
      <div className="row">
        <input
          placeholder={t.bot.customRole}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
          autoComplete="off"
        />
        <button type="button" disabled={!name.trim() || names.includes(name.trim())} onClick={add}><Icon name="plus" /> {t.bot.addRole}</button>
      </div>
    </div>
  );
}
