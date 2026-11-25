// The report queue (`reports.rs`) in the task tray: reports of tasks that carry decisions for the user.
// The user only hands an entry to its bot (the bot explains it in chat and asks with a form), puts a handed
// one back for later, or dismisses it. Contents and history are the bot's to read (`queue` tool).
import { api, type Bot, type QueueEntry } from "../api";
import { Avatar, Icon, useUi } from "../components";
import { t } from "../i18n";
import { attempt, fmtCountdown, useAsync, useCoreEvent, useNow } from "../util";

/** 「保留に戻す」: a taken entry goes back to queued and its open forms close. The queue row and the form's
 * 「後で」 both go through here. */
export const putBack = (id: number, onError: (msg: string) => void) => attempt(() => api.reportRelease(id), onError);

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
 * A queued row hands the entry to its bot and opens the bot; a taken row just opens the bot.
 * Quiet actions show on hover: put a taken entry back to queued, dismiss an entry. */
export function QueueRows({ rows, onOpenBot }: { rows: ReturnType<typeof useOpenEntries>; onOpenBot: (botId: number) => void }) {
  const ui = useUi();
  const now = useNow(30_000);
  const open = (e: QueueEntry) => {
    if (e.status === "queued") attempt(() => api.reportHandOver(e.bot_id, e.id), ui.error);
    onOpenBot(e.bot_id);
  };
  const dismiss = (e: QueueEntry) =>
    ui.ask(t.queue.confirmDismiss(e.id)).then((ok) => ok && attempt(() => api.reportDismiss(e.id), ui.error));
  return (
    <>
      {rows.map(({ e, bot }) => (
        <div key={e.id} className={`task-row queue-row ${e.status}`} role="button" tabIndex={0} title={e.status === "queued" ? t.queue.hand(bot.name) : t.queue.openBot(bot.name)}
          onClick={() => open(e)} onKeyDown={(ev) => ev.key === "Enter" && ev.target === ev.currentTarget && open(e)}>
          <Avatar avatar={bot.avatar} name={bot.name} size={22} />
          <div className="task-body">
            <div className="row task-line">
              <span className="ellipsis grow">{e.task_title ?? e.body.outcome}</span>
              <span className="muted small nowrap">{fmtCountdown(now - e.created_at, true)}</span>
            </div>
            <div className="row task-line">
              <span className="muted small ellipsis grow">
                {e.task_id != null && <>#{e.task_id}{t.common.sep}</>}{t.queue.decisions(e.body.decisions.length)}{e.status === "taken" && <>{t.common.sep}{t.queue.inProgress}</>}
              </span>
              <span className="row-actions" onClick={(ev) => ev.stopPropagation()}>
                {e.status === "taken" && (
                  <button className="ghost small" title={t.queue.release} aria-label={t.queue.release} onClick={() => putBack(e.id, ui.error)}>
                    <Icon name="undo" />
                  </button>
                )}
                <button className="ghost small" title={t.queue.dismiss} aria-label={t.queue.dismiss} onClick={() => dismiss(e)}>
                  <Icon name="cross-small" />
                </button>
              </span>
            </div>
          </div>
        </div>
      ))}
      {rows.length === 0 && <div className="muted small pad">{t.queue.noneWaiting}</div>}
    </>
  );
}
