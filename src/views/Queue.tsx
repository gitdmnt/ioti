// The open reports (`reports.rs`) in the task tray: one row per report card still waiting for the user. The card
// itself, with its explanation, is in the bot's chat; a row opens it there and its answer form in the tray.
import { api, cardText, type Bot } from "../api";
import { Avatar } from "../components";
import { t } from "../i18n";
import { fmtCountdown, useAsync, useCoreEvent, useNow } from "../util";
import { focusReport, formOfReport, openForm, type useOpenForms } from "./Forms";

/** Every bot's open reports, live. Reports of deleted bots are left out. */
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

/** Tray rows of the open reports; a row opens the bot's chat at the card and the report's form (if any) in the tray. */
export function QueueRows({ rows, forms, onOpenBot }: { rows: ReturnType<typeof useOpenEntries>; forms: ReturnType<typeof useOpenForms>; onOpenBot: (botId: number) => void }) {
  const now = useNow(30_000);
  const open = (id: number, botId: number) => {
    focusReport(id);
    onOpenBot(botId);
    const form = formOfReport(forms, id);
    if (form != null) openForm(form);
  };
  return (
    <>
      {rows.map(({ e, bot }) => (
        <div key={e.id} className="task-row queue-row" role="button" tabIndex={0} title={t.queue.openCard(bot.name, formOfReport(forms, e.id) != null)}
          onClick={() => open(e.id, bot.id)} onKeyDown={(ev) => ev.key === "Enter" && open(e.id, bot.id)}>
          <Avatar avatar={bot.avatar} name={bot.name} size={22} />
          <div className="task-body">
            <div className="row task-line">
              <span className="ellipsis grow">{e.task_title ?? cardText(e.body).split("\n")[0]}</span>
              <span className="muted small nowrap">{fmtCountdown(now - e.created_at, true)}</span>
            </div>
            <div className="muted small ellipsis">
              {e.task_id != null && <>#{e.task_id}{t.common.sep}</>}{t.queue.decisions(e.body.decisions.length)}
            </div>
          </div>
        </div>
      ))}
      {rows.length === 0 && <div className="muted small pad">{t.queue.noneWaiting}</div>}
    </>
  );
}
