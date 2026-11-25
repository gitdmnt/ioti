// Answer forms (`forms.rs`): decisions a bot puts to the user with `ask_user`. They sit in the task tray until
// the user submits or closes them; the submission goes to the bot's main thread and starts a turn.
import { useState, type FormEvent } from "react";
import { api, type Bot, type FormAnswer, type UserForm } from "../api";
import { Avatar, Icon, useToast } from "../components";
import { t } from "../i18n";
import { attempt, fmtCountdown, useAsync, useCoreEvent, useNow } from "../util";

type Draft = Record<string, { selected: string[]; other: string }>;
// ponytail: drafts live in memory, so switching tabs keeps them and a webview reload drops them.
const drafts = new Map<number, Draft>();
/** The questions the user ticked to ask the bot about, and what they wrote about each (kept like drafts). */
type Asks = Record<string, string>;
const asking = new Map<number, Asks>();

/** Every bot's open forms, live. `onNew` fires when a bot shows a new one. Forms of deleted bots are left out. */
export function useOpenForms(bots: Bot[], onNew: () => void) {
  const list = useAsync(() => api.formsList(null), []);
  useCoreEvent((e) => {
    if (e.type !== "form_changed") return;
    list.reload();
    if (e.status === "open") onNew();
  }, list.reload);
  return (list.data ?? []).flatMap((form) => {
    const bot = bots.find((b) => b.id === form.bot_id);
    return bot ? [{ form, bot }] : [];
  });
}

/** `onClosed(formId)` fires after the user submitted or closed a form here; `onOpenBot` shows the chat where
 * the bot answers the user's questions about a form. */
export function FormCards({ rows, onOpenTask, onClosed, onOpenBot }: { rows: ReturnType<typeof useOpenForms>; onOpenTask: (taskId: number) => void; onClosed: (formId: number) => void; onOpenBot: (botId: number) => void }) {
  const now = useNow(30_000);
  return (
    <>
      {rows.map(({ form, bot }) => <FormCard key={form.id} form={form} bot={bot} now={now} onOpenTask={onOpenTask} onClosed={() => onClosed(form.id)} onOpenBot={() => onOpenBot(bot.id)} />)}
      {rows.length === 0 && <div className="muted small pad">{t.forms.none}</div>}
    </>
  );
}

function FormCard({ form, bot, now, onOpenTask, onClosed, onOpenBot }: { form: UserForm; bot: Bot; now: number; onOpenTask: (taskId: number) => void; onClosed: () => void; onOpenBot: () => void }) {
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
  const send = async (d: Draft) => {
    const answers: FormAnswer[] = form.questions.map((q) => ({ id: q.id, selected: d[q.id]?.selected ?? [], other: d[q.id]?.other ?? "" }));
    setBusy(true);
    const ok = await attempt(() => api.formAnswer(form.id, answers).then(() => { drafts.delete(form.id); asking.delete(form.id); }), toast.error);
    setBusy(false);
    if (ok) onClosed();
  };
  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    send(draft);
  };
  // Every question takes its recommendation; what the user wrote in the free-text fields is kept.
  const sendRecommended = () =>
    send(Object.fromEntries(form.questions.map((q) => [q.id, { selected: [q.recommended!], other: of(q.id).other }])));
  const dismiss = () =>
    toast.ask(form.entry_id != null ? t.forms.confirmDismissEntry : t.forms.confirmDismiss).then(async (ok) => {
      if (ok && await attempt(() => api.formDismiss(form.id).then(() => { drafts.delete(form.id); asking.delete(form.id); }), toast.error)) onClosed();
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
        <button type="button" className="ghost small" title={t.forms.dismiss} aria-label={t.forms.dismiss} onClick={dismiss}><Icon name="cross-small" /></button>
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
      </footer>
      <footer className="row">
        {allRecommended && <button type="button" className="small" disabled={busy} onClick={sendRecommended}>{t.forms.answerRecommended}</button>}
        <span className="spacer" />
        <button type="submit" className="primary small" disabled={busy || !answered}><Icon name="paper-plane" /> {t.forms.submit}</button>
      </footer>
    </form>
  );
}
