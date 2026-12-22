// Report cards and answer forms (`reports.rs`, `forms.rs`). A report card sits in the bot's chat where its
// harness note is: who it is from and the author's explanation, with a button that opens its form in the form
// panel of the task tray. The panel holds every open form: a report's (its answer goes on by itself, to the
// task or to the bot) and a bot's quick form of `ask_user` (questions only; the answer goes to the bot).
// Above them, the approvals MCP servers wait for in the middle of a tool call (`mcp_input.rs`): only the user
// answers them here, and the call goes on. 「質問を送る」 asks the bot in the user's own words. A closed card keeps its explanation folded and says what
// became of it. A task's completion report (no decisions, no form) stays open with its whole report.
import { Fragment, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { api, cardText, type Bot, type FormAnswer, type McpAction, type McpApproval, type QueueBody, type QueueEntry, type UserForm } from "../api";
import { cardClosed, enterAction, focusRequests, unanswered, type Draft } from "../forms";
import { contentOf, fieldsOf, initialDraft, missing, type Field, type FieldDraft, type FieldValue } from "../mcpApproval";
import { Avatar, Icon, useUi } from "../components";
import { t } from "../i18n";
import { attempt, errText, fmtCountdown, fmtTime, useAsync, useCoreEvent, useNow } from "../util";
import { Md } from "./Transcript";

// ponytail: drafts live in memory, so switching views keeps them and a webview reload drops them.
const drafts = new Map<number, Draft>();
/** The questions the user ticked to ask the bot about, and what they wrote about each (kept like drafts). */
type Asks = Record<string, string>;
const asking = new Map<number, Asks>();

/** The report the form panel asked to show: its card scrolls into view now, or once the chat renders it. */
const reportFocus = focusRequests();
export const focusReport = (id: number) => reportFocus.request(id);

/** A report card asks the task tray to show a form: the tray opens the form panel and scrolls to it. */
const OPEN_FORM = "harness-open-form";
export const openForm = (id: number) => window.dispatchEvent(new CustomEvent<number>(OPEN_FORM, { detail: id }));
export function useOpenFormRequest(onOpen: (formId: number) => void) {
  const cb = useRef(onOpen);
  cb.current = onOpen;
  useEffect(() => {
    const on = (e: Event) => cb.current((e as CustomEvent<number>).detail);
    window.addEventListener(OPEN_FORM, on);
    return () => window.removeEventListener(OPEN_FORM, on);
  }, []);
}

/** A completion report as Markdown: its card text, the outcome when an explanation took the card's place,
 * then each list it has under its heading. */
export function reportText(b: QueueBody): string {
  const parts = [cardText(b)];
  if (b.explanation && b.outcome) parts.push(`**${t.forms.report.outcome}**\n\n${b.outcome}`);
  for (const key of ["commits", "files", "checks", "risks"] as const) {
    const list = b[key] ?? [];
    if (list.length) parts.push(`**${t.forms.report[key]}**\n\n${list.map((l) => `- ${l}`).join("\n")}`);
  }
  return parts.filter((p) => p.trim()).join("\n\n");
}

/** One report card, live: it re-reads its report and form when either changes. */
export function ReportCard({ entryId, botName, onOpenTask }: { entryId: number; botName: string; onOpenTask?: (taskId: number) => void }) {
  const ui = useUi();
  const [entry, setEntry] = useState<QueueEntry | null>(null);
  const [form, setForm] = useState<UserForm | null>(null);
  const el = useRef<HTMLElement>(null);
  // Reads can finish out of order: only the latest one's answer is kept.
  const read = useRef(0);
  const load = () => {
    const n = ++read.current;
    return api.reportGet(entryId).then(async (e) => {
      if (n !== read.current) return;
      setEntry(e);
      if (e.form_id == null) return;
      const f = await api.formGet(e.form_id);
      if (n === read.current) setForm(f);
    }, (err) => n === read.current && ui.error(errText(err)));
  };
  useEffect(() => void load(), [entryId]); // eslint-disable-line react-hooks/exhaustive-deps
  useCoreEvent((e) => {
    if ((e.type === "report_changed" && e.report_id === entryId) || (e.type === "form_changed" && e.form_id === form?.id)) load();
  });
  const show = () => el.current?.scrollIntoView({ block: "center" });
  useEffect(() => {
    if (entry && reportFocus.take(entryId)) show();
  }, [entry, entryId]);
  useEffect(() => reportFocus.subscribe((id) => id === entryId && !!el.current && (show(), true)), [entryId]);

  if (!entry) return <section className="report-card muted small">{t.forms.loading}</section>;
  // A completion report (a task's report without decisions) has no form: it stays open, with the whole report.
  const done = entry.form_id == null && entry.body.decisions.length === 0;
  const closed = done ? null : cardClosed(entry.status, entry.note, form?.via ?? null);
  const from = entry.task_id != null
    ? <a className="link" onClick={() => onOpenTask?.(entry.task_id!)}>{t.forms.fromTask(entry.task_id, entry.task_title ?? "")}</a>
    : <span>{t.forms.fromBot(botName)}</span>;
  const head = (
    <header className="row task-line">
      <Icon name={done ? "list-check" : "interrogation"} />
      <b className="ellipsis grow">{from}</b>
      {closed && <span className="tag">{t.forms.status[closed]}</span>}
      <span className="muted small nowrap">{fmtTime(entry.created_at)}</span>
    </header>
  );
  if (closed) {
    return (
      <section ref={el} className="report-card closed">
        <details>
          <summary>{head}</summary>
          <Md text={cardText(entry.body)} />
          {form?.status === "answered" && <Answers form={form} />}
        </details>
      </section>
    );
  }
  return (
    <section ref={el} className="report-card">
      {head}
      <Md text={done ? reportText(entry.body) : cardText(entry.body)} />
      {form && (
        <footer className="row">
          <button type="button" className="primary small" onClick={() => openForm(form.id)}>
            <Icon name="pen-field" /> {t.forms.openForm(form.questions.length)}
          </button>
        </footer>
      )}
    </section>
  );
}

/** Every bot's open forms, live. `onNew` fires when a form opens. Forms of deleted bots are left out. */
export function useOpenForms(bots: Bot[], onNew: (formId: number) => void) {
  const list = useAsync(() => api.formsList(null), []);
  useCoreEvent((e) => {
    if (e.type !== "form_changed") return;
    list.reload();
    if (e.status === "open") onNew(e.form_id);
  });
  return (list.data ?? []).flatMap((form) => {
    const bot = bots.find((b) => b.id === form.bot_id);
    return bot ? [{ form, bot }] : [];
  });
}

/** The open form of a report (its decisions), or undefined when the report has none (no decisions, or already closed). */
export function formOfReport(forms: { form: { id: number; entry_id: number | null } }[], entryId: number): number | undefined {
  return forms.find(({ form }) => form.entry_id === entryId)?.form.id;
}

/** Whether the form the user just finished here was the last open one (then the tray goes back to the awaiting panel). */
export function lastFormDone(openIds: number[], doneId: number): boolean {
  return openIds.every((id) => id === doneId);
}

/** The form panel of the task tray: every open form, oldest first. `focus` scrolls one into view. `onClosed(id)` fires
 * after the user submitted or closed a form here, not when it closed elsewhere (Discord, a report resolved). */
export function FormPanel({ forms, approvals, bots, focus, onOpenTask, onOpenBot, onClosed }: { forms: ReturnType<typeof useOpenForms>; approvals: McpApproval[]; bots: Bot[]; focus: { id: number; n: number } | null; onOpenTask: (taskId: number) => void; onOpenBot: (botId: number) => void; onClosed: (formId: number) => void }) {
  const now = useNow(30_000);
  return (
    <>
      {approvals.map((a) => <PanelApproval key={`mcp-${a.id}`} approval={a} bot={bots.find((b) => b.id === a.bot_id)} now={now} onOpenTask={onOpenTask} onOpenBot={onOpenBot} />)}
      {forms.map(({ form, bot }) => <PanelForm key={form.id} form={form} bot={bot} now={now} focused={focus?.id === form.id ? focus.n : 0} onOpenTask={onOpenTask} onOpenBot={onOpenBot} onClosed={() => onClosed(form.id)} />)}
      {forms.length === 0 && approvals.length === 0 && <div className="muted small pad">{t.forms.none}</div>}
    </>
  );
}

/** One open form in the panel: where it comes from (a report's form links back to its card in the chat), then
 * the questions. */
function PanelForm({ form, bot, now, focused, onOpenTask, onOpenBot, onClosed }: { form: UserForm; bot: Bot; now: number; focused: number; onOpenTask: (taskId: number) => void; onOpenBot: (botId: number) => void; onClosed: () => void }) {
  const ui = useUi();
  const el = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focused) el.current?.scrollIntoView({ block: "start" });
  }, [focused]);
  const entry = form.entry_id;
  const toCard = () => {
    if (entry == null) return;
    focusReport(entry);
    onOpenBot(bot.id);
  };
  const title = entry == null
    ? form.title || t.forms.quick(bot.name)
    : form.task_id != null ? t.forms.fromTask(form.task_id, form.task_title ?? "") : t.forms.fromBot(bot.name);
  const dismiss = () =>
    ui.ask(entry == null ? t.forms.confirmDiscardQuick : t.forms.confirmDiscard).then(async (ok) => {
      if (ok && await attempt(() => (entry == null ? api.formDismiss(form.id) : api.reportDismiss(entry)), ui.error)) onClosed();
    });
  return (
    <section ref={el} className={focused ? "panel-form focused" : "panel-form"} key={focused}>
      <header className="row task-line">
        <Avatar avatar={bot.avatar} name={bot.name} size={22} />
        <b className="ellipsis grow">
          {form.task_id != null && entry != null ? <a className="link" onClick={() => onOpenTask(form.task_id!)}>{title}</a> : title}
        </b>
        <span className="muted small nowrap">{fmtCountdown(now - form.created_at, true)}</span>
      </header>
      {entry != null && <a className="link small" onClick={toCard}>{t.forms.readCard(bot.name)}</a>}
      <FormBody form={form} botName={bot.name} onDismiss={dismiss} onSent={onClosed} />
    </section>
  );
}

/** What the user answered, question by question. */
function Answers({ form }: { form: UserForm }) {
  return (
    <dl className="card-answers">
      {form.questions.map((q) => {
        const a = form.answers.find((x) => x.id === q.id);
        return (
          <div key={q.id}>
            <dt>{q.question}</dt>
            <dd>{[a?.selected.join(", "), a?.other].filter(Boolean).join(" / ")}</dd>
          </div>
        );
      })}
    </dl>
  );
}

function FormBody({ form, botName, onDismiss, onSent }: { form: UserForm; botName: string; onDismiss: () => void; onSent: () => void }) {
  const ui = useUi();
  const [draft, setDraftState] = useState<Draft>(() => drafts.get(form.id) ?? {});
  const [asks, setAsksState] = useState<Asks>(() => asking.get(form.id) ?? {});
  const [busy, setBusy] = useState(false);
  const setDraft = (d: Draft) => {
    drafts.set(form.id, d);
    setDraftState(d);
  };
  const of = (id: string) => draft[id] ?? { selected: [], other: "" };
  const choose = (id: string, option: string, multi: boolean) => {
    const cur = of(id);
    const selected = cur.selected.includes(option) ? cur.selected.filter((o) => o !== option) : multi ? [...cur.selected, option] : [option];
    setDraft({ ...draft, [id]: { ...cur, selected } });
  };
  const send = async (d: Draft) => {
    if (unanswered(form.questions, d).length > 0) return;
    const answers: FormAnswer[] = form.questions.map((q) => ({ id: q.id, selected: d[q.id]?.selected ?? [], other: d[q.id]?.other ?? "" }));
    setBusy(true);
    // The first answer wins: a refused one says why (the card then shows what became of the report).
    const ok = await attempt(() => api.formAnswer(form.id, answers), ui.error);
    setBusy(false);
    if (ok) {
      drafts.delete(form.id);
      asking.delete(form.id);
      onSent();
    }
  };
  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    if (!busy) send(draft);
  };
  // Only the Submit button sends, or Ctrl/Cmd+Enter: a plain Enter in a field (or the one that confirms an IME
  // conversion) would send half an answer. Buttons keep their own Enter.
  const onKeyDown = (ev: KeyboardEvent<HTMLFormElement>) => {
    if (!(ev.target instanceof HTMLInputElement)) return;
    const act = enterAction({ key: ev.key, metaKey: ev.metaKey, ctrlKey: ev.ctrlKey, isComposing: ev.nativeEvent.isComposing, keyCode: ev.keyCode });
    if (act === "none") return;
    ev.preventDefault();
    if (act === "submit" && !busy) send(draft);
  };
  // Every question takes its recommendation; what the user wrote in the free-text fields is kept.
  const sendRecommended = () =>
    send(Object.fromEntries(form.questions.map((q) => [q.id, { selected: [q.recommended!], other: of(q.id).other }])));
  const setAsks = (a: Asks) => {
    asking.set(form.id, a);
    setAsksState(a);
  };
  // The ask field takes the focus only right after the user ticks its question, not whenever the card mounts.
  const focusAsk = useRef<string | null>(null);
  const toggleAsk = (id: string) => {
    const { [id]: was, ...rest } = asks;
    focusAsk.current = was === undefined ? id : null;
    setAsks(was === undefined ? { ...asks, [id]: "" } : rest);
  };
  const asked = form.questions.filter((q) => asks[q.id] !== undefined);
  // One message from the user, one bot turn in this chat; the form and its draft stay, the ticks are spent.
  const sendAsks = async () => {
    setBusy(true);
    const ok = await attempt(() => api.formExplain(form.id, asked.map((q) => ({ id: q.id, text: asks[q.id] }))), ui.error);
    setBusy(false);
    if (ok) setAsks({});
  };
  const left = unanswered(form.questions, draft);
  const isLeft = (id: string) => left.some((q) => q.id === id);
  const allRecommended = form.questions.every((q) => q.recommended);

  return (
    <form className="form-card" onSubmit={submit} onKeyDown={onKeyDown}>
      {form.questions.map((q) => (
        <fieldset key={q.id} aria-invalid={isLeft(q.id)}>
          <legend>
            <input type="checkbox" className="ask" title={t.forms.askPick} aria-label={t.forms.askPick} checked={asks[q.id] !== undefined} onChange={() => toggleAsk(q.id)} />
            {q.question}
            {/* Unanswered is told by text, not by colour. */}
            {isLeft(q.id) && <span className="unanswered muted">{t.forms.unanswered}</span>}
          </legend>
          {asks[q.id] !== undefined && (
            <input type="text" className="ask" ref={(el) => { if (el && focusAsk.current === q.id) { focusAsk.current = null; el.focus(); } }} placeholder={t.forms.askText} aria-label={t.forms.askText} value={asks[q.id]}
              onChange={(ev) => setAsks({ ...asks, [q.id]: ev.target.value })} />
          )}
          {/* The reason belongs to the recommendation; without one it sits under the question. */}
          {q.reason && !q.recommended && <small className="muted" title={q.reason}>{q.reason}</small>}
          {q.options.map((o) => {
            const rec = o === q.recommended;
            return (
              <label key={o} className={rec ? "option recommended" : "option"} title={rec ? t.forms.recommended : undefined}>
                {/* A radio that can be cleared again: onClick toggles, onChange only satisfies React. */}
                <input type={q.multi ? "checkbox" : "radio"} checked={of(q.id).selected.includes(o)} onClick={() => choose(q.id, o, q.multi)} onChange={() => {}} />
                {o}
                {rec && q.reason && <small className="muted" title={q.reason}>{q.reason}</small>}
              </label>
            );
          })}
          <input type="text" placeholder={t.forms.other} aria-label={t.forms.other} value={of(q.id).other}
            onChange={(ev) => setDraft({ ...draft, [q.id]: { ...of(q.id), other: ev.target.value } })} />
        </fieldset>
      ))}
      {/* Two rows to fit the tray: asking and discarding, then answering. */}
      <footer className="row">
        <button type="button" className="ghost small" title={t.forms.askSendHint(botName)} disabled={busy || asked.length === 0} onClick={sendAsks}><Icon name="comment-question" /> {t.forms.askSend}</button>
        <span className="spacer" />
        <button type="button" className="ghost small" title={t.forms.discardHint} disabled={busy} onClick={onDismiss}><Icon name="trash" /> {t.forms.discard}</button>
      </footer>
      <footer className="row">
        {allRecommended && <button type="button" className="small" disabled={busy} onClick={sendRecommended}>{t.forms.answerRecommended}</button>}
        <span className="spacer" />
        {left.length > 0 && <span className="muted small">{t.forms.left(left.length)}</span>}
        <button type="submit" className="primary small" title={t.forms.submitHint} disabled={busy || left.length > 0}><Icon name="paper-plane" /> {t.forms.submit}</button>
      </footer>
    </form>
  );
}

/** The approvals MCP servers wait for, oldest first, live. `onNew` fires when one opens. */
export function useApprovals(onNew: () => void) {
  const list = useAsync(() => api.mcpApprovals(), []);
  const seen = useRef<Set<number> | null>(null);
  const cb = useRef(onNew);
  cb.current = onNew;
  useCoreEvent((e) => e.type === "mcp_input_changed" && list.reload());
  useEffect(() => {
    if (!list.data) return;
    const was = seen.current;
    seen.current = new Set(list.data.map((a) => a.id));
    if (was && list.data.some((a) => !was.has(a.id))) cb.current();
  }, [list.data]);
  return list.data ?? [];
}

// ponytail: like the forms' drafts, in memory.
const approvalDrafts = new Map<number, Record<string, FieldDraft>>();

/** One approval in the panel: the server and tool, whose call it is, the arguments, then each request's message
 * and fields. Sending accepts with what was filled in; 拒否 and 取消 tell the server without content. */
function PanelApproval({ approval: a, bot, now, onOpenTask, onOpenBot }: { approval: McpApproval; bot: Bot | undefined; now: number; onOpenTask: (taskId: number) => void; onOpenBot: (botId: number) => void }) {
  const ui = useUi();
  const m = t.forms.mcp;
  const fields = a.elicitations.map((e) => fieldsOf(e.schema));
  const [draft, setDraftState] = useState<Record<string, FieldDraft>>(
    () => approvalDrafts.get(a.id) ?? Object.fromEntries(a.elicitations.map((e) => [e.key, initialDraft(e.schema)])),
  );
  const [busy, setBusy] = useState(false);
  const set = (key: string, name: string, v: FieldValue) => {
    const d = { ...draft, [key]: { ...draft[key], [name]: v } };
    approvalDrafts.set(a.id, d);
    setDraftState(d);
  };
  const left = a.elicitations.flatMap((e, i) => missing(fields[i], draft[e.key] ?? {}));
  const send = async (action: McpAction) => {
    if (busy || (action === "accept" && left.length > 0)) return;
    const content = action === "accept" ? Object.fromEntries(a.elicitations.map((e, i) => [e.key, contentOf(fields[i], draft[e.key] ?? {})])) : {};
    setBusy(true);
    const ok = await attempt(() => api.mcpApprovalAnswer(a.id, action, content), ui.error);
    setBusy(false);
    if (ok) approvalDrafts.delete(a.id);
  };
  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    send("accept");
  };
  // As in the answer forms, only the button or Ctrl/Cmd+Enter sends.
  const onKeyDown = (ev: KeyboardEvent<HTMLFormElement>) => {
    if (!(ev.target instanceof HTMLInputElement)) return;
    const act = enterAction({ key: ev.key, metaKey: ev.metaKey, ctrlKey: ev.ctrlKey, isComposing: ev.nativeEvent.isComposing, keyCode: ev.keyCode });
    if (act === "none") return;
    ev.preventDefault();
    if (act === "submit") send("accept");
  };
  return (
    <section className="panel-form">
      <header className="row task-line">
        {bot ? <Avatar avatar={bot.avatar} name={bot.name} size={22} /> : <Icon name="plug-connection" />}
        <b className="ellipsis grow">{a.server} / {a.tool}</b>
        <span className="muted small nowrap">{fmtCountdown(now - a.created_at, true)}</span>
      </header>
      {a.task_id != null
        ? <a className="link small" onClick={() => onOpenTask(a.task_id!)}>{m.task(a.task_id, a.task_title ?? "")}</a>
        : bot && <a className="link small" onClick={() => onOpenBot(bot.id)}>{m.bot(bot.name)}</a>}
      <details className="block" open>
        <summary>{m.args}</summary>
        <pre className="tool-args">{JSON.stringify(a.arguments, null, 2)}</pre>
      </details>
      <form className="form-card" onSubmit={submit} onKeyDown={onKeyDown}>
        {a.elicitations.map((e, i) => (
          <Fragment key={e.key}>
            {e.message && <p className="approval-message">{e.message}</p>}
            {fields[i].map((f) => <ApprovalField key={f.name} field={f} value={draft[e.key]?.[f.name]} onChange={(v) => set(e.key, f.name, v)} />)}
          </Fragment>
        ))}
        <footer className="row">
          <button type="button" className="ghost small" title={m.cancelHint} disabled={busy} onClick={() => send("cancel")}><Icon name="cross-circle" /> {m.cancel}</button>
          <span className="spacer" />
          <button type="button" className="ghost small" title={m.declineHint} disabled={busy} onClick={() => send("decline")}><Icon name="ban" /> {m.decline}</button>
        </footer>
        <footer className="row">
          <span className="spacer" />
          {left.length > 0 && <span className="muted small">{t.forms.left(left.length)}</span>}
          <button type="submit" className="primary small" title={m.submitHint} disabled={busy || left.length > 0}><Icon name="paper-plane" /> {m.submit}</button>
        </footer>
      </form>
    </section>
  );
}

/** One field of a request's schema: options (one, or several) for a choice, a box for yes or no, else text. */
function ApprovalField({ field: f, value, onChange }: { field: Field; value: FieldValue | undefined; onChange: (v: FieldValue) => void }) {
  const isLeft = missing([f], value === undefined ? {} : { [f.name]: value }).length > 0;
  const picked = Array.isArray(value) ? value : [];
  return (
    <fieldset aria-invalid={isLeft}>
      <legend>
        {f.label}
        {isLeft && <span className="unanswered muted">{t.forms.unanswered}</span>}
      </legend>
      {f.description && <small className="muted" title={f.description}>{f.description}</small>}
      {f.options.map((o) => {
        const checked = f.kind === "multi" ? picked.includes(o.value) : value === o.value;
        const next = f.kind === "multi" ? (checked ? picked.filter((x) => x !== o.value) : [...picked, o.value]) : o.value;
        return (
          <label key={o.value} className="option">
            <input type={f.kind === "multi" ? "checkbox" : "radio"} checked={checked} onChange={() => onChange(next)} />
            {o.label}
          </label>
        );
      })}
      {f.kind === "boolean" && (
        <label className="option">
          <input type="checkbox" checked={value === true} onChange={(ev) => onChange(ev.target.checked)} />
          {t.forms.mcp.yes}
        </label>
      )}
      {(f.kind === "text" || f.kind === "number" || f.kind === "integer") && (
        <input type="text" inputMode={f.kind === "text" ? undefined : "decimal"} aria-label={f.label} value={typeof value === "string" ? value : ""} onChange={(ev) => onChange(ev.target.value)} />
      )}
    </fieldset>
  );
}
