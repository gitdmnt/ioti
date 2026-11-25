// The report queue (`reports.rs`): reports of a bot's tasks that carry decisions. It sits in the bot's Tasks tab.
// Entries are written for the bot, so they are shown raw; the user only hands them over (answers happen in chat).
import { api, type Bot, type QueueEntry } from "../api";
import { Avatar, Icon, useToast } from "../components";
import { t } from "../i18n";
import { attempt, fmtCountdown, fmtTime, useAsync, useCoreEvent, useNow } from "../util";

const HISTORY = 20;

/** Queued entries of the bot (tab badge); `report_changed` events keep it live. */
export function useQueued(botId: number) {
  const counts = useAsync(api.reportsQueuedCounts, []);
  useCoreEvent((e) => {
    if (e.type === "report_changed" && e.bot_id === botId) counts.reload();
  });
  return counts.data?.[botId] ?? 0;
}

/** Every bot's unresolved entries (queued and taken), live. Entries of deleted bots are left out. */
export function useOpenEntries(bots: Bot[]) {
  const list = useAsync(() => api.reportsList(null, 0), []);
  useCoreEvent((e) => {
    if (e.type === "report_changed") list.reload();
  });
  return (list.data ?? []).flatMap((e) => {
    const bot = bots.find((b) => b.id === e.bot_id);
    return bot ? [{ e, bot }] : [];
  });
}

/** Task tray rows of unresolved entries: they stay until resolved (the reminder).
 * A queued row hands the entry to its bot and opens the bot; a taken row just opens the bot. */
export function QueueRows({ rows, onOpenBot }: { rows: ReturnType<typeof useOpenEntries>; onOpenBot: (botId: number) => void }) {
  const toast = useToast();
  const now = useNow(30_000);
  const open = (e: QueueEntry) => {
    if (e.status === "queued") attempt(() => api.reportHandOver(e.bot_id, e.id), toast.error);
    onOpenBot(e.bot_id);
  };
  return (
    <>
      {rows.map(({ e, bot }) => (
        <div key={e.id} className={`task-row queue-row ${e.status}`} role="button" tabIndex={0} title={e.status === "queued" ? t.queue.hand(bot.name) : t.queue.openBot(bot.name)}
          onClick={() => open(e)} onKeyDown={(ev) => ev.key === "Enter" && open(e)}>
          <Avatar avatar={bot.avatar} name={bot.name} size={22} />
          <div className="task-body">
            <div className="row task-line">
              <span className="ellipsis grow">{e.task_title ?? e.body.outcome}</span>
              <span className="muted small nowrap">{fmtCountdown(now - e.created_at, true)}</span>
            </div>
            <div className="muted small ellipsis">
              {e.task_id != null && <>#{e.task_id}{t.common.sep}</>}{t.queue.decisions(e.body.decisions.length)}{e.status === "taken" && <>{t.common.sep}{t.queue.inProgress}</>}
            </div>
          </div>
        </div>
      ))}
      {rows.length === 0 && <div className="muted small pad">{t.queue.noneWaiting}</div>}
    </>
  );
}

export function ReportQueue({ bot, onOpenTask }: { bot: Bot; onOpenTask: (taskId: number) => void }) {
  const toast = useToast();
  const list = useAsync(() => api.reportsList(bot.id, HISTORY), [bot.id]);
  useCoreEvent((e) => {
    if (e.type === "report_changed" && e.bot_id === bot.id) list.reload();
  });
  const all = list.data ?? [];
  const open = all.filter((e) => e.status === "queued" || e.status === "taken");
  const closed = all.filter((e) => e.status === "resolved" || e.status === "dismissed");
  const queued = open.filter((e) => e.status === "queued").length;
  if (list.error) return <div className="error">{list.error}</div>;
  // Nothing to show: the section takes no space.
  if (all.length === 0) return null;
  const hand = (id: number | null) => attempt(() => api.reportHandOver(bot.id, id), toast.error);

  return (
    <section className="queue">
      <div className="row">
        <b>{t.queue.title}</b>
        {queued > 0 && <span className="tab-badge">{queued}</span>}
        <span className="spacer" />
        <button className="primary" disabled={queued === 0} onClick={() => hand(null)}>
          <Icon name="angle-double-right" /> {t.queue.handNext(bot.name)}
        </button>
      </div>
      {open.map((e) => <EntryRow key={e.id} entry={e} onOpenTask={onOpenTask} onHand={() => hand(e.id)} handTitle={t.queue.hand(bot.name)} />)}
      {closed.length > 0 && (
        <details className="queue-history">
          <summary className="muted small">{t.queue.history(closed.length)}</summary>
          {closed.map((e) => <EntryRow key={e.id} entry={e} onOpenTask={onOpenTask} />)}
        </details>
      )}
    </section>
  );
}

function EntryRow({ entry: e, onOpenTask, onHand, handTitle }: { entry: QueueEntry; onOpenTask: (taskId: number) => void; onHand?: () => void; handTitle?: string }) {
  const toast = useToast();
  const isOpen = e.status === "queued" || e.status === "taken";
  const dismiss = () =>
    toast.ask(t.queue.confirmDismiss(e.id)).then((ok) => ok && attempt(() => api.reportDismiss(e.id), toast.error));
  return (
    <details className={`queue-entry ${e.status}`}>
      <summary>
        <span className="muted small">#{e.id}</span>
        <span className="ellipsis grow">
          {e.task_id != null
            ? <a className="link" onClick={(ev) => { ev.preventDefault(); onOpenTask(e.task_id!); }}>{t.queue.taskRef(e.task_id)} {e.task_title}</a>
            : e.body.outcome}
        </span>
        <span className="tag">{t.queue.decisions(e.body.decisions.length)}</span>
        {e.status !== "queued" && <span className="muted small">{t.queue.status[e.status]}</span>}
        <span className="muted small nowrap">{fmtTime(e.closed_at ?? e.updated_at)}</span>
        {isOpen && onHand && (
          <button className="small" title={handTitle} onClick={(ev) => { ev.preventDefault(); onHand(); }}>
            <Icon name="paper-plane" /> {e.status === "taken" ? t.queue.handAgain : t.queue.handShort}
          </button>
        )}
        {isOpen && (
          <button className="ghost small" title={t.queue.dismiss} onClick={(ev) => { ev.preventDefault(); dismiss(); }}>
            <Icon name="cross-small" />
          </button>
        )}
      </summary>
      <pre>{raw(e)}</pre>
    </details>
  );
}

/** The stored content as it is: the structured body as JSON, the bot's note, then the task's final message. */
function raw(e: QueueEntry): string {
  const parts = [JSON.stringify(e.body, null, 2)];
  if (e.note) parts.push(`note: ${e.note}`);
  if (e.raw) parts.push(e.raw);
  return parts.join("\n\n");
}
