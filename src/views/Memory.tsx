import { useState } from "react";
import { api, type Memory, type MemoryVisibility, type Scope } from "../api";
import { Icon, useToast } from "../components";
import { attempt, fmtTime, useAsync } from "../util";

// ponytail: minimal M10 P1 view (visibility and title). Triggers, stale review and the budget meter come in P3.
const VISIBILITIES: { id: MemoryVisibility; icon: string; hint: string }[] = [
  { id: "pinned", icon: "thumbtack", hint: "Full text always in the prompt (within the pinned budget)" },
  { id: "indexed", icon: "list", hint: "Title and id in the prompt; the body is read on demand" },
  { id: "search", icon: "search", hint: "Not in the prompt; found by memory_search" },
];

export function MemoryView({ scope }: { scope: Scope }) {
  const [visibility, setVisibility] = useState<MemoryVisibility | null>("pinned");
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState<Memory[] | null>(null);
  const [editing, setEditing] = useState<{ id: number; text: string; title: string } | null>(null);
  const [draft, setDraft] = useState({ text: "", title: "", expiresDays: "" });
  const list = useAsync(() => api.memoryList(scope, visibility), [scope.kind, scope.id, visibility]);
  const toast = useToast();

  const refresh = () => {
    list.reload();
    setSearched(null);
  };
  const search = () =>
    query.trim() ? attempt(async () => setSearched(await api.memorySearch(scope, query.trim(), visibility)), toast.error) : setSearched(null);

  const rows = searched ?? list.data ?? [];
  const addVisibility = visibility ?? "pinned";

  return (
    <div className="page">
      <div className="row">
        <div className="tabs">
          {VISIBILITIES.map((v) => (
            <button key={v.id} title={v.hint} className={visibility === v.id ? "active" : ""} onClick={() => { setVisibility(v.id); setSearched(null); }}><Icon name={v.icon} /> {v.id}</button>
          ))}
          <button className={visibility === null ? "active" : ""} onClick={() => { setVisibility(null); setSearched(null); }}><Icon name="apps" /> all</button>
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
        {" · memories are permanent; an expiry moves a memory to search"}
        {searched && ` · ${searched.length} hits`}
      </p>
      {list.error && <div className="error">{list.error}</div>}
      {rows.map((m) => (
        <div key={m.id} className="card memory">
          <div className="muted small row">
            <select
              aria-label="Visibility"
              value={m.visibility}
              onChange={(e) => attempt(async () => { await api.memoryUpdate(m.id, { visibility: e.target.value as MemoryVisibility }); refresh(); }, toast.error)}
            >
              {VISIBILITIES.map((v) => <option key={v.id} value={v.id}>{v.id}</option>)}
            </select>
            <span>
              #{m.id} · {m.source} · updated {fmtTime(m.updated_at)}
              {m.hit_count > 0 && ` · used ${m.hit_count}×`}
              {m.expires_at && ` · ${m.expires_at > Date.now() ? "expires" : "expired"} ${fmtTime(m.expires_at)}`}
            </span>
            {m.stale && <span className="tag">needs review</span>}
          </div>
          {editing?.id === m.id ? (
            <div className="form">
              <input placeholder="Title (default: first line)" value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} />
              <textarea rows={3} value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} />
              <div className="row end">
                <button className="ghost" onClick={() => setEditing(null)}>Cancel</button>
                <button onClick={() => attempt(async () => { await api.memoryUpdate(m.id, { text: editing.text, title: editing.title }); setEditing(null); refresh(); }, toast.error)}><Icon name="disk" /> Save</button>
              </div>
            </div>
          ) : (
            <div className="row">
              <div className="grow">
                {m.title && <div><b>{m.title}</b></div>}
                <div className="pre">{m.text}</div>
              </div>
              <button className="ghost" aria-label="Edit memory" title="Edit memory" onClick={() => setEditing({ id: m.id, text: m.text, title: m.title })}><Icon name="pencil" /></button>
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
        <div className="muted small">Add as <b>{addVisibility}</b></div>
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
