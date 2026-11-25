// Reports to the user (`report_to_user`): the bot view's Reports tab. One report per topic: Markdown sections
// written by the bot or its tasks, then one form with every decision item.
import { useLayoutEffect, useRef, useState } from "react";
import { api, type Report, type ReportAnswers, type ReportItem, type ReportNotes, type ReportSection } from "../api";
import { Icon, useToast } from "../components";
import { t } from "../i18n";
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
        <p className="muted"><Icon name="memo-circle-check" /> {t.reports.noneOpen}</p>
      )}
      {open.map((r, n) => <ReportCard key={r.id} report={r} initiallyOpen={n === 0} onOpenTask={onOpenTask} />)}
      {closed.length > 0 && (
        <>
          <h4 className="muted reports-history">{t.reports.history}</h4>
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
        {isOpen && r.items.length > 0 && <span className="tag">{t.reports.decisions(pending)}</span>}
        {!isOpen && <span className="muted small">{t.reports.status[r.status]}</span>}
        <span className="muted small nowrap" title={isOpen ? t.reports.lastUpdated : t.reports.status[r.status]}>{fmtTime(isOpen ? r.updated_at : r.answered_at)}</span>
      </summary>
      {r.sections.map((s) => <SectionView key={s.id} s={s} onOpenTask={onOpenTask} />)}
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
        {s.task_id != null ? <a className="link" onClick={() => onOpenTask(s.task_id!)}>{t.reports.taskRef(s.task_id)}</a> : t.reports.byBot}{t.common.sep}{fmtTime(s.created_at)}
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
  const [notes, setNotes] = useState<ReportNotes>({});
  const [busy, setBusy] = useState(false);
  // Free text alone answers an option item ("other").
  const missing = r.items.filter((i) => i.required && !filled(values[i.id]) && !filled(notes[i.id]));
  const set = (id: string, v: string | string[]) => setValues((vs) => ({ ...vs, [id]: v }));
  const setNote = (id: string, v: string) => setNotes((ns) => ({ ...ns, [id]: v }));

  const submit = () => {
    if (busy || missing.length) return;
    setBusy(true);
    attempt(() => api.reportSubmit(r.id, values, notes), toast.error).finally(() => setBusy(false));
  };
  const dismiss = () =>
    toast
      .ask(t.reports.confirmDismiss(r.title, r.items.length > 0))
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
      {r.items.map((it, n) => (
        <div key={it.id} className="report-item">
          <div className="report-q">
            <span className="muted">{n + 1}.</span> {it.question}
            {it.required ? <span className="error" title={t.reports.required}> *</span> : <span className="muted small">{t.reports.optional}</span>}
            {it.task_id != null && <span className="muted small">{t.common.sep}{t.reports.taskRef(it.task_id)}</span>}
          </div>
          {it.context && <div className="muted small">{it.context}</div>}
          <ItemField item={it} value={values[it.id]} onChange={(v) => set(it.id, v)} note={notes[it.id] ?? ""} onNote={(v) => setNote(it.id, v)} />
        </div>
      ))}
      <div className="row">
        <span className="muted small">
          {r.items.length ? `${missing.length ? `${t.reports.requiredLeft(missing.length)}${t.common.sep}` : ""}${t.reports.submitHint}` : t.reports.nothingToDecide}
        </span>
        <span className="spacer" />
        <button type="button" className="ghost" onClick={dismiss}><Icon name="cross-circle" /> {t.reports.dismiss}</button>
        <button type="submit" disabled={busy || missing.length > 0}>
          {r.items.length ? <><Icon name="paper-plane" /> {t.reports.submitAnswers}</> : <><Icon name="check-circle" /> {t.reports.markRead}</>}
        </button>
      </div>
    </form>
  );
}

function ItemField({ item: it, value, onChange, note, onNote }: {
  item: ReportItem; value: string | string[] | undefined; onChange: (v: string | string[]) => void; note: string; onNote: (v: string) => void;
}) {
  if (it.kind === "text")
    return <textarea rows={2} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value)} placeholder={t.reports.yourAnswer} />;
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
            // A second click on the chosen radio clears it, so free text alone can answer ("other").
            onClick={() => !multi && picked.includes(o) && onChange("")}
          />
          <span>{optionLabel(it, o)}</span>
          {it.recommended === o && <span className="report-rec" title={t.reports.recommended}><Icon name="star" /> {t.reports.recommended}</span>}
        </label>
      ))}
      <NoteField value={note} onChange={onNote} />
    </div>
  );
}

/** One line of free text beside the options; grows with its text. */
function NoteField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const ta = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`; // scrollHeight leaves out the border
  }, [value]);
  return (
    <textarea
      ref={ta}
      className="report-note"
      rows={1}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={t.reports.notePlaceholder}
      title={t.reports.noteTitle}
    />
  );
}

/** yes_no options stay "yes"/"no" on the wire (the bot reads them); only their label is translated. */
const optionLabel = (it: ReportItem, o: string) => (it.kind === "yes_no" && (o === "yes" || o === "no") ? t.common[o] : o);

const shown = (it: ReportItem) => {
  if (it.answer == null) return null;
  if (it.kind !== "multi_choice") return optionLabel(it, it.answer);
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
      {items.map((it) => {
        const picked = shown(it);
        return (
          <div key={it.id}>
            <dt>{it.question}</dt>
            <dd>
              {picked ?? (it.note == null && <span className="muted">{t.reports.noAnswer}</span>)}
              {it.note != null && (
                <div className="report-answer-note">
                  <span className="muted">{picked == null ? t.reports.other : t.reports.note}</span>
                  {it.note}
                </div>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
