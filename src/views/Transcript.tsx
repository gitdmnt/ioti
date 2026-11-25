import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api, type Content, type EventRow, type Message, type Usage } from "../api";
import { Icon, useToast } from "../components";
import { attempt, errText, fmtTime, fmtUsd, useCoreEvent } from "../util";

type Assistant = Extract<Message, { role: "assistant" }>;
type ToolResult = Extract<Message, { role: "tool_result" }>;
interface LivePart { kind: "text" | "thinking" | "tool"; text: string; name?: string }

/** GFM Markdown. Raw HTML is not rendered (react-markdown escapes it); links open in the system browser. */
export function Md({ text }: { text: string }) {
  return (
    <div className="md">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => <a href={href} className="link" onClick={(e) => { e.preventDefault(); if (href) api.openLink(href); }}>{children}</a>,
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}

/** A thread transcript rendered as a document, with live streaming of the in-flight model turn. */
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

  // Tool results render inside their call; a result whose call is outside the loaded window stands alone.
  const results = new Map<string, ToolResult>();
  const calls = new Set<string>();
  for (const r of rows) {
    if (r.kind !== "message") continue;
    if (r.message.role === "tool_result") results.set(r.message.tool_call_id, r.message);
    if (r.message.role === "assistant") for (const c of r.message.content) if (c.type === "tool_call") calls.add(c.id);
  }

  // A turn = the assistant/tool rows after an input; its usage line goes at its end.
  const out: ReactNode[] = [];
  let turn: Assistant[] = [];
  const endTurn = (key: string) => {
    if (turn.length) out.push(<TurnMeta key={key} msgs={turn} />);
    turn = [];
  };
  for (const r of rows) {
    if (r.kind === "summary") {
      endTurn(`m${r.id}`);
      out.push(
        <details key={r.id} className="block summary">
          <summary><Icon name="compress" /> compaction summary <span className="muted">epoch {r.epoch} · {fmtTime(r.created_at)}</span></summary>
          <Md text={r.text} />
        </details>,
      );
    } else if (r.message.role === "user") {
      endTurn(`m${r.id}`);
      out.push(<UserBlock key={r.id} msg={r.message} origin={r.origin ?? "human"} />);
    } else if (r.message.role === "assistant") {
      turn.push(r.message);
      out.push(<AssistantView key={r.id} msg={r.message} results={results} />);
    } else if (!calls.has(r.message.tool_call_id)) {
      out.push(<ToolBlock key={r.id} name={r.message.tool_name} result={r.message} />);
    }
  }
  if (!live) endTurn("m-end");

  return (
    <div className="chat-log doc">
      {more && rows.length >= 200 && <button className="ghost small" onClick={loadOlder}>Load older</button>}
      {out}
      {rows.length === 0 && !live && <div className="muted pad">No messages yet.</div>}
      {live && (
        <div className="turn live">
          {live.filter(Boolean).map((p, i) =>
            p.kind === "text" ? <Md key={i} text={p.text} />
              : p.kind === "thinking" ? <Thinking key={i} text={p.text} label="thinking…" />
              : <ToolBlock key={i} name={p.name ?? "tool"} rawArgs={p.text} running />,
          )}
          <span className="cursor">▍</span>
        </div>
      )}
      <div ref={bottom} />
    </div>
  );
}

const SYSTEM_INPUT = /<system-input>\n?([\s\S]*?)\n?<\/system-input>/g;

/** The human's own input is a "you" callout; input from the orchestrator, routines and workers is a collapsed block. */
function UserBlock({ msg, origin }: { msg: Message; origin: "human" | "bot" | "system" }) {
  const text = msg.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
  const images = msg.content.filter((c) => c.type === "image").map((c, i) => <ContentView key={`i${i}`} c={c} />);
  if (origin === "human") {
    return <div className="block you"><div className="who"><Icon name="user" /> you</div><Md text={text} />{images}</div>;
  }
  // bots.rs wraps each queued input in <system-input>; a batch shares one message.
  const parts = [...text.matchAll(SYSTEM_INPUT)].map((m) => m[1]);
  return (
    <>
      {(parts.length ? parts : [text]).map((p, i) => {
        const first = p.trim().split("\n")[0];
        const report = /^(Task|Issue) #(\d+)/.exec(first);
        const label = origin === "bot" ? "from bot" : report ? `${report[1].toLowerCase()} #${report[2]} report` : "system input";
        return (
          <details key={i} className="block sys">
            <summary><Icon name={origin === "bot" ? "robot" : "inbox"} /> {label} <span className="muted ellipsis">{first}</span></summary>
            <Md text={p} />
          </details>
        );
      })}
      {images}
    </>
  );
}

function AssistantView({ msg, results }: { msg: Assistant; results: Map<string, ToolResult> }) {
  return (
    <div className="turn">
      {msg.content.map((c, i) =>
        c.type === "tool_call" ? <ToolBlock key={i} name={c.name} args={c.arguments} result={results.get(c.id)} /> : <ContentView key={i} c={c} />,
      )}
      {msg.error && <div className="error pre">{msg.error}</div>}
    </div>
  );
}

function ContentView({ c }: { c: Content }) {
  switch (c.type) {
    case "text":
      return <Md text={c.text} />;
    case "thinking":
      return <Thinking text={c.thinking} label={c.redacted ? "thinking (redacted)" : "thinking"} />;
    case "image":
      return <img className="msg-img" src={`data:${c.mime_type};base64,${c.data}`} />;
    case "tool_call":
      return <ToolBlock name={c.name} args={c.arguments} />;
  }
}

function Thinking({ text, label }: { text: string; label: string }) {
  return <details className="block thinking"><summary><Icon name="bulb" /> {label}</summary><div className="pre">{text}</div></details>;
}

/** Usage of a whole turn, summed over its requests. */
function TurnMeta({ msgs }: { msgs: Assistant[] }) {
  const sum = (k: keyof Omit<Usage, "cost">) => msgs.reduce((a, m) => a + m.usage[k], 0);
  const last = msgs[msgs.length - 1];
  const odd = msgs.map((m) => m.stop_reason).filter((s) => s !== "stop" && s !== "tool_use");
  return (
    <div className="turn-meta">
      {last.provider}/{last.model} · {msgs.length} req · in {sum("input")} · out {sum("output")} · cache {sum("cache_read")}/{sum("cache_write")} · {fmtUsd(msgs.reduce((a, m) => a + m.usage.cost.total, 0))}
      {odd.map((s, i) => <span key={i} className="tag">{s}</span>)}
    </div>
  );
}

const PREVIEW_KEYS = ["command", "path", "pattern", "query", "title", "note", "action", "text", "id"];

function preview(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, unknown>;
  const v = PREVIEW_KEYS.map((k) => a[k]).find((x) => x != null) ?? Object.values(a).find((x) => typeof x === "string");
  return v == null ? "" : String(v).split("\n")[0].slice(0, 120);
}

/** A tool call and its result, collapsed to a one-line summary. */
function ToolBlock({ name, args, rawArgs, result, running }: { name: string; args?: unknown; rawArgs?: string; result?: ToolResult; running?: boolean }) {
  const a = args as { command?: unknown } | undefined;
  const shown = typeof a?.command === "string" ? a.command : rawArgs ?? (args === undefined ? null : JSON.stringify(args, null, 2));
  const out = result?.content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
  return (
    <details className={`block tool ${result?.is_error ? "err" : ""}`}>
      <summary>
        <Icon name={name === "bash" ? "terminal" : "tools"} /> <b>{name}</b> <code className="ellipsis">{preview(args)}</code>
        {result?.is_error && <span className="tag bad">error</span>}
        {running && <span className="muted">…</span>}
      </summary>
      {shown != null && <pre className="tool-args">{shown}</pre>}
      {out != null && <pre className="tool-out">{out || "(empty)"}</pre>}
    </details>
  );
}

/** Message box: plain Enter is a newline, Ctrl/Cmd+Enter sends. Grows with its text up to 40vh. `onStop` shows a Stop button. */
export function Composer({ placeholder, onSend, onStop, onFocus, onType }: { placeholder: string; onSend: (text: string) => void; onStop?: () => void; onFocus?: () => void; onType?: () => void }) {
  const [input, setInput] = useState("");
  const ta = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`; // + borders (border-box); CSS max-height caps it
  }, [input]);
  const send = () => {
    const text = input.trim();
    if (!text) return;
    setInput("");
    onSend(text);
  };
  return (
    <form className="composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <textarea
        ref={ta}
        rows={2}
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
