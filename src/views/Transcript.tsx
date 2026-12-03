import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { api, onResync, type Bot, type Content, type Embed, type EventRow, type Message, type Origin, type Queued, type SendMode, type SlashEntry, type Usage } from "../api";
import { acceptSlash, rankSlash, slashQuery, splitSkillInvocation } from "../slash";
import { composerKey } from "../sendKey";
import { Avatar, Icon, useUi } from "../components";
import { t } from "../i18n";
import { imageUrlTransform, localImagePath } from "../images";
import { remarkEmbeds } from "../embeds";
import { noteOf } from "../forms";
import { ReportCard } from "./Forms";
import { attempt, errText, fmtTime, formatCostSum, useCoreEvent } from "../util";
import { headEdge, tailEdge, toolGroups, type Group, type Kind } from "../toolGroups";
import { ARENA_SAY, LEAD, USER, parseSay, postOf } from "../arena";

type Assistant = Extract<Message, { role: "assistant" }>;
type ToolResult = Extract<Message, { role: "tool_result" }>;
interface LivePart { kind: "text" | "thinking" | "tool"; text: string; name?: string }

/** GFM Markdown. Raw HTML is not rendered (react-markdown escapes it); links open in the system browser.
 *  `embeds`: a bot's reply, whose `![[path]]` shows the file there (see embeds.ts).
 *  Memoized: a transcript re-renders on every row change, and re-parsing every message each time is what makes it janky. */
export const Md = memo(function Md({ text, embeds = false }: { text: string; embeds?: boolean }) {
  return (
    <div className="md">
      <Markdown remarkPlugins={embeds ? WITH_EMBEDS : PLAIN} components={embeds ? EMBED_COMPONENTS : COMPONENTS} urlTransform={imageUrlTransform}>
        {text}
      </Markdown>
    </div>
  );
});

const PLAIN = [remarkGfm];
const WITH_EMBEDS = [remarkGfm, remarkEmbeds];
const COMPONENTS: Components = {
  a: ({ href, children }) => <a href={href} className="link" onClick={(e) => { e.preventDefault(); if (href) api.openLink(href); }}>{children}</a>,
  img: ({ src, alt }) => <MdImage src={typeof src === "string" ? src : ""} alt={alt ?? ""} />,
};
const EMBED_COMPONENTS = { ...COMPONENTS, "file-embed": ({ target }: { target: string }) => <FileEmbed target={target} /> } as Components;

/** A file a reply embeds, read from disk each time it is shown: Markdown rendered in a thin frame (its own
 *  embeds stay as text), other text as a code block, or a one-line note when it cannot be shown. */
function FileEmbed({ target }: { target: string }) {
  const [embed, setEmbed] = useState<Embed | null>(null);
  useEffect(() => {
    let live = true;
    api.embedFile(target).then((e) => live && setEmbed(e), () => live && setEmbed({ kind: "missing", path: target }));
    return () => { live = false; };
  }, [target]);
  if (!embed) return null;
  if (embed.kind !== "text") {
    const why = embed.kind === "missing" ? t.transcript.embedMissing : embed.kind === "too_large" ? t.transcript.embedTooLarge : t.transcript.embedNotText;
    return <p className="muted small">{why}: <code>{embed.path}</code></p>;
  }
  if (embed.markdown) return <div className="file-embed" title={embed.path}><Md text={embed.text} /></div>;
  return <pre title={embed.path}><code className={embed.lang ? `language-${embed.lang}` : undefined}>{embed.text}</code></pre>;
}

/** A Markdown image. A local file (absolute path or file:// URL, e.g. what a Discord reply attaches) is read
 *  through the backend (tool outputs and bot folders only); other local paths show their alt text. */
function MdImage({ src, alt }: { src: string; alt: string }) {
  const local = localImagePath(src);
  if (local) return <GeneratedImage path={local} />;
  if (/^(https?|data):/i.test(src)) return <img src={src} alt={alt} />;
  return <span className="gen-missing muted small"><Icon name="picture" /> {alt || src}</span>;
}

/** Makes a half-streamed Markdown prefix render the way it will once complete, so the layout doesn't jump:
 *  closes an open code fence and an open inline code span, and holds back a trailing table row until its line ends. */
export function closeStreamingMd(text: string): string {
  const lines = text.split("\n");
  let fence: string | null = null;
  for (const l of lines) {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(l);
    if (m) fence = fence == null ? m[1] : l.trim().startsWith(fence) ? null : fence;
  }
  if (fence != null) return `${text}\n${fence}`;
  const last = lines[lines.length - 1];
  // A partial table row would render as a paragraph, then snap into the table when the line ends.
  if (/^\s*\|/.test(last)) return lines.slice(0, -1).join("\n");
  // Unclosed inline code would swallow the rest of the paragraph as literal backticks.
  if (((last.match(/`/g) ?? []).length & 1) === 1) return `${text}\``;
  return text;
}

/** A thread transcript rendered as a document, with live streaming of the in-flight model turn. */
/** `bots`: to show who wrote a letter from another bot. `botName` and `onOpenTask` are for the report cards of a
 * bot's thread. `queued`: the messages waiting for the running turn, shown after it; `onUnqueue` takes one back. */
export function ThreadLog({ threadId, bots = [], botName = "", onOpenTask, queued = [], onUnqueue }: {
  threadId: number; bots?: Bot[]; botName?: string; onOpenTask?: (taskId: number) => void; queued?: Queued[]; onUnqueue?: (q: Queued) => void;
}) {
  const [rows, setRows] = useState<EventRow[]>([]);
  // Only whether a turn is streaming; the deltas live in <LiveTurn> so they don't re-render the whole transcript.
  const [live, setLive] = useState(false);
  const liveBuf = useRef<LivePart[]>([]);
  const liveTick = useRef<(() => void) | null>(null);
  // How the live turn's first run joins the stored rows above it (see toolGroups.ts).
  const [liveHead, setLiveHead] = useState<Kind>(null);
  const [more, setMore] = useState(true);
  const ui = useUi();
  const log = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const toBottom = () => {
    const el = log.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  };

  const loadLatest = () =>
    api.threadEvents(threadId, null, 200).then((r) => {
      // Rows may have been rewritten or deleted (forget): replace the latest window wholesale.
      setRows((old) => {
        const min = r[0]?.id ?? Infinity;
        return [...old.filter((x) => x.id < min), ...r];
      });
    }, (e) => ui.error(errText(e)));

  useEffect(() => {
    setRows([]);
    setLive(false);
    stick.current = true;
    loadLatest();
  }, [threadId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Follow new output only while the reader is at the bottom; scrolling up to read stops the auto-scroll.
  useLayoutEffect(toBottom, [rows.length, live, queued.length]);

  useCoreEvent((e) => {
    if (e.type === "thread_changed" && e.thread_id === threadId) loadLatest();
    if (e.type !== "stream" || e.thread_id !== threadId) return;
    const ev = e.event;
    const at = (i: number, kind: LivePart["kind"], name?: string) => (liveBuf.current[i] ??= { kind, text: "", name });
    if (ev.type === "start") {
      liveBuf.current = [];
      setLive(true);
    } else if (ev.type === "done" || ev.type === "error") setLive(false);
    else if (ev.type === "text_delta") at(ev.index, "text").text += ev.delta;
    else if (ev.type === "thinking_delta") at(ev.index, "thinking").text += ev.delta;
    else if (ev.type === "tool_call_start") at(ev.index, "tool", ev.name);
    else if (ev.type === "tool_call_delta") at(ev.index, "tool").text += ev.delta;
    liveTick.current?.();
  });

  // The backend dropped stream deltas (`core-resync`): the live turn would be garbled, so drop it; the stored
  // messages come from the reload, and the next request starts a fresh live turn.
  useEffect(() => {
    const un = onResync(() => {
      liveBuf.current = [];
      setLive(false);
      loadLatest();
    });
    return () => void un.then((u) => u());
  }, [threadId]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadOlder = () =>
    attempt(async () => {
      const r = await api.threadEvents(threadId, rows[0]?.id ?? null, 200);
      if (r.length < 200) setMore(false);
      setRows((old) => [...r.filter((x) => x.id < (old[0]?.id ?? Infinity)), ...old]);
    }, ui.error);

  // Tool results render inside their call; a result whose call is outside the loaded window stands alone.
  const results = new Map<string, ToolResult>();
  const calls = new Set<string>();
  for (const r of rows) {
    if (r.kind !== "message") continue;
    if (r.message.role === "tool_result") results.set(r.message.tool_call_id, r.message);
    if (r.message.role === "assistant") for (const c of r.message.content) if (c.type === "tool_call") calls.add(c.id);
  }

  // The rows as tool grouping sees them, in render order; `at` is where each tool or thinking block sits in it.
  const kinds: Kind[] = [];
  const at = new Map<object, number>();
  for (const r of rows) {
    if (r.kind === "summary" || r.message.role === "user") kinds.push(null);
    else if (r.message.role === "assistant") {
      for (const c of r.message.content) {
        at.set(c, kinds.length);
        kinds.push(...contentKinds(c, results));
      }
      if (r.message.error) kinds.push(null);
    } else if (!calls.has(r.message.tool_call_id)) {
      at.set(r.message, kinds.length);
      kinds.push(...toolKinds(r.message.tool_name, r.message));
    }
  }
  const groups = toolGroups([...kinds, live ? liveHead : null]);
  const group = (o: object) => groups[at.get(o) ?? -1];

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
          <summary><Icon name="compress" /> {t.transcript.compactionSummary} <span className="muted">{t.transcript.epoch(r.epoch)}{t.common.sep}{fmtTime(r.created_at)}</span></summary>
          <Md text={r.text} />
        </details>,
      );
    } else if (r.message.role === "user") {
      const text = r.message.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
      const note = noteOf(text);
      // A harness note: a report card shows where it arrived, recalled memory titles fold like a tool call; the
      // notes about what became of a card show nothing (the card shows it).
      if (note) {
        if (note.kind === "report" && note.entry != null) {
          endTurn(`m${r.id}`);
          out.push(<ReportCard key={r.id} entryId={note.entry} botName={botName} onOpenTask={onOpenTask} />);
        } else if (note.kind === "recall") {
          endTurn(`m${r.id}`);
          out.push(<RecallBlock key={r.id} text={text} />);
        }
        continue;
      }
      endTurn(`m${r.id}`);
      out.push(<UserBlock key={r.id} msg={r.message} origin={r.origin ?? "human"} bots={bots} />);
    } else if (r.message.role === "assistant") {
      turn.push(r.message);
      out.push(<AssistantView key={r.id} msg={r.message} results={results} group={group} />);
    } else if (!calls.has(r.message.tool_call_id)) {
      out.push(<ToolBlock key={r.id} name={r.message.tool_name} result={r.message} group={group(r.message)} />);
    }
  }
  if (!live) endTurn("m-end");

  return (
    <div
      ref={log}
      className="chat-log doc"
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
    >
      {more && rows.length >= 200 && <button className="ghost small" onClick={loadOlder}>{t.transcript.loadOlder}</button>}
      {out}
      {rows.length === 0 && !live && <div className="muted pad">{t.transcript.noMessages}</div>}
      {live && <LiveTurn buf={liveBuf} tick={liveTick} onGrow={toBottom} tail={tailEdge(kinds)} onHead={setLiveHead} />}
      {queued.map((q) => <QueuedBlock key={`q${q.id}`} q={q} onUnqueue={onUnqueue} />)}
    </div>
  );
}

/** The in-flight model turn. ThreadLog collects the deltas into `buf` (so none are lost before this mounts);
 *  this re-renders from it at most once per frame, and only this subtree re-renders while streaming.
 *  `tail` is how the stored rows above end, `onHead` tells ThreadLog how this turn starts, for tool grouping. */
function LiveTurn({ buf, tick, onGrow, tail, onHead }: {
  buf: { current: LivePart[] }; tick: { current: (() => void) | null }; onGrow: () => void; tail: Kind; onHead: (k: Kind) => void;
}) {
  const snapshot = () => buf.current.map((p) => p && { ...p });
  const [parts, setParts] = useState<LivePart[]>(snapshot);
  useEffect(() => {
    let frame = 0;
    tick.current = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        setParts(snapshot());
      });
    };
    tick.current();
    return () => {
      tick.current = null;
      cancelAnimationFrame(frame);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = parts.filter((p) => p && (p.kind !== "text" || p.text.trim()));
  const kinds = shown.map((p) => (p.kind === "text" ? null : p.kind));
  const groups = toolGroups([tail, ...kinds]).slice(1);
  const head = headEdge(kinds);
  useLayoutEffect(() => onHead(head), [head]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(onGrow, [parts]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="turn live">
      {shown.map((p, i) =>
        p.kind === "text" ? <Md key={i} text={closeStreamingMd(p.text)} embeds />
          : p.kind === "thinking" ? <Thinking key={i} text={p.text} label={t.transcript.thinkingLive} group={groups[i]} />
          : <ToolBlock key={i} name={p.name ?? "tool"} rawArgs={p.text} running group={groups[i]} />,
      )}
      <span className="cursor">▍</span>
    </div>
  );
}

/** A message queued for the running turn: the user's callout, outlined instead of filled until its turn starts. */
function QueuedBlock({ q, onUnqueue }: { q: Queued; onUnqueue?: (q: Queued) => void }) {
  return (
    <div className="block you queued">
      <Md text={q.text} />
      <div className="queued-foot">
        <span>{t.transcript.queued}</span>
        {onUnqueue && <button type="button" className="ghost small" onClick={() => onUnqueue(q)}>{t.transcript.unqueue}</button>}
      </div>
    </div>
  );
}

/** The memory titles the harness put after a message of the user (`recall.rs`): one `- #id date title` line each. */
function RecallBlock({ text }: { text: string }) {
  const lines = text.split("\n").filter((l) => l.startsWith("- #"));
  return (
    <details className="block sys">
      <summary><Icon name="brain" /> {t.transcript.recalled(lines.length)}</summary>
      <Md text={lines.join("\n")} />
    </details>
  );
}

const SYSTEM_INPUT = /<system-input>\n?([\s\S]*?)\n?<\/system-input>/g;
/** A letter from another bot (tools/letters.rs): `Letter from bot #id name:` then the text. */
const LETTER = /^Letter from bot #(\d+) (.*):\n([\s\S]*)$/;

/** The human's own input is a "you" callout; a letter from another bot shows open under the sender's avatar and
 *  name; input from the orchestrator, routines and task reports is a collapsed block. */
function UserBlock({ msg, origin, bots }: { msg: Message; origin: Origin; bots: Bot[] }) {
  const text = msg.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
  const images = msg.content.filter((c) => c.type === "image").map((c, i) => <ContentView key={`i${i}`} c={c} />);
  if (origin === "human" || origin === "discord") {
    const who = origin === "discord" ? <><Icon name="mobile-notch" /> {t.transcript.youDiscord}</> : <><Icon name="user" /> {t.transcript.you}</>;
    // A `/skill:<name>` message: the loaded skill folds away, the message shows as typed.
    const inv = splitSkillInvocation(text);
    return (
      <>
        <div className="block you"><div className="who">{who}</div><Md text={inv ? inv.typed : text} />{images}</div>
        {inv && <details className="block sys"><summary><Icon name="book-alt" /> {t.transcript.skillLoaded(inv.name)}</summary><Md text={inv.skill} /></details>}
      </>
    );
  }
  const post = origin === "system" ? postOf(text) : null;
  if (post) return <PostBlock from={post.from} text={post.text} />;
  // bots.rs wraps each queued input in <system-input>; a batch shares one message.
  const parts = [...text.matchAll(SYSTEM_INPUT)].map((m) => m[1]);
  return (
    <>
      {(parts.length ? parts : [text]).map((p, i) => {
        const letter = origin === "system" ? LETTER.exec(p.trim()) : null;
        if (letter) {
          const from = bots.find((b) => b.id === +letter[1]);
          const name = from?.name ?? letter[2];
          return (
            <div key={i} className="block letter">
              <div className="who"><Avatar avatar={from?.avatar ?? ""} name={name} size={20} /> {name}</div>
              <Md text={letter[3]} />
            </div>
          );
        }
        const first = p.trim().split("\n")[0];
        const report = /^Task #(\d+)/.exec(first);
        const label = origin === "bot" ? t.transcript.fromBot : report ? t.transcript.taskReport(report[1]) : t.transcript.systemInput;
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

/** How a content part renders for tool grouping (a blank text part renders nothing). */
function contentKinds(c: Content, results: Map<string, ToolResult>): Kind[] {
  if (c.type === "tool_call") return toolKinds(c.name, results.get(c.id));
  if (c.type === "thinking") return ["thinking"];
  return c.type === "text" && !c.text.trim() ? [] : [null];
}

/** A tool block, and the images it generated under it, which end its run. */
function toolKinds(name: string, result?: ToolResult): Kind[] {
  if (name === ARENA_SAY) return [null];
  return generatedPaths(name, result).length ? ["tool", null] : ["tool"];
}

function AssistantView({ msg, results, group }: { msg: Assistant; results: Map<string, ToolResult>; group: (c: Content) => Group | undefined }) {
  return (
    <div className="turn">
      {msg.content.map((c, i) =>
        c.type === "tool_call" ? (
          c.name === ARENA_SAY ? <ArenaSay key={i} args={c.arguments} result={results.get(c.id)} /> : <ToolBlock key={i} name={c.name} args={c.arguments} result={results.get(c.id)} group={group(c)} />
        ) : <ContentView key={i} c={c} group={group(c)} />,
      )}
      {msg.error && <div className="error pre">{msg.error}</div>}
    </div>
  );
}

function ContentView({ c, group }: { c: Content; group?: Group }) {
  switch (c.type) {
    case "text":
      // A blank text part would sit between two tool blocks as an empty row and split their group.
      return c.text.trim() ? <Md text={c.text} embeds /> : null;
    case "thinking":
      return <Thinking text={c.thinking} label={c.redacted ? t.transcript.thinkingRedacted : t.transcript.thinking} group={group} />;
    case "image":
      return <img className="msg-img" src={`data:${c.mime_type};base64,${c.data}`} />;
    case "tool_call":
      return <ToolBlock name={c.name} args={c.arguments} group={group} />;
  }
}

function Thinking({ text, label, group }: { text: string; label: string; group?: Group }) {
  return <details className="block thinking" data-group={group}><summary><Icon name="bulb" /> {label}</summary><div className="pre">{text}</div></details>;
}

/** Usage of a whole turn, summed over its requests. */
function TurnMeta({ msgs }: { msgs: Assistant[] }) {
  const sum = (k: keyof Omit<Usage, "cost">) => msgs.reduce((a, m) => a + m.usage[k], 0);
  const last = msgs[msgs.length - 1];
  const odd = msgs.map((m) => m.stop_reason).filter((s) => s !== "stop" && s !== "tool_use");
  return (
    <div className="turn-meta">
      {last.provider}/{last.model}{t.common.sep}{t.transcript.turnMeta(msgs.length, sum("input"), sum("output"), sum("cache_read"), sum("cache_write"))}{t.common.sep}{formatCostSum(msgs.map((m) => m.usage.cost.total))}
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

/** A post in an arena, open under its writer's name: the lead (with whom it gives the floor to), a member, or the
 *  user. */
function PostBlock({ from, text, to }: { from: string; text: string; to?: string[] }) {
  const name = from === LEAD ? t.arena.lead : from === USER ? t.transcript.you : from;
  return (
    <div className="block letter">
      <div className="who">
        <Avatar avatar="" name={name} size={20} /> {name}
        {to && to.length > 0 && <span className="muted"><Icon name="arrow-right" /> {to.join(", ")}</span>}
      </div>
      <Md text={text} />
    </div>
  );
}

/** The lead's `arena_say`: its post, then the members' posts it returned; a failed call stays a tool block. */
function ArenaSay({ args, result }: { args: unknown; result?: ToolResult }) {
  const a = args as { to?: unknown; text?: unknown };
  const to = Array.isArray(a.to) ? a.to.map(String) : [];
  if (typeof a.text !== "string" || result?.is_error) return <ToolBlock name={ARENA_SAY} args={args} result={result} />;
  const { posts, notes } = parseSay(result?.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") ?? "");
  return (
    <>
      <PostBlock from={LEAD} text={a.text} to={to} />
      {posts.map((p, i) => <PostBlock key={i} from={p.from} text={p.text} />)}
      {notes.map((n, i) => <div key={`n${i}`} className="muted small">{n}</div>)}
      {!result && <div className="muted small"><span className="spinner" /> {t.arena.speaking}</div>}
    </>
  );
}

/** A tool call and its result, collapsed to a one-line summary. */
function ToolBlock({ name, args, rawArgs, result, running, group }: { name: string; args?: unknown; rawArgs?: string; result?: ToolResult; running?: boolean; group?: Group }) {
  const a = args as { command?: unknown; text?: unknown } | undefined;
  // A letter to another bot shows as written; the result names its recipient.
  const plain = typeof a?.command === "string" ? a.command : name === "bot_message" && typeof a?.text === "string" ? a.text : null;
  const shown = plain ?? rawArgs ?? (args === undefined ? null : JSON.stringify(args, null, 2));
  const out = result?.content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
  const icon = name === "bash" ? "terminal" : name === "image_generate" ? "picture" : "tools";
  return (
    <>
      <details className={`block tool ${result?.is_error ? "err" : ""}`} data-group={group}>
        <summary>
          <Icon name={icon} /> <b>{name}</b> <code className="ellipsis">{preview(args)}</code>
          {result?.is_error && <span className="tag bad">{t.transcript.toolError}</span>}
          {running && <span className="muted">…</span>}
        </summary>
        {shown != null && <pre className="tool-args">{shown}</pre>}
        {out != null && <pre className="tool-out">{out || t.transcript.empty}</pre>}
      </details>
      <GeneratedImages paths={generatedPaths(name, result)} />
    </>
  );
}

/** Saved image paths in an `image_generate` result (the tool-outputs copies; `dir` copies are not repeated). */
const GENERATED = /^\/.*\/tool-outputs\/.+\.(png|jpe?g|webp|gif)$/i;
const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };

function generatedPaths(name: string, result?: ToolResult): string[] {
  if (name !== "image_generate" || !result || result.is_error) return [];
  return result.content
    .flatMap((c) => (c.type === "text" ? c.text.split("\n") : []))
    .map((l) => l.trim())
    .filter((l) => GENERATED.test(l));
}

/** The images an `image_generate` call saved, shown under its tool block. */
function GeneratedImages({ paths }: { paths: string[] }) {
  if (paths.length === 0) return null;
  return <div className="gen-images">{paths.map((p) => <GeneratedImage key={p} path={p} />)}</div>;
}

function GeneratedImage({ path }: { path: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let url: string | null = null;
    let live = true;
    const type = MIME[path.split(".").pop()!.toLowerCase()];
    api.toolOutputImage(path).then(
      (buf) => {
        if (!live) return;
        url = URL.createObjectURL(new Blob([buf], { type }));
        setSrc(url);
      },
      (e) => live && setError(errText(e)),
    );
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [path]);
  // A forgotten or deleted image only leaves its path behind.
  // Spans: a Markdown image renders inside a paragraph.
  if (error) return <span className="gen-missing muted small" title={error}><Icon name="picture" /> {t.transcript.imageUnavailable}</span>;
  return src ? <img className="gen-img" src={src} alt={t.transcript.generatedImage} title={path} /> : <span className="gen-img gen-loading" />;
}

const DRAFT_PREFIX = "draft:";
interface Draft { text: string; pos: number }
function loadDraft(key?: string): Draft {
  if (!key) return { text: "", pos: 0 };
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT_PREFIX + key) ?? "null");
    if (d && typeof d.text === "string") return { text: d.text, pos: Number(d.pos) || d.text.length };
  } catch { /* corrupt entry: start empty */ }
  return { text: "", pos: 0 };
}
function storeDraft(key: string, text: string, pos: number) {
  try {
    if (text) localStorage.setItem(DRAFT_PREFIX + key, JSON.stringify({ text, pos }));
    else localStorage.removeItem(DRAFT_PREFIX + key);
  } catch { /* storage full or unavailable: drafts are best effort */ }
}
/** Drop a saved draft, e.g. when its bot is deleted. Keys: `bot:<id>`, `task:<id>`. */
export function clearDraft(key: string) {
  try { localStorage.removeItem(DRAFT_PREFIX + key); } catch { /* ignore */ }
}

/**
 * Message box: plain Enter is a newline, Ctrl/Cmd+Enter sends as `queue`, Ctrl/Cmd+Shift+Enter as `interrupt`, and the
 * Send button as `queue` (`composerKey`; what the mode does is the caller's). Grows with its text up to 40vh. `onStop` shows a Stop button.
 * With `draftKey` the text and caret persist in localStorage (saved ~300ms after typing, flushed on unmount), so it survives
 * navigation and restarts. Callers must remount (React `key`) when draftKey changes. `onSend` may resolve to false on
 * failure: the draft is then put back (unless the user already typed something new); a string is shown under the box
 * (what a built-in command did). `put` receives a function that puts texts back in the box, before what is typed
 * (queued messages taken back, as omp does). `hint` replaces the key hint under the box.
 *
 * With `slash`, a `/` at the start opens the command list (omp): typing narrows it, Up/Down pick, Enter or Tab take
 * the command into the box, Ctrl/Cmd(+Shift)+Enter takes it and sends, Esc closes it; a click takes one too. Keys typed
 * while an IME composes are left to the IME.
 */
export function Composer({ placeholder, draftKey, onSend, onStop, onFocus, onType, slash, put, hint }: {
  placeholder: string;
  draftKey?: string;
  onSend: (text: string, mode: SendMode) => void | boolean | string | Promise<unknown>;
  onStop?: () => void;
  onFocus?: () => void;
  onType?: () => void;
  /** Loads the candidates; called each time the list opens, so a skill added meanwhile is in it. */
  slash?: () => Promise<SlashEntry[]>;
  put?: MutableRefObject<((texts: string[]) => void) | null>;
  hint?: string;
}) {
  const initial = useRef<Draft>(null as unknown as Draft);
  if (initial.current === null) initial.current = loadDraft(draftKey);
  const [input, setInput] = useState(initial.current.text);
  const [caret, setCaret] = useState(initial.current.pos);
  const [status, setStatus] = useState<string | null>(null);
  const [entries, setEntries] = useState<SlashEntry[] | null>(null);
  const [active, setActive] = useState(0);
  // The box text the list was closed at (Esc, or a command taken); it opens again once the text changes.
  const [dismissed, setDismissed] = useState<string | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const pendingCaret = useRef<number | null>(null);
  const latest = useRef({ text: initial.current.text, pos: initial.current.pos });
  const timer = useRef<number | undefined>(undefined);
  const flush = () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    if (draftKey) storeDraft(draftKey, latest.current.text, latest.current.pos);
  };
  const flushRef = useRef(flush);
  flushRef.current = flush;
  const change = (text: string, pos: number) => {
    latest.current = { text, pos };
    if (!draftKey) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => flushRef.current(), 300);
  };
  useEffect(() => () => flushRef.current(), []);
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`; // borderless, so scrollHeight is the full height; CSS max-height caps it
    if (pendingCaret.current !== null) {
      el.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
  }, [input]);
  // Restore the caret once (no focus steal); the height effect above already sized the restored text.
  useLayoutEffect(() => {
    const el = ta.current;
    if (el && initial.current.text) el.setSelectionRange(initial.current.pos, initial.current.pos);
  }, []);

  const query = slash ? slashQuery(input, caret) : null;
  const listing = query !== null && input !== dismissed;
  useEffect(() => {
    if (!listing || !slash) return;
    let live = true;
    slash().then((r) => live && setEntries(r), () => live && setEntries([]));
    return () => { live = false; };
  }, [listing]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = listing && entries ? rankSlash(entries, query ?? "") : [];
  const open = shown.length > 0;
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const builtinOf = (text: string) =>
    entries?.find((e) => e.builtin && (text === `/${e.name}` || text.startsWith(`/${e.name} `)));
  const send = (raw = input, mode: SendMode = "queue") => {
    const text = raw.trim();
    if (!text) return;
    const cmd = builtinOf(text);
    setInput("");
    setCaret(0);
    change("", 0);
    flush();
    setStatus(cmd ? t.slash.running(cmd.name) : null);
    Promise.resolve(onSend(text, mode)).then(
      (r) => {
        setStatus(typeof r === "string" ? r : null);
        if (r === false) restore(text);
      },
      () => {
        setStatus(null);
        restore(text);
      },
    );
  };
  const restore = (text: string) => {
    if (latest.current.text) return; // the user has started something new
    setInput(text);
    change(text, text.length);
  };
  const edit = (text: string, pos: number) => {
    onType?.();
    setStatus(null);
    setInput(text);
    setCaret(pos);
    change(text, pos);
  };
  const take = (e: SlashEntry) => {
    const next = acceptSlash(input, caret, e);
    pendingCaret.current = next.caret;
    edit(next.text, next.caret);
    setDismissed(next.text);
    ta.current?.focus();
    return next.text;
  };
  if (put) {
    put.current = (texts) => {
      const text = [...texts, latest.current.text].filter((x) => x.trim()).join("\n\n");
      pendingCaret.current = text.length;
      edit(text, text.length);
      ta.current?.focus();
    };
  }
  const onKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    // installImeEnterGuard drops IME commit Enters before they reach here; arrows and Tab still belong to the IME.
    const listing = open && !e.nativeEvent.isComposing && e.keyCode !== 229;
    const k = composerKey(e, listing);
    if (!k) return;
    if (k.do === "move") {
      const n = shown.length;
      setActive((a) => (a + (k.by === 1 ? 1 : n - 1)) % n);
    } else if (k.do === "take") {
      const text = take(shown[Math.min(active, shown.length - 1)]);
      if (k.send) send(text, k.send);
    } else if (k.do === "close") {
      setDismissed(input);
    } else send(input, k.mode);
    e.preventDefault();
    if (listing) e.stopPropagation();
  };
  const describe = (e: SlashEntry) => (e.builtin ? t.slash.builtin[e.builtin] : [e.description, ""]);
  // The composer floats over the transcript; the log reads --composer-h to keep its last lines clear of it (App.css).
  const form = useRef<HTMLFormElement>(null);
  useLayoutEffect(() => {
    const el = form.current;
    const host = el?.parentElement;
    if (!el || !host) return;
    const ro = new ResizeObserver(() => host.style.setProperty("--composer-h", `${el.offsetHeight}px`));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <form ref={form} className="composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <div className="composer-box" onClick={() => ta.current?.focus()}>
      {open && (
        // mousedown would take the focus from the box; the click below still picks.
        <div ref={list} id={listId} className="slash-pop" role="listbox" onMouseDown={(e) => e.preventDefault()}>
          {shown.map((e, i) => {
            const [desc, hint] = describe(e);
            return (
              <div
                key={e.name}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={`slash-item ${i === active ? "active" : ""}`}
                title={desc}
                onMouseMove={() => i !== active && setActive(i)}
                onClick={(ev) => { ev.stopPropagation(); take(e); }}
              >
                <span className="slash-name">/{e.name}</span>
                {hint && <span className="muted">{hint}</span>}
                <span className="muted ellipsis">{desc}</span>
              </div>
            );
          })}
        </div>
      )}
      <textarea
        ref={ta}
        rows={2}
        value={input}
        placeholder={placeholder}
        role={slash ? "combobox" : undefined}
        aria-expanded={slash ? open : undefined}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${active}` : undefined}
        onFocus={onFocus}
        onSelect={(e) => {
          latest.current.pos = e.currentTarget.selectionStart;
          setCaret(e.currentTarget.selectionStart);
        }}
        onChange={(e) => edit(e.target.value, e.target.selectionStart)}
        onKeyDown={onKey}
      />
      <div className="composer-actions">
        <span className="muted small">{status ?? hint ?? t.transcript.sendHint}</span>
        <span className="spacer" />
        {onStop && <button type="button" className="ghost small" onClick={onStop}><Icon name="stop-circle" /> {t.transcript.stop}</button>}
        <button type="submit" className="primary small" disabled={!input.trim()}><Icon name="paper-plane" /> {t.transcript.send}</button>
      </div>
      </div>
    </form>
  );
}
