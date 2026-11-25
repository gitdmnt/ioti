// Answer forms (`forms.rs`): decisions a bot puts to the user with `ask_user`. They sit in the task tray until
// the user submits or discards them; the submission goes to the bot's main thread and starts a turn. A form
// that closes while it is shown (discarded here, withdrawn by the bot or the queue, answered elsewhere) stays
// in view as a closed card that says so, until the user removes it.
import { useState, type FormEvent } from "react";
import { api, formClosedWhy, type Bot, type FormAnswer, type FormClosedWhy, type UserForm } from "../api";
import { Avatar, Icon, useToast } from "../components";
import { t } from "../i18n";
import { attempt, errText, fmtCountdown, useAsync, useCoreEvent, useNow } from "../util";

type Draft = Record<string, { selected: string[]; other: string }>;
// ponytail: drafts live in memory, so switching tabs keeps them and a webview reload drops them.
const drafts = new Map<number, Draft>();
/** The questions the user ticked to ask the bot about, and what they wrote about each (kept like drafts). */
type Asks = Record<string, string>;
const asking = new Map<number, Asks>();

/** A form that closed while shown; `refused`: the user's own submission came too late and was not sent. */
export interface ClosedForm { form: UserForm; bot: Bot; why: FormClosedWhy; refused: boolean }
// Kept like drafts: in memory until the user removes them or the webview reloads.
const closedForms = new Map<number, ClosedForm>();
/** Forms the user submitted here: their own close event is no news. */
const sentHere = new Set<number>();

/** Every bot's open forms, live, plus the closed cards of forms that closed while shown. `onNew` fires when a
 * bot shows a new one. Forms of deleted bots are left out. */
export function useOpenForms(bots: Bot[], onNew: () => void) {
  const list = useAsync(() => api.formsList(null), []);
  const [, setTick] = useState(0);
  const open = (list.data ?? []).flatMap((form) => {
    const bot = bots.find((b) => b.id === form.bot_id);
    return bot ? [{ form, bot }] : [];
  });
  const keep = (c: ClosedForm) => {
    closedForms.set(c.form.id, c);
    setTick((n) => n + 1);
  };
  const hide = (id: number) => {
    closedForms.delete(id);
    setTick((n) => n + 1);
  };
  useCoreEvent((e) => {
    if (e.type !== "form_changed") return;
    list.reload();
    if (e.status === "open") return onNew();
    // A shown form closed without the user doing it here: keep it in view and say what happened.
    const row = open.find(({ form }) => form.id === e.form_id);
    if (!row || sentHere.has(e.form_id) || closedForms.has(e.form_id)) return;
    api.formGet(e.form_id).then(
      (form) => !closedForms.has(form.id) && keep({ form, bot: row.bot, why: formClosedWhy(form, false), refused: false }),
      () => {},
    );
  });
  const closed = [...closedForms.values()].filter((c) => !open.some(({ form }) => form.id === c.form.id));
  return { open, closed, keep, hide };
}

/** `onClosed(formId)` fires after the user submitted a form here; `onOpenBot` shows the chat where the bot
 * answers the user's questions about a form. */
export function FormCards({ forms, onOpenTask, onClosed, onOpenBot }: { forms: ReturnType<typeof useOpenForms>; onOpenTask: (taskId: number) => void; onClosed: (formId: number) => void; onOpenBot: (botId: number) => void }) {
  const now = useNow(30_000);
  // Closed cards stay where they were: one list in form order.
  const cards = [
    ...forms.open.map(({ form, bot }) => ({ id: form.id, node: <FormCard key={form.id} form={form} bot={bot} now={now} onOpenTask={onOpenTask} onClosed={() => onClosed(form.id)} onOpenBot={() => onOpenBot(bot.id)} onKeep={forms.keep} /> })),
    ...forms.closed.map((c) => ({ id: c.form.id, node: <ClosedCard key={c.form.id} closed={c} onHide={() => forms.hide(c.form.id)} /> })),
  ].sort((a, b) => a.id - b.id);
  return (
    <>
      {cards.map((c) => c.node)}
      {forms.open.length === 0 && <div className="muted small pad">{t.forms.none}</div>}
    </>
  );
}

/** A form that is no longer open: its heading, what happened, and a button to remove it from the list. */
export function ClosedCard({ closed, onHide }: { closed: ClosedForm; onHide: () => void }) {
  const { form, bot, why, refused } = closed;
  return (
    <section className="form-card closed" aria-label={form.title || form.task_title || bot.name}>
      <header className="row task-line">
        <Avatar avatar={bot.avatar} name={bot.name} size={18} />
        <b className="ellipsis grow" title={form.title}>{form.title || form.task_title || bot.name}</b>
        <span className="tag">{t.forms.closedTag[why]}</span>
        <button type="button" className="ghost small" title={t.forms.hide} aria-label={t.forms.hide} onClick={onHide}><Icon name="cross-small" /></button>
      </header>
      <p className="muted small">
        {t.forms.closedNote[why]}
        {refused && <> {t.forms.refused}</>}
      </p>
    </section>
  );
}

function FormCard({ form, bot, now, onOpenTask, onClosed, onOpenBot, onKeep }: { form: UserForm; bot: Bot; now: number; onOpenTask: (taskId: number) => void; onClosed: () => void; onOpenBot: () => void; onKeep: (c: ClosedForm) => void }) {
  const toast = useToast();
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
  const forget = () => {
    drafts.delete(form.id);
    asking.delete(form.id);
  };
  // The form closed before the user's action reached it (first close wins): show what happened instead of
  // the raw error. Anything else is a plain error.
  const lost = async (err: unknown, refused: boolean) => {
    sentHere.delete(form.id);
    const cur = await api.formGet(form.id).catch(() => null);
    if (cur && cur.status !== "open") {
      forget();
      onKeep({ form: cur, bot, why: formClosedWhy(cur, false), refused });
    } else toast.error(errText(err));
  };
  const send = async (d: Draft) => {
    const answers: FormAnswer[] = form.questions.map((q) => ({ id: q.id, selected: d[q.id]?.selected ?? [], other: d[q.id]?.other ?? "" }));
    setBusy(true);
    sentHere.add(form.id);
    try {
      await api.formAnswer(form.id, answers);
      forget();
      onClosed();
    } catch (e) {
      await lost(e, true);
    } finally {
      setBusy(false);
    }
  };
  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    send(draft);
  };
  // Every question takes its recommendation; what the user wrote in the free-text fields is kept.
  const sendRecommended = () =>
    send(Object.fromEntries(form.questions.map((q) => [q.id, { selected: [q.recommended!], other: of(q.id).other }])));
  // Closes the form without an answer; its queue entry stays as it is. The card then shows it as discarded.
  const discard = () =>
    toast.ask(form.entry_id != null ? t.forms.confirmDiscardEntry : t.forms.confirmDiscard).then(async (ok) => {
      if (!ok) return;
      sentHere.add(form.id);
      try {
        const f = await api.formDismiss(form.id);
        forget();
        onKeep({ form: f, bot, why: "discarded", refused: false });
      } catch (e) {
        await lost(e, false);
      }
    });
  const setAsks = (a: Asks) => {
    asking.set(form.id, a);
    setAsksState(a);
  };
  const toggleAsk = (id: string) => {
    const { [id]: was, ...rest } = asks;
    setAsks(was === undefined ? { ...asks, [id]: "" } : rest);
  };
  const asked = form.questions.filter((q) => asks[q.id] !== undefined);
  // One message, one bot turn. The bot answers in its chat, so the chat is shown; the form and its answer
  // draft stay as they are, the ticks and their texts are spent.
  const sendAsks = async () => {
    setBusy(true);
    const ok = await attempt(() => api.formExplain(form.id, asked.map((q) => ({ id: q.id, text: asks[q.id] }))), toast.error);
    setBusy(false);
    if (!ok) return;
    setAsks({});
    onOpenBot();
  };
  const answered = form.questions.some((q) => of(q.id).selected.length > 0 || of(q.id).other.trim() !== "");
  const allRecommended = form.questions.every((q) => q.recommended);

  return (
    <form className="form-card" onSubmit={submit}>
      <header className="row task-line">
        <Avatar avatar={bot.avatar} name={bot.name} size={18} />
        <b className="ellipsis grow" title={form.title}>{form.title || form.task_title || bot.name}</b>
        <span className="muted small nowrap">{fmtCountdown(now - form.created_at, true)}</span>
      </header>
      {form.task_id != null && (
        <a className="link muted small ellipsis" onClick={() => onOpenTask(form.task_id!)}>#{form.task_id} {form.task_title}</a>
      )}
      {form.questions.map((q) => (
        <fieldset key={q.id}>
          <legend>
            <input type="checkbox" className="ask" title={t.forms.askPick} aria-label={t.forms.askPick} checked={asks[q.id] !== undefined} onChange={() => toggleAsk(q.id)} />
            {q.question}
          </legend>
          {/* Enter here must not submit the answers. */}
          {asks[q.id] !== undefined && (
            <input type="text" className="ask" autoFocus placeholder={t.forms.askText} aria-label={t.forms.askText} value={asks[q.id]}
              onChange={(ev) => setAsks({ ...asks, [q.id]: ev.target.value })} onKeyDown={(ev) => ev.key === "Enter" && ev.preventDefault()} />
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
      <footer className="row">
        <button type="button" className="ghost small" title={t.forms.askSendHint(bot.name)} disabled={busy || asked.length === 0} onClick={sendAsks}><Icon name="comment-question" /> {t.forms.askSend}</button>
        <span className="spacer" />
        {/* Not a primary action: a quiet button, away from Submit. */}
        <button type="button" className="ghost small" title={t.forms.discardHint} disabled={busy} onClick={discard}><Icon name="trash" /> {t.forms.discard}</button>
      </footer>
      <footer className="row">
        {allRecommended && <button type="button" className="small" disabled={busy} onClick={sendRecommended}>{t.forms.answerRecommended}</button>}
        <span className="spacer" />
        <button type="submit" className="primary small" disabled={busy || !answered}><Icon name="paper-plane" /> {t.forms.submit}</button>
      </footer>
    </form>
  );
}
