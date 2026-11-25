// Answer forms (`forms.rs`): decisions a bot puts to the user with `ask_user`. They sit in the task tray until
// the user submits, discards or puts them off; the submission goes to the bot's main thread and starts a turn.
// A form that closes while it is shown just leaves the list; a late answer of the user's that was refused, or a
// form answered from Discord (the bot recorded the user's reply there), leaves a closed card that says so, until
// the user removes it.
import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { api, formClosedWhy, type Bot, type FormAnswer, type FormClosedWhy, type UserForm } from "../api";
import { enterAction, unanswered, type Draft } from "../forms";
import { Avatar, Icon, useUi } from "../components";
import { t } from "../i18n";
import { attempt, errText, fmtCountdown, useAsync, useCoreEvent, useNow } from "../util";
import { putBack } from "./Queue";

// ponytail: drafts live in memory, so switching tabs keeps them and a webview reload drops them.
const drafts = new Map<number, Draft>();
/** The questions the user ticked to ask the bot about, and what they wrote about each (kept like drafts). */
type Asks = Record<string, string>;
const asking = new Map<number, Asks>();

/** A form that refused the user's submission because it had closed meanwhile (first close wins, `refused`), or
 * one that was answered from Discord while it was shown here. */
export interface ClosedForm { form: UserForm; bot: Bot; why: FormClosedWhy; refused: boolean }
// Kept like drafts: in memory until the user removes them or the webview reloads.
const closedForms = new Map<number, ClosedForm>();

/** Every bot's open forms, live, plus the cards of refused answers. `onNew` fires when a bot shows a form or
 * adds questions to one. Forms of deleted bots are left out. */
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
    const shown = open.find(({ form }) => form.id === e.form_id);
    list.reload();
    if (e.status === "open") onNew();
    // Answered from Discord while shown here: say so instead of just dropping the card.
    if (e.status === "answered" && shown) {
      void api.formGet(e.form_id).then((form) => {
        if (form.via !== "discord" || closedForms.has(form.id)) return;
        drafts.delete(form.id);
        asking.delete(form.id);
        keep({ form, bot: shown.bot, why: "discord", refused: false });
      }, () => {});
    }
  });
  const closed = [...closedForms.values()].filter((c) => !open.some(({ form }) => form.id === c.form.id));
  return { open, closed, keep, hide };
}

/** `onClosed(formId)` fires after the user submitted, discarded or put off a form here; `onOpenBot` shows the chat where the bot
 * answers the user's questions about a form. `taken`: ids of the taken queue entries, whose forms can be put
 * off (「後で」, the queue's 「保留に戻す」). */
export function FormCards({ forms, taken, onOpenTask, onClosed, onOpenBot }: { forms: ReturnType<typeof useOpenForms>; taken: Set<number>; onOpenTask: (taskId: number) => void; onClosed: (formId: number) => void; onOpenBot: (botId: number) => void }) {
  const now = useNow(30_000);
  // Closed cards stay where they were: one list in form order.
  const cards = [
    ...forms.open.map(({ form, bot }) => ({ id: form.id, node: <FormCard key={form.id} form={form} bot={bot} now={now} canPutBack={form.entry_id != null && taken.has(form.entry_id)} onOpenTask={onOpenTask} onClosed={() => onClosed(form.id)} onOpenBot={() => onOpenBot(bot.id)} onKeep={forms.keep} /> })),
    ...forms.closed.map((c) => ({ id: c.form.id, node: <ClosedCard key={c.form.id} closed={c} onHide={() => forms.hide(c.form.id)} /> })),
  ].sort((a, b) => a.id - b.id);
  return (
    <>
      {cards.map((c) => c.node)}
      {forms.open.length === 0 && <div className="muted small pad">{t.forms.none}</div>}
    </>
  );
}

/** A refused answer: the form's heading, what happened to the form, and a button to remove the card. */
export function ClosedCard({ closed, onHide }: { closed: ClosedForm; onHide: () => void }) {
  const { form, bot, why } = closed;
  return (
    <section className="form-card closed" aria-label={form.title || form.task_title || bot.name}>
      <header className="row task-line">
        <Avatar avatar={bot.avatar} name={bot.name} size={18} />
        <b className="ellipsis grow" title={form.title}>{form.title || form.task_title || bot.name}</b>
        <span className="tag">{t.forms.closedTag[why]}</span>
        <button type="button" className="ghost small" title={t.forms.hide} aria-label={t.forms.hide} onClick={onHide}><Icon name="cross-small" /></button>
      </header>
      <p className="muted small">
        {t.forms.closedNote[why]}{closed.refused && <> {t.forms.refused}</>}
      </p>
    </section>
  );
}

function FormCard({ form, bot, now, canPutBack, onOpenTask, onClosed, onOpenBot, onKeep }: { form: UserForm; bot: Bot; now: number; canPutBack: boolean; onOpenTask: (taskId: number) => void; onClosed: () => void; onOpenBot: () => void; onKeep: (c: ClosedForm) => void }) {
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
  const forget = () => {
    drafts.delete(form.id);
    asking.delete(form.id);
  };
  // The form had closed before the answer reached it (first close wins): a card says the answer was not
  // sent. Anything else (still open, e.g. the bot added a question meanwhile) is a plain error.
  const refused = async (err: unknown) => {
    const cur = await api.formGet(form.id).catch(() => null);
    if (cur && cur.status !== "open") {
      forget();
      onKeep({ form: cur, bot, why: formClosedWhy(cur), refused: true });
    } else ui.error(errText(err));
  };
  const send = async (d: Draft) => {
    if (unanswered(form.questions, d).length > 0) return;
    const answers: FormAnswer[] = form.questions.map((q) => ({ id: q.id, selected: d[q.id]?.selected ?? [], other: d[q.id]?.other ?? "" }));
    setBusy(true);
    try {
      await api.formAnswer(form.id, answers);
      forget();
      onClosed();
    } catch (e) {
      await refused(e);
    } finally {
      setBusy(false);
    }
  };
  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    if (!busy) send(draft);
  };
  // Only the Submit button sends, or Cmd/Ctrl+Enter: a plain Enter in a field (or the one that confirms an IME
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
  // Closes the form without an answer; its queue entry stays as it is. The form just leaves the list (if it
  // had closed already, that is what the user wanted anyway).
  const discard = () =>
    ui.ask(form.entry_id != null ? t.forms.confirmDiscardEntry : t.forms.confirmDiscard).then(async (ok) => {
      if (!ok) return;
      try {
        await api.formDismiss(form.id);
        forget();
        onClosed();
      } catch (e) {
        const cur = await api.formGet(form.id).catch(() => null);
        if (cur && cur.status !== "open") forget();
        else ui.error(errText(e));
      }
    });
  // 「後で」: the queue's 「保留に戻す」 for this form's entry: the entry goes back to queued and the form closes.
  const later = async () => {
    setBusy(true);
    const ok = await putBack(form.entry_id!, ui.error);
    setBusy(false);
    if (!ok) return;
    forget();
    onClosed();
  };
  const setAsks = (a: Asks) => {
    asking.set(form.id, a);
    setAsksState(a);
  };
  // The ask field takes the focus only right after the user ticks its question. Not `autoFocus`: that also
  // fires whenever the card mounts again (the tray switches to Forms when a bot shows a form), and would take
  // the focus from wherever the user is typing, e.g. the chat box.
  const focusAsk = useRef<string | null>(null);
  const toggleAsk = (id: string) => {
    const { [id]: was, ...rest } = asks;
    focusAsk.current = was === undefined ? id : null;
    setAsks(was === undefined ? { ...asks, [id]: "" } : rest);
  };
  const asked = form.questions.filter((q) => asks[q.id] !== undefined);
  // One message, one bot turn. The bot answers in its chat, so the chat is shown; the form and its answer
  // draft stay as they are, the ticks and their texts are spent.
  const sendAsks = async () => {
    setBusy(true);
    const ok = await attempt(() => api.formExplain(form.id, asked.map((q) => ({ id: q.id, text: asks[q.id] }))), ui.error);
    setBusy(false);
    if (!ok) return;
    setAsks({});
    onOpenBot();
  };
  const left = unanswered(form.questions, draft);
  const isLeft = (id: string) => left.some((q) => q.id === id);
  const allRecommended = form.questions.every((q) => q.recommended);

  return (
    <form className="form-card" onSubmit={submit} onKeyDown={onKeyDown}>
      <header className="row task-line">
        <Avatar avatar={bot.avatar} name={bot.name} size={18} />
        <b className="ellipsis grow" title={form.title}>{form.title || form.task_title || bot.name}</b>
        <span className="muted small nowrap">{fmtCountdown(now - form.created_at, true)}</span>
      </header>
      {form.task_id != null && (
        <a className="link muted small ellipsis" onClick={() => onOpenTask(form.task_id!)}>#{form.task_id} {form.task_title}</a>
      )}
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
      <footer className="row">
        <button type="button" className="ghost small" title={t.forms.askSendHint(bot.name)} disabled={busy || asked.length === 0} onClick={sendAsks}><Icon name="comment-question" /> {t.forms.askSend}</button>
        <span className="spacer" />
        {/* Not primary actions: a plain and a quiet button, away from Submit. */}
        {canPutBack && <button type="button" className="small" title={t.forms.laterHint} disabled={busy} onClick={later}><Icon name="undo" /> {t.forms.later}</button>}
        <button type="button" className="ghost small" title={t.forms.discardHint} disabled={busy} onClick={discard}><Icon name="trash" /> {t.forms.discard}</button>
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
