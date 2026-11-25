import { useState } from "react";
import {
  api, TRIGGER_EVENTS, type Memory, type MemoryMeter, type MemoryTrigger, type MemoryUsage, type MemoryVisibility, type Scope,
} from "../api";
import { Icon, Meter, useToast } from "../components";
import { attempt, fmtTime, useAsync } from "../util";

const VISIBILITIES: { id: MemoryVisibility; icon: string; hint: string }[] = [
  { id: "pinned", icon: "thumbtack", hint: "Full text always in the prompt (within the pinned budget)" },
  { id: "indexed", icon: "list", hint: "Title and id in the prompt; the body is read on demand" },
  { id: "search", icon: "search", hint: "Not in the prompt; found by memory_search" },
];

/** ms → value of <input type="datetime-local"> (local time). */
const toLocalInput = (ms: number | null) => {
  if (ms == null) return "";
  const d = new Date(ms);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const fromLocalInput = (v: string) => (v ? new Date(v).getTime() : null);

type Draft = { id: number; text: string; title: string; note: string; expires: string };

export function MemoryView({ scope }: { scope: Scope }) {
  const [visibility, setVisibility] = useState<MemoryVisibility | null>("pinned");
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState<Memory[] | null>(null);
  const [editing, setEditing] = useState<Draft | null>(null);
  const [draft, setDraft] = useState({ text: "", title: "", expiresDays: "" });
  const list = useAsync(() => api.memoryList(scope, visibility), [scope.kind, scope.id, visibility]);
  const triggers = useAsync(() => api.memoryTriggers(scope), [scope.kind, scope.id]);
  const usage = useAsync(() => api.memoryUsage(scope), [scope.kind, scope.id]);
  const toast = useToast();

  const refresh = () => {
    list.reload();
    triggers.reload();
    usage.reload();
    setSearched(null);
  };
  const search = () =>
    query.trim() ? attempt(async () => setSearched(await api.memorySearch(scope, query.trim(), visibility)), toast.error) : setSearched(null);
  const save = (m: Memory, e: Draft) =>
    attempt(async () => {
      const expires = fromLocalInput(e.expires);
      await api.memoryUpdate(m.id, {
        text: e.text, title: e.title, invalidate_note: e.note,
        ...(expires !== m.expires_at ? { expires_at: expires } : {}),
      });
      setEditing(null);
      refresh();
    }, toast.error);

  const rows = searched ?? list.data ?? [];
  const addVisibility = visibility ?? "pinned";
  const triggersOf = (id: number) => (triggers.data ?? []).filter((t) => t.memory_id === id);

  return (
    <div className="page">
      {usage.data && <BudgetCard scope={scope} usage={usage.data} onDone={refresh} />}
      <div className="row">
        <div className="tabs" role="tablist">
          {VISIBILITIES.map((v) => (
            <button key={v.id} title={v.hint} role="tab" aria-selected={visibility === v.id} onClick={() => { setVisibility(v.id); setSearched(null); }}><Icon name={v.icon} /> {v.id}</button>
          ))}
          <button role="tab" aria-selected={visibility === null} onClick={() => { setVisibility(null); setSearched(null); }}><Icon name="apps" /> all</button>
        </div>
        <div className="spacer" />
        <form className="row" onSubmit={(e) => { e.preventDefault(); search(); }}>
          <input placeholder="Full-text search…" value={query} onChange={(e) => setQuery(e.target.value)} />
          <button type="submit"><Icon name="search" /> Search</button>
          {searched && <button type="button" className="ghost" onClick={() => { setSearched(null); setQuery(""); }}><Icon name="cross-small" /> Clear</button>}
        </form>
      </div>
      <p className="muted small">
        {visibility ? VISIBILITIES.find((v) => v.id === visibility)?.hint : "All memories"}
        {" · memories are permanent; an expiry, an expire trigger or a met invalidate condition moves a memory to search"}
        {searched && ` · ${searched.length} hits`}
      </p>
      {list.error && <div className="error">{list.error}</div>}
      {rows.map((m) => (
        <div key={m.id} className={`card memory ${m.stale ? "memory-stale" : ""}`}>
          <div className="muted small row wrap">
            <select
              aria-label="Visibility"
              value={m.visibility}
              onChange={(e) => attempt(async () => { await api.memoryUpdate(m.id, { visibility: e.target.value as MemoryVisibility }); refresh(); }, toast.error)}
            >
              {VISIBILITIES.map((v) => <option key={v.id} value={v.id}>{v.id}</option>)}
            </select>
            <span>#{m.id}</span>
            <span className="tag" title="Who wrote this memory">{m.source}</span>
            <span title={`created ${fmtTime(m.created_at)}`}>updated {fmtTime(m.updated_at)}</span>
            <span title="Times memory_search or memory_get returned it">
              <Icon name="eye" /> {m.hit_count}×{m.last_used_at != null && `, last ${fmtTime(m.last_used_at)}`}
            </span>
            {m.expires_at != null && (
              <span><Icon name="hourglass-end" /> {m.expires_at > Date.now() ? "expires" : "expired"} {fmtTime(m.expires_at)}</span>
            )}
            {m.stale && (
              <>
                <span className="tag bad" title="A review trigger fired or its invalidate condition was judged met"><Icon name="exclamation" /> needs review</span>
                <button className="small" title="Clear the needs-review flag without other changes" onClick={() => attempt(async () => { await api.memoryUpdate(m.id, {}); refresh(); }, toast.error)}><Icon name="check" /> Reviewed</button>
              </>
            )}
          </div>
          {editing?.id === m.id ? (
            <div className="form">
              <input placeholder="Title (default: first line)" value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} />
              <textarea rows={3} value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} />
              <label>
                Invalid when (free text; an LLM checks it after turns and flags or demotes the memory)
                <input placeholder="e.g. the login page ships" value={editing.note} onChange={(e) => setEditing({ ...editing, note: e.target.value })} />
              </label>
              <div className="row" style={{ alignItems: "flex-end" }}>
                <label>Expires (moves to search)<input type="datetime-local" value={editing.expires} onChange={(e) => setEditing({ ...editing, expires: e.target.value })} /></label>
                {editing.expires && <button className="ghost small" onClick={() => setEditing({ ...editing, expires: "" })}><Icon name="cross-small" /> No expiry</button>}
              </div>
              <TriggerEditor memoryId={m.id} triggers={triggersOf(m.id)} onChange={triggers.reload} />
              <div className="row end">
                <button className="ghost" onClick={() => setEditing(null)}>Cancel</button>
                <button onClick={() => save(m, editing)}><Icon name="disk" /> Save</button>
              </div>
            </div>
          ) : (
            <div className="row">
              <div className="grow">
                {m.title && <div><b>{m.title}</b></div>}
                <div className="pre">{m.text}</div>
                {m.invalidate_note && <div className="muted small" title="Judged by an LLM after turns"><Icon name="calendar-clock" /> invalid when: {m.invalidate_note}</div>}
                {triggersOf(m.id).length > 0 && (
                  <div className="row wrap small">{triggersOf(m.id).map((t) => <TriggerTag key={t.id} t={t} />)}</div>
                )}
              </div>
              <button
                className="ghost" aria-label="Edit memory" title="Edit memory"
                onClick={() => setEditing({ id: m.id, text: m.text, title: m.title, note: m.invalidate_note, expires: toLocalInput(m.expires_at) })}
              ><Icon name="pencil" /></button>
              <button className="ghost danger" aria-label="Delete memory" title="Delete memory" onClick={() => toast.ask("Delete this memory permanently?").then((ok) => ok && attempt(async () => { await api.memoryDelete(m.id); refresh(); }, toast.error))}><Icon name="trash" /></button>
            </div>
          )}
        </div>
      ))}
      {rows.length === 0 && !list.error && <p className="muted">No memories.</p>}
      <form
        className="card form"
        onSubmit={(e) => {
          e.preventDefault();
          const days = parseFloat(draft.expiresDays);
          const expires = days > 0 ? Date.now() + days * 86_400_000 : null;
          attempt(async () => { await api.memoryAdd(scope, addVisibility, draft.text, draft.title.trim() || null, expires); setDraft({ text: "", title: "", expiresDays: "" }); refresh(); }, toast.error);
        }}
      >
        <div className="muted small">Add as <b>{addVisibility}</b> (edit it afterwards for an invalidate condition or triggers)</div>
        <input placeholder="Title (optional)" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
        <textarea rows={2} value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
        <div className="row end">
          <label className="row">expires in days<input className="narrow" value={draft.expiresDays} onChange={(e) => setDraft({ ...draft, expiresDays: e.target.value })} /></label>
          <button type="submit" disabled={!draft.text.trim()}><Icon name="plus" /> Add</button>
        </div>
      </form>
    </div>
  );
}

const triggerText = (t: MemoryTrigger) => `${t.target_kind}:${t.target_id} ${t.event} → ${t.action === "expire" ? "search" : "review"}`;

function TriggerTag({ t }: { t: MemoryTrigger }) {
  return <span className="tag" title={`When ${t.target_kind} ${t.target_id} is ${t.event}: ${t.action}`}><Icon name="bolt" /> {triggerText(t)}</span>;
}

function TriggerEditor({ memoryId, triggers, onChange }: { memoryId: number; triggers: MemoryTrigger[]; onChange: () => void }) {
  const [kind, setKind] = useState<MemoryTrigger["target_kind"]>("task");
  const [target, setTarget] = useState("");
  const [event, setEvent] = useState(TRIGGER_EVENTS.task[0]);
  const [action, setAction] = useState<MemoryTrigger["action"]>("expire");
  const toast = useToast();
  const add = () =>
    attempt(async () => { await api.memoryTriggerAdd(memoryId, `${kind}:${target.trim().replace(/^#/, "")}`, event, action); setTarget(""); onChange(); }, toast.error);
  return (
    <div className="form small">
      <div className="muted">Triggers (fire once; expire moves the memory to search, review flags it)</div>
      {triggers.map((t) => (
        <div key={t.id} className="row">
          <TriggerTag t={t} />
          <button className="ghost small danger" aria-label="Remove trigger" title="Remove trigger" onClick={() => attempt(async () => { await api.memoryTriggerDelete(t.id); onChange(); }, toast.error)}><Icon name="cross-small" /></button>
        </div>
      ))}
      <div className="row wrap">
        <select aria-label="Target kind" value={kind} onChange={(e) => { const k = e.target.value as MemoryTrigger["target_kind"]; setKind(k); setEvent(TRIGGER_EVENTS[k][0]); }}>
          {Object.keys(TRIGGER_EVENTS).map((k) => <option key={k} value={k}>{k}</option>)}
        </select>
        <input className="narrow" placeholder="id" aria-label="Target id" value={target} onChange={(e) => setTarget(e.target.value)} />
        <select aria-label="Event" value={event} onChange={(e) => setEvent(e.target.value)}>
          {TRIGGER_EVENTS[kind].map((ev) => <option key={ev} value={ev}>{ev}</option>)}
        </select>
        <select aria-label="Action" value={action} onChange={(e) => setAction(e.target.value as MemoryTrigger["action"])}>
          <option value="expire">expire</option>
          <option value="review">review</option>
        </select>
        <button type="button" className="small" disabled={!/^#?\d+$/.test(target.trim())} onClick={add}><Icon name="plus" /> Add trigger</button>
      </div>
    </div>
  );
}

function MeterRow({ label, hint, m }: { label: string; hint: string; m: MemoryMeter }) {
  const over = m.wanted > m.used;
  return (
    <div className="bar-row" title={hint}>
      <span className="bar-label">{label}</span>
      <Meter fraction={m.budget > 0 ? m.wanted / m.budget : 0} />
      <span className="bar-val">
        {m.used.toLocaleString()} / {m.budget.toLocaleString()}
        {over && <span className="muted"> (wants {m.wanted.toLocaleString()})</span>}
      </span>
    </div>
  );
}

function BudgetCard({ scope, usage, onDone }: { scope: Scope; usage: MemoryUsage; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const bot = scope.kind === "bot";
  const consolidate = async () => {
    setBusy(true);
    await attempt(async () => {
      const r = await api.memoryConsolidate(scope.id);
      toast.push({
        title: "Memory consolidated",
        body: `merged ${r.merged}, rewritten ${r.rewritten}, retitled ${r.retitled}, demoted ${r.demoted}, promoted ${r.promoted}${r.user_md ? ", USER.md updated" : ""}; log #${r.log_id}`,
        kind: "info",
      });
      onDone();
    }, toast.error);
    setBusy(false);
  };
  const rows: [string, string, MemoryMeter][] = bot
    ? [
        ["total", "Whole memory section of the prompt", usage.total],
        ["pinned", "Pinned bodies; the overflow (lowest priority first) becomes index lines", usage.pinned],
        ["bodies", "Indexed bodies relevant to the latest message (shown here for an empty query: newest first)", usage.ranked],
        ["index", "Index lines (id and title) of the other indexed memories", usage.index],
        ["projects", "Memory of the led projects", usage.project],
      ]
    : [
        ["worker", "Worker prompt: pinned bodies plus index", usage.total],
        ["pinned", "Pinned bodies in the worker prompt", usage.pinned],
        ["index", "Index lines in the worker prompt", usage.index],
        ["lead bot", "This project's share of the lead bot's project budget (if shown in full)", usage.project],
      ];
  return (
    <div className="card form memory-budget">
      <div className="row">
        <b><Icon name="tachometer-fast" /> Prompt budget</b>
        <span className="muted small">estimated tokens: used / budget</span>
        <div className="spacer" />
        {bot && (
          <button className="small" disabled={busy} title="Merge, rewrite and demote memories now to keep pinned memory small (never deletes)" onClick={consolidate}>
            <Icon name="compress-alt" /> {busy ? "Consolidating…" : "Consolidate now"}
          </button>
        )}
      </div>
      <div className="bars">
        {rows.map(([label, hint, m]) => <MeterRow key={label} label={label} hint={hint} m={m} />)}
      </div>
      {usage.hidden > 0 && <div className="muted small">{usage.hidden} memories have no line in the prompt (found by memory_search)</div>}
    </div>
  );
}
