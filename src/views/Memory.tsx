import { useRef, useState } from "react";
import {
  api, TRIGGER_EVENTS, type Memory, type MemoryMeter, type MemoryTrigger, type MemoryUsage, type MemoryVisibility, type Scope,
} from "../api";
import { Icon, useUi } from "../components";
import { locale, t } from "../i18n";
import { attempt, fmtTime, useAsync } from "../util";

const VISIBILITIES: { id: MemoryVisibility; icon: string }[] = [
  { id: "pinned", icon: "thumbtack" },
  { id: "indexed", icon: "list" },
  { id: "search", icon: "search" },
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
  const ui = useUi();

  // Searches can finish out of order: only the latest one's answer is kept, and a refresh drops it.
  const searchSeq = useRef(0);
  const clearSearch = () => {
    searchSeq.current++;
    setSearched(null);
  };
  const refresh = () => {
    list.reload();
    triggers.reload();
    usage.reload();
    clearSearch();
  };
  const search = () => {
    if (!query.trim()) return clearSearch();
    const n = ++searchSeq.current;
    return attempt(async () => {
      const r = await api.memorySearch(scope, query.trim(), visibility);
      if (n === searchSeq.current) setSearched(r);
    }, ui.error);
  };
  const save = (m: Memory, e: Draft) =>
    attempt(async () => {
      const expires = fromLocalInput(e.expires);
      await api.memoryUpdate(m.id, {
        text: e.text, title: e.title, invalidate_note: e.note,
        ...(expires !== m.expires_at ? { expires_at: expires } : {}),
      });
      setEditing(null);
      refresh();
    }, ui.error);

  const rows = searched ?? list.data ?? [];
  const addVisibility = visibility ?? "pinned";
  const triggersOf = (id: number) => (triggers.data ?? []).filter((tr) => tr.memory_id === id);

  return (
    <div className="page">
      {usage.data && <BudgetCard scope={scope} usage={usage.data} onDone={refresh} />}
      <div className="row">
        <div className="tabs" role="tablist">
          {VISIBILITIES.map((v) => (
            <button key={v.id} title={t.memory.visibilityHint[v.id]} role="tab" aria-selected={visibility === v.id} onClick={() => { setVisibility(v.id); clearSearch(); }}><Icon name={v.icon} /> {t.memory.visibility[v.id]}</button>
          ))}
          <button role="tab" aria-selected={visibility === null} onClick={() => { setVisibility(null); clearSearch(); }}><Icon name="apps" /> {t.memory.all}</button>
        </div>
        <div className="spacer" />
        <form className="row" onSubmit={(e) => { e.preventDefault(); search(); }}>
          <input placeholder={t.memory.searchPlaceholder} value={query} onChange={(e) => setQuery(e.target.value)} />
          <button type="submit"><Icon name="search" /> {t.memory.search}</button>
          {searched && <button type="button" className="ghost" onClick={() => { clearSearch(); setQuery(""); }}><Icon name="cross-small" /> {t.memory.clear}</button>}
        </form>
      </div>
      <p className="muted small">
        {visibility ? t.memory.visibilityHint[visibility] : t.memory.allMemories}
        {`${t.common.sep}${t.memory.permanence}`}
        {searched && `${t.common.sep}${t.memory.hits(searched.length)}`}
      </p>
      {list.error && <div className="error">{list.error}</div>}
      {rows.map((m) => (
        <div key={m.id} className={`card memory ${m.stale ? "memory-stale" : ""}`}>
          <div className="muted small row wrap">
            <select
              aria-label={t.memory.visibilityLabel}
              value={m.visibility}
              onChange={(e) => attempt(async () => { await api.memoryUpdate(m.id, { visibility: e.target.value as MemoryVisibility }); refresh(); }, ui.error)}
            >
              {VISIBILITIES.map((v) => <option key={v.id} value={v.id}>{t.memory.visibility[v.id]}</option>)}
            </select>
            <span>#{m.id}</span>
            <span className="tag" title={t.memory.sourceTitle}>{m.source}</span>
            <span title={t.memory.created(fmtTime(m.created_at))}>{t.memory.updated(fmtTime(m.updated_at))}</span>
            <span title={t.memory.hitsTitle}>
              <Icon name="eye" /> {m.hit_count}×{m.last_used_at != null && t.memory.lastUsed(fmtTime(m.last_used_at))}
            </span>
            {m.expires_at != null && (
              <span><Icon name="hourglass-end" /> {(m.expires_at > Date.now() ? t.memory.expires : t.memory.expired)(fmtTime(m.expires_at))}</span>
            )}
            {m.stale && (
              <>
                <span className="tag bad" title={t.memory.reviewTitle}><Icon name="exclamation" /> {t.memory.needsReview}</span>
                <button className="small" title={t.memory.reviewedTitle} onClick={() => attempt(async () => { await api.memoryUpdate(m.id, {}); refresh(); }, ui.error)}><Icon name="check" /> {t.memory.reviewed}</button>
              </>
            )}
          </div>
          {editing?.id === m.id ? (
            <div className="form">
              <input placeholder={t.memory.titlePlaceholder} value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} />
              <textarea rows={3} value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} />
              <label>
                {t.memory.invalidWhenLabel}
                <input placeholder={t.memory.invalidWhenPlaceholder} value={editing.note} onChange={(e) => setEditing({ ...editing, note: e.target.value })} />
              </label>
              <div className="row" style={{ alignItems: "flex-end" }}>
                <label>{t.memory.expiresLabel}<input type="datetime-local" value={editing.expires} onChange={(e) => setEditing({ ...editing, expires: e.target.value })} /></label>
                {editing.expires && <button className="ghost small" onClick={() => setEditing({ ...editing, expires: "" })}><Icon name="cross-small" /> {t.memory.noExpiry}</button>}
              </div>
              <TriggerEditor memoryId={m.id} triggers={triggersOf(m.id)} onChange={triggers.reload} />
              <div className="row end">
                <button className="ghost" onClick={() => setEditing(null)}>{t.common.cancel}</button>
                <button onClick={() => save(m, editing)}><Icon name="disk" /> {t.common.save}</button>
              </div>
            </div>
          ) : (
            <div className="row">
              <div className="grow">
                {m.title && <div><b>{m.title}</b></div>}
                <div className="pre">{m.text}</div>
                {m.invalidate_note && <div className="muted small" title={t.memory.judgedTitle}><Icon name="calendar-clock" /> {t.memory.invalidWhen(m.invalidate_note)}</div>}
                {triggersOf(m.id).length > 0 && (
                  <div className="row wrap small">{triggersOf(m.id).map((tr) => <TriggerTag key={tr.id} tr={tr} />)}</div>
                )}
              </div>
              <button
                className="ghost" aria-label={t.memory.editMemory} title={t.memory.editMemory}
                onClick={() => setEditing({ id: m.id, text: m.text, title: m.title, note: m.invalidate_note, expires: toLocalInput(m.expires_at) })}
              ><Icon name="pencil" /></button>
              <button className="ghost" aria-label={t.memory.deleteMemory} title={t.memory.deleteMemory} onClick={() => ui.ask(t.memory.confirmDelete).then((ok) => ok && attempt(async () => { await api.memoryDelete(m.id); refresh(); }, ui.error))}><Icon name="trash" /></button>
            </div>
          )}
        </div>
      ))}
      {rows.length === 0 && !list.error && <p className="muted">{t.memory.none}</p>}
      <form
        className="card form"
        onSubmit={(e) => {
          e.preventDefault();
          const days = parseFloat(draft.expiresDays);
          const expires = days > 0 ? Date.now() + days * 86_400_000 : null;
          attempt(async () => { await api.memoryAdd(scope, addVisibility, draft.text, draft.title.trim() || null, expires); setDraft({ text: "", title: "", expiresDays: "" }); refresh(); }, ui.error);
        }}
      >
        <div className="muted small">{t.memory.addAs(t.memory.visibility[addVisibility])}</div>
        <input placeholder={t.memory.titleOptional} value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
        <textarea rows={2} value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
        <div className="row end">
          <label className="row">{t.memory.expiresInDays}<input className="narrow" value={draft.expiresDays} onChange={(e) => setDraft({ ...draft, expiresDays: e.target.value })} /></label>
          <button type="submit" disabled={!draft.text.trim()}><Icon name="plus" /> {t.common.add}</button>
        </div>
      </form>
    </div>
  );
}

// The target and event stay as written (task:12 done): they are the ids the bot uses in memory triggers.
const triggerText = (tr: MemoryTrigger) => `${tr.target_kind}:${tr.target_id} ${tr.event} → ${t.memory.triggerTo[tr.action] ?? tr.action}`;

function TriggerTag({ tr }: { tr: MemoryTrigger }) {
  return <span className="tag" title={t.memory.triggerTitle(t.memory.targetKind[tr.target_kind] ?? tr.target_kind, tr.target_id, tr.event, t.memory.triggerAction[tr.action] ?? tr.action)}><Icon name="bolt" /> {triggerText(tr)}</span>;
}

function TriggerEditor({ memoryId, triggers, onChange }: { memoryId: number; triggers: MemoryTrigger[]; onChange: () => void }) {
  const [kind, setKind] = useState<MemoryTrigger["target_kind"]>("task");
  const [target, setTarget] = useState("");
  const [event, setEvent] = useState(TRIGGER_EVENTS.task[0]);
  const [action, setAction] = useState<MemoryTrigger["action"]>("expire");
  const ui = useUi();
  const add = () =>
    attempt(async () => { await api.memoryTriggerAdd(memoryId, `${kind}:${target.trim().replace(/^#/, "")}`, event, action); setTarget(""); onChange(); }, ui.error);
  return (
    <div className="form small">
      <div className="muted">{t.memory.triggersHint}</div>
      {triggers.map((tr) => (
        <div key={tr.id} className="row">
          <TriggerTag tr={tr} />
          <button className="ghost small" aria-label={t.memory.removeTrigger} title={t.memory.removeTrigger} onClick={() => attempt(async () => { await api.memoryTriggerDelete(tr.id); onChange(); }, ui.error)}><Icon name="cross-small" /></button>
        </div>
      ))}
      <div className="row wrap">
        <select aria-label={t.memory.targetKindLabel} value={kind} onChange={(e) => { const k = e.target.value as MemoryTrigger["target_kind"]; setKind(k); setEvent(TRIGGER_EVENTS[k][0]); }}>
          {Object.keys(TRIGGER_EVENTS).map((k) => <option key={k} value={k}>{t.memory.targetKind[k] ?? k}</option>)}
        </select>
        <input className="narrow" placeholder="id" aria-label={t.memory.targetId} value={target} onChange={(e) => setTarget(e.target.value)} />
        <select aria-label={t.memory.event} value={event} onChange={(e) => setEvent(e.target.value)}>
          {TRIGGER_EVENTS[kind].map((ev) => <option key={ev} value={ev}>{ev}</option>)}
        </select>
        <select aria-label={t.memory.action} value={action} onChange={(e) => setAction(e.target.value as MemoryTrigger["action"])}>
          <option value="expire">{t.memory.triggerAction.expire}</option>
          <option value="review">{t.memory.triggerAction.review}</option>
        </select>
        <button type="button" className="small" disabled={!/^#?\d+$/.test(target.trim())} onClick={add}><Icon name="plus" /> {t.memory.addTrigger}</button>
      </div>
    </div>
  );
}

/** One part of the prompt's memory as a slot of the bar: filled to what it uses; over = its memories need more than its budget. */
function Slot({ label, m }: { label: string; m: MemoryMeter }) {
  const over = m.wanted > m.budget;
  const shown = over ? m.wanted : m.used;
  return (
    <div className={`budget-slot ${over ? "over" : ""}`}>
      <span className="budget-track"><span style={{ width: `${m.budget > 0 ? Math.min(100, (shown / m.budget) * 100) : 0}%` }} /></span>
      <span>{over && <><Icon name="exclamation" /> </>}{label}</span>
      <span className="num">{shown.toLocaleString(locale)} / {m.budget.toLocaleString(locale)}</span>
    </div>
  );
}

function BudgetCard({ scope, usage, onDone }: { scope: Scope; usage: MemoryUsage; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const ui = useUi();
  const bot = scope.kind === "bot";
  const consolidate = async () => {
    setBusy(true);
    setResult("");
    await attempt(async () => {
      const r = await api.memoryConsolidate(scope.id);
      setResult(t.memory.consolidatedBody(r.merged, r.rewritten, r.retitled, r.demoted, r.promoted, !!r.user_md, r.log_id));
      onDone();
    }, ui.error);
    setBusy(false);
  };
  const parts: [string, MemoryMeter][] = [
    [t.memory.visibility.pinned, usage.pinned],
    ...(bot ? [[t.memory.bodies, usage.ranked] as [string, MemoryMeter]] : []),
    [t.memory.visibility.indexed, usage.index],
  ];
  const empty = usage.total.used === 0 && usage.total.wanted === 0;
  return (
    <div className="card form memory-budget">
      <div className="row">
        <b><Icon name="tachometer-fast" /> {t.memory.usage}</b>
        {empty ? <span className="muted">{t.memory.noData}</span> : <b className="num">{usage.total.used.toLocaleString(locale)} / {usage.total.budget.toLocaleString(locale)}</b>}
        <div className="spacer" />
        {bot && (
          <button className="small" disabled={busy} title={t.memory.consolidateTitle} onClick={consolidate}>
            <Icon name="compress-alt" /> {busy ? t.memory.consolidating : t.memory.consolidateNow}
          </button>
        )}
      </div>
      {/* Slot widths follow the parts' budgets: one token scale. */}
      <div className="budget-bar" style={{ gridTemplateColumns: parts.map(([, m]) => `${m.budget}fr`).join(" ") }}>
        {parts.map(([label, m]) => <Slot key={label} label={label} m={m} />)}
      </div>
      {result && <div className="muted small pre">{t.memory.consolidated}: {result}</div>}
    </div>
  );
}
