import { useEffect, useRef, useState } from "react";
import { api, type Bot, type BotInput, type Content, type EventRow, type Message, type Routine, type RoutineInput } from "../api";
import { Avatar, AvatarInput, Icon, ModelPicker, UsageBadge, useToast } from "../components";
import { attempt, errText, fmtTime, fmtUsd, useAsync, useCoreEvent } from "../util";
import { MemoryView } from "./Memory";
import { BotTasks } from "./TaskView";

type Tab = "chat" | "tasks" | "memory" | "routines" | "edit";

export function BotView({ botId, onChanged, onDeleted, onForget, onOpenTask }: { botId: number; onChanged: () => void; onDeleted: () => void; onForget: () => void; onOpenTask: (taskId: number) => void }) {
  const [tab, setTab] = useState<Tab>("chat");
  const bot = useAsync(() => api.botGet(botId), [botId]);
  const toast = useToast();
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
        <div className="tabs">
          {([["chat", "comments"], ["tasks", "list-check"], ["memory", "brain"], ["routines", "calendar-clock"], ["edit", "pencil"]] as [Tab, string][]).map(([t, icon]) => (
            <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}><Icon name={icon} /> {t}</button>
          ))}
          <button onClick={onForget} title="Forget memories of this bot"><Icon name="broom" /> forget…</button>
        </div>
      </header>
      {tab === "chat" && <Chat bot={b} />}
      {tab === "tasks" && <BotTasks botId={b.id} onOpen={onOpenTask} />}
      {tab === "memory" && <MemoryView scope={{ kind: "bot", id: b.id }} />}
      {tab === "routines" && <Routines botId={b.id} />}
      {tab === "edit" && (
        <div className="page">
          <BotEditor bot={b} onSaved={(nb) => { bot.setData(nb); onChanged(); toast.push({ title: "Saved", kind: "info" }); }} />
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
interface LivePart { kind: "text" | "thinking" | "tool"; text: string; name?: string }

/** A thread transcript with live streaming of the in-flight model turn. */
export function ThreadLog({ threadId }: { threadId: number }) {
  const [rows, setRows] = useState<EventRow[]>([]);
  const [live, setLive] = useState<LivePart[] | null>(null);
  const [more, setMore] = useState(true);
  const toast = useToast();
  const bottom = useRef<HTMLDivElement>(null);

  const loadLatest = () =>
    api.threadEvents(threadId, null, 200).then((r) => {
      // Rows may have been rewritten or deleted (forget): replace the latest window wholesale.
      setRows((old) => {
        const min = r[0]?.id ?? Infinity;
        return [...old.filter((x) => x.id < min), ...r];
      });
    }, (e) => toast.error(errText(e)));

  useEffect(() => {
    setRows([]);
    setLive(null);
    loadLatest();
  }, [threadId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [rows.length, live]);

  useCoreEvent((e) => {
    if (e.type === "thread_changed" && e.thread_id === threadId) loadLatest();
    if (e.type !== "stream" || e.thread_id !== threadId) return;
    const ev = e.event;
    setLive((cur) => {
      if (ev.type === "start") return [];
      if (ev.type === "done" || ev.type === "error") return null;
      const parts = [...(cur ?? [])];
      const at = (i: number, kind: LivePart["kind"], name?: string) => (parts[i] ??= { kind, text: "", name });
      if (ev.type === "text_delta") at(ev.index, "text").text += ev.delta;
      if (ev.type === "thinking_delta") at(ev.index, "thinking").text += ev.delta;
      if (ev.type === "tool_call_start") at(ev.index, "tool", ev.name);
      if (ev.type === "tool_call_delta") at(ev.index, "tool").text += ev.delta;
      return parts.map((p) => p && { ...p });
    });
  });

  const loadOlder = () =>
    attempt(async () => {
      const r = await api.threadEvents(threadId, rows[0]?.id ?? null, 200);
      if (r.length < 200) setMore(false);
      setRows((old) => [...r.filter((x) => x.id < (old[0]?.id ?? Infinity)), ...old]);
    }, toast.error);

  return (
    <div className="chat-log">
      {more && rows.length >= 200 && <button className="ghost small" onClick={loadOlder}>Load older</button>}
      {rows.map((r) =>
        r.kind === "summary" ? (
          <div key={r.id} className="summary">
            <div className="muted small">Compaction summary · epoch {r.epoch} · {fmtTime(r.created_at)}</div>
            <div className="pre">{r.text}</div>
          </div>
        ) : (
          <MessageView key={r.id} msg={r.message} />
        ),
      )}
      {rows.length === 0 && !live && <div className="muted pad">No messages yet.</div>}
      {live && (
        <div className="msg assistant live">
          {live.filter(Boolean).map((p, i) => <LivePartView key={i} p={p} />)}
          <span className="cursor">▍</span>
        </div>
      )}
      <div ref={bottom} />
    </div>
  );
}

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

/** Message box: plain Enter is a newline, Ctrl/Cmd+Enter sends. `onStop` shows a Stop button. */
export function Composer({ placeholder, onSend, onStop, onFocus, onType }: { placeholder: string; onSend: (text: string) => void; onStop?: () => void; onFocus?: () => void; onType?: () => void }) {
  const [input, setInput] = useState("");
  const send = () => {
    const text = input.trim();
    if (!text) return;
    setInput("");
    onSend(text);
  };
  return (
    <form className="composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <textarea
        value={input}
        placeholder={`${placeholder} (Ctrl+Enter to send)`}
        onFocus={onFocus}
        onChange={(e) => {
          onType?.();
          setInput(e.target.value);
        }}
        onKeyDown={(e) => {
          // installImeEnterGuard drops IME commit Enters before they reach here.
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="col">
        <button type="submit" disabled={!input.trim()}><Icon name="paper-plane" /> Send</button>
        {onStop && <button type="button" className="danger" onClick={onStop}><Icon name="stop-circle" /> Stop</button>}
      </div>
    </form>
  );
}

function LivePartView({ p }: { p: LivePart }) {
  if (p.kind === "thinking") return <details className="thinking" open><summary>thinking…</summary><div className="pre">{p.text}</div></details>;
  if (p.kind === "tool") return <div className="tool-call"><b><Icon name="tools" /> {p.name}</b> <code className="pre">{p.text}</code></div>;
  return <div className="pre">{p.text}</div>;
}

export function MessageView({ msg }: { msg: Message }) {
  if (msg.role === "tool_result") {
    const text = msg.content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
    return (
      <details className={`tool-result ${msg.is_error ? "err" : ""}`}>
        <summary><Icon name="arrow-turn-down-right" /> {msg.tool_name} {msg.is_error ? "failed" : "result"} <span className="muted">({text.length} chars)</span></summary>
        <div className="pre">{text}</div>
      </details>
    );
  }
  return (
    <div className={`msg ${msg.role}`}>
      {msg.content.map((c, i) => <ContentView key={i} c={c} />)}
      {msg.role === "assistant" && (
        <div className="meta muted small">
          {msg.provider}/{msg.model} · in {msg.usage.input} · out {msg.usage.output} · cache {msg.usage.cache_read}/{msg.usage.cache_write} · {fmtUsd(msg.usage.cost.total)}
          {msg.stop_reason !== "stop" && msg.stop_reason !== "tool_use" && <span className="tag">{msg.stop_reason}</span>}
        </div>
      )}
      {msg.role === "assistant" && msg.error && <div className="error pre">{msg.error}</div>}
    </div>
  );
}

function ContentView({ c }: { c: Content }) {
  switch (c.type) {
    case "text":
      return <div className="pre">{c.text}</div>;
    case "thinking":
      return <details className="thinking"><summary>{c.redacted ? "thinking (redacted)" : "thinking"}</summary><div className="pre">{c.thinking}</div></details>;
    case "image":
      return <img className="msg-img" src={`data:${c.mime_type};base64,${c.data}`} />;
    case "tool_call":
      return (
        <details className="tool-call">
          <summary><Icon name="tools" /> {c.name}</summary>
          <pre>{JSON.stringify(c.arguments, null, 2)}</pre>
        </details>
      );
  }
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
      ? { name: bot.name, title: bot.title, avatar: bot.avatar, role_prompt: bot.role_prompt, model: bot.model, tools: bot.tools, tools_tasks_only: bot.tools_tasks_only }
      : { name: "", title: "", avatar: "", role_prompt: "", model: "", tools: [], tools_tasks_only: false },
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
      <label>Default model <ModelPicker value={f.model || null} onChange={(model) => set({ model })} /></label>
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
