import { useState } from "react";
import { api, type Memory, type MemoryLayer, type Scope } from "../api";
import { Icon, useToast } from "../components";
import { attempt, fmtTime, useAsync } from "../util";

const LAYERS: { id: MemoryLayer; icon: string; hint: string }[] = [
  { id: "profile", icon: "user", hint: "Always in the prompt (max 100 items / 4,000 chars)" },
  { id: "log", icon: "time-past", hint: "Dated events; the latest relevant 30 are recalled" },
  { id: "note", icon: "memo-pad", hint: "Short-term, expires" },
  { id: "archive", icon: "archive", hint: "Search only (FTS5)" },
];

export function MemoryView({ scope }: { scope: Scope }) {
  const [layer, setLayer] = useState<MemoryLayer | null>("profile");
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState<Memory[] | null>(null);
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null);
  const [draft, setDraft] = useState({ text: "", expiresDays: "" });
  const list = useAsync(() => api.memoryList(scope, layer), [scope.kind, scope.id, layer]);
  const toast = useToast();

  const refresh = () => {
    list.reload();
    setSearched(null);
  };
  const search = () =>
    query.trim() ? attempt(async () => setSearched(await api.memorySearch(scope, query.trim(), layer)), toast.error) : setSearched(null);

  const rows = searched ?? list.data ?? [];
  const profileChars = layer === "profile" ? (list.data ?? []).reduce((n, m) => n + m.text.length, 0) : null;
  const addLayer = layer ?? "note";

  return (
    <div className="page">
      <div className="row">
        <div className="tabs">
          {LAYERS.map((l) => (
            <button key={l.id} title={l.hint} className={layer === l.id ? "active" : ""} onClick={() => { setLayer(l.id); setSearched(null); }}><Icon name={l.icon} /> {l.id}</button>
          ))}
          <button className={layer === null ? "active" : ""} onClick={() => { setLayer(null); setSearched(null); }}><Icon name="list" /> all</button>
        </div>
        <div className="spacer" />
        <form className="row" onSubmit={(e) => { e.preventDefault(); search(); }}>
          <input placeholder="Full-text search…" value={query} onChange={(e) => setQuery(e.target.value)} />
          <button type="submit"><Icon name="search" /> Search</button>
          {searched && <button type="button" className="ghost" onClick={() => { setSearched(null); setQuery(""); }}><Icon name="cross-small" /> Clear</button>}
        </form>
      </div>
      <p className="muted small">
        {layer ? LAYERS.find((l) => l.id === layer)?.hint : "All layers"}
        {profileChars != null && ` · ${list.data?.length ?? 0}/100 items, ${profileChars}/4000 chars`}
        {searched && ` · ${searched.length} hits`}
      </p>
      {list.error && <div className="error">{list.error}</div>}
      {rows.map((m) => (
        <div key={m.id} className="card memory">
          <div className="muted small">
            <span className="tag">{m.layer}</span> #{m.id} · updated {fmtTime(m.updated_at)}
            {m.expires_at && ` · expires ${fmtTime(m.expires_at)}`}
          </div>
          {editing?.id === m.id ? (
            <div className="form">
              <textarea rows={3} value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} />
              <div className="row end">
                <button className="ghost" onClick={() => setEditing(null)}>Cancel</button>
                <button onClick={() => attempt(async () => { await api.memoryUpdate(m.id, editing.text); setEditing(null); refresh(); }, toast.error)}><Icon name="disk" /> Save</button>
              </div>
            </div>
          ) : (
            <div className="row">
              <div className="grow pre">{m.text}</div>
              <button className="ghost" aria-label="Edit memory" title="Edit memory" onClick={() => setEditing({ id: m.id, text: m.text })}><Icon name="pencil" /></button>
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
          const expires = addLayer === "note" && days > 0 ? Date.now() + days * 86_400_000 : null;
          attempt(async () => { await api.memoryAdd(scope, addLayer, draft.text, expires); setDraft({ text: "", expiresDays: "" }); refresh(); }, toast.error);
        }}
      >
        <div className="muted small">Add to <b>{addLayer}</b></div>
        <textarea rows={2} value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
        <div className="row end">
          {addLayer === "note" && (
            <label className="row">expires in days<input className="narrow" value={draft.expiresDays} onChange={(e) => setDraft({ ...draft, expiresDays: e.target.value })} /></label>
          )}
          <button type="submit" disabled={!draft.text.trim()}><Icon name="plus" /> Add</button>
        </div>
      </form>
    </div>
  );
}
