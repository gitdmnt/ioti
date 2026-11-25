// Reports to the user (`report_to_user`): the bot view's Reports tab. One report per topic: Markdown sections
// written by the bot or its tasks, then one form with every decision item.
import { useState } from "react";
import { api, type Report, type ReportAnswers, type ReportItem, type ReportSection } from "../api";
import { Icon, useToast } from "../components";
import { attempt, fmtTime, useAsync, useCoreEvent } from "../util";
import { Md } from "./Transcript";

const HISTORY = 20;

/** Open reports of the bot (tab badge); `report_changed` events keep it live. */
export function useOpenReports(botId: number) {
  const counts = useAsync(api.reportsOpenCounts, []);
  useCoreEvent((e) => {
    if (e.type === "report_changed" && e.bot_id === botId) counts.reload();
  });
  return counts.data?.[botId] ?? 0;
}

export function ReportsView({ botId, onOpenTask }: { botId: number; onOpenTask: (taskId: number) => void }) {
  const list = useAsync(() => api.reportsList(botId, HISTORY), [botId]);
  useCoreEvent((e) => {
    if (e.type === "report_changed" && e.bot_id === botId) list.reload();
  });
  const all = list.data ?? [];
  const open = all.filter((r) => r.status === "open");
  const closed = all.filter((r) => r.status !== "open");

  return (
    <div className="page reports">
      {list.error && <div className="error">{list.error}</div>}
      {list.data && open.length === 0 && (
        <p className="muted"><Icon name="memo-circle-check" /> No open reports. When this bot or its tasks need your decision, a report shows up here.</p>
      )}
      {open.map((r, n) => <ReportCard key={r.id} report={r} initiallyOpen={n === 0} onOpenTask={onOpenTask} />)}
      {closed.length > 0 && (
        <>
          <h4 className="muted reports-history">History</h4>
          {closed.map((r) => <ReportCard key={r.id} report={r} initiallyOpen={false} onOpenTask={onOpenTask} />)}
        </>
      )}
    </div>
  );
}

function ReportCard({ report: r, initiallyOpen, onOpenTask }: { report: Report; initiallyOpen: boolean; onOpenTask: (taskId: number) => void }) {
  const isOpen = r.status === "open";
  const pending = r.items.filter((i) => i.answer == null).length;
  const icon = isOpen ? (r.items.length ? "comment-question" : "document") : r.status === "answered" ? "check-circle" : "ban";
  return (
    <details className={`card report ${r.status}`} open={initiallyOpen}>
      <summary>
        <Icon name={icon} />
        <b className="ellipsis grow">{r.title}</b>
        {isOpen && r.items.length > 0 && <span className="tag">{pending} decision{pending === 1 ? "" : "s"}</span>}
        {!isOpen && <span className="muted small">{r.status}</span>}
        <span className="muted small nowrap" title={isOpen ? "last updated" : r.status}>{fmtTime(isOpen ? r.updated_at : r.answered_at)}</span>
      </summary>
      <div className="report-doc">
        {r.sections.map((s) => <SectionView key={s.id} s={s} onOpenTask={onOpenTask} />)}
      </div>
      {isOpen ? <ReportForm report={r} /> : <Answers items={r.items} />}
    </details>
  );
}

/** A section with a quiet byline: who wrote it and when. */
function SectionView({ s, onOpenTask }: { s: ReportSection; onOpenTask: (taskId: number) => void }) {
  return (
    <section className="report-section">
      {s.body && <Md text={s.body} />}
      <div className="report-byline muted small">
        {s.task_id != null ? <a className="link" onClick={() => onOpenTask(s.task_id!)}>task #{s.task_id}</a> : "bot"} · {fmtTime(s.created_at)}
      </div>
    </section>
  );
}

const initial = (items: ReportItem[]): ReportAnswers =>
  Object.fromEntries(items.map((i) => [i.id, i.kind === "multi_choice" ? (i.default ? [i.default] : []) : (i.default ?? "")]));

const filled = (v: string | string[] | undefined) => (Array.isArray(v) ? v.length > 0 : !!v?.trim());

function ReportForm({ report: r }: { report: Report }) {
  const toast = useToast();
  const [values, setValues] = useState<ReportAnswers>(() => initial(r.items));
  const [busy, setBusy] = useState(false);
  const missing = r.items.filter((i) => i.required && !filled(values[i.id]));
  const set = (id: string, v: string | string[]) => setValues((vs) => ({ ...vs, [id]: v }));

  const submit = () => {
    if (busy || missing.length) return;
    setBusy(true);
    attempt(() => api.reportSubmit(r.id, values), toast.error).finally(() => setBusy(false));
  };
  const dismiss = () =>
    toast
      .ask(`Dismiss report "${r.title}"${r.items.length ? " without answering" : ""}?`)
      .then((ok) => ok && attempt(() => api.reportDismiss(r.id), toast.error));

  return (
    <form
      className="report-form"
      onSubmit={(e) => { e.preventDefault(); submit(); }}
      onKeyDown={(e) => {
        // installImeEnterGuard drops IME commit Enters before they reach here.
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          submit();
        }
      }}
    >
      {r.items.length > 0 && <h4>Decisions</h4>}
      {r.items.map((it, n) => (
        <fieldset key={it.id} className="report-item">
          <legend>
            <span className="muted">{n + 1}.</span> {it.question}
            {it.required ? <span className="error" title="required"> *</span> : <span className="muted small"> (optional)</span>}
            {it.task_id != null && <span className="muted small"> · task #{it.task_id}</span>}
          </legend>
          {it.context && <div className="muted small">{it.context}</div>}
          <ItemField item={it} value={values[it.id]} onChange={(v) => set(it.id, v)} />
        </fieldset>
      ))}
      <div className="row">
        <span className="muted small">
          {r.items.length ? `${missing.length ? `${missing.length} required left · ` : ""}Ctrl+Enter to submit` : "Nothing to decide"}
        </span>
        <span className="spacer" />
        <button type="button" className="ghost" onClick={dismiss}><Icon name="cross-circle" /> Dismiss</button>
        <button type="submit" disabled={busy || missing.length > 0}>
          {r.items.length ? <><Icon name="paper-plane" /> Submit answers</> : <><Icon name="check-circle" /> Mark as read</>}
        </button>
      </div>
    </form>
  );
}

function ItemField({ item: it, value, onChange }: { item: ReportItem; value: string | string[] | undefined; onChange: (v: string | string[]) => void }) {
  if (it.kind === "text")
    return <textarea rows={2} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value)} placeholder="Your answer…" />;
  const multi = it.kind === "multi_choice";
  const picked = multi ? ((value as string[]) ?? []) : [value as string];
  return (
    <div className="report-options">
      {it.options.map((o) => (
        <label key={o} className={`report-option ${picked.includes(o) ? "picked" : ""}`}>
          <input
            type={multi ? "checkbox" : "radio"}
            name={`item-${it.id}`}
            checked={picked.includes(o)}
            onChange={(e) => onChange(multi ? (e.target.checked ? [...picked, o] : picked.filter((p) => p !== o)) : o)}
          />
          <span>{o}</span>
          {it.recommended === o && <span className="tag recommended" title="recommended"><Icon name="star" /> recommended</span>}
        </label>
      ))}
    </div>
  );
}

const shown = (it: ReportItem) => {
  if (it.answer == null) return null;
  if (it.kind !== "multi_choice") return it.answer;
  try {
    return (JSON.parse(it.answer) as string[]).join(", ");
  } catch {
    return it.answer;
  }
};

function Answers({ items }: { items: ReportItem[] }) {
  if (!items.length) return null;
  return (
    <dl className="report-answers">
      {items.map((it) => (
        <div key={it.id}>
          <dt>{it.question}</dt>
          <dd>{shown(it) ?? <span className="muted">no answer</span>}</dd>
        </div>
      ))}
    </dl>
  );
}
