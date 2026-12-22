// Sub-agent tasks: the always-visible tray (tasks, open reports, open answer forms, dev servers), a bot's task list, and the task screen.
import { useRef, useState } from "react";
import { api, isTaskActive, type Bot, type ChecklistItem, type ChecklistStatus, type LimitWait, type Project, type Task, type TaskStatus } from "../api";
import { Avatar, Icon, providerLabel, useUi } from "../components";
import { locale, t } from "../i18n";
import { attempt, fmtCountdown, useAsync, useCoreEvent, useNow } from "../util";
import { DevServerPanel, useDevServers } from "./DevServers";
import { FormPanel, lastFormDone, useApprovals, useOpenFormRequest, useOpenForms } from "./Forms";
import { QueueRows, useOpenEntries } from "./Queue";
import { TeamList } from "./Team";
import { Composer, ThreadLog } from "./Transcript";

const STATUS_ICON: Record<TaskStatus, string> = {
  waiting: "hourglass-end",
  queued: "hourglass-start",
  thinking: "brain",
  working: "hammer",
  done: "check-circle",
  failed: "cross-circle",
  cancelled: "ban",
};
const ITEM_ICON: Record<ChecklistStatus, string> = {
  pending: "circle",
  in_progress: "play-circle",
  done: "check-circle",
  skipped: "minus-circle",
};
const RECENT_MS = 10 * 60_000;
const COLLAPSED_KEY = "taskTrayCollapsed";
const TAB_KEY = "taskTrayTab";
const TRAY_TABS = ["tasks", "queue", "forms", "servers"] as const;
type TrayTab = (typeof TRAY_TABS)[number];
const TRAY_ICON: Record<TrayTab, string> = { tasks: "list-check", queue: "interrogation", forms: "form", servers: "terminal" };

/** `limited`: the turn waits for a usage limit (no spinner, nothing runs). */
function StatusIcon({ status, limited }: { status: TaskStatus; limited?: boolean }) {
  if (limited) return <span className="task-status limited" title={t.botStatus.limited}><Icon name="pause-circle" /></span>;
  return (
    <span className={`task-status ${status}`} title={t.taskStatus[status]}>
      {status === "thinking" || status === "working" ? <span className="spinner" /> : <Icon name={STATUS_ICON[status]} />}
    </span>
  );
}

/** "制限待ち（15:30 に再開予定）": the time alone today, with the date otherwise. */
function LimitWaitLine({ wait, now }: { wait: LimitWait; now: number }) {
  const at = new Date(wait.until);
  const today = at.toDateString() === new Date(now).toDateString();
  const time = at.toLocaleString(locale, today ? { hour: "2-digit", minute: "2-digit" } : { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const what = `${providerLabel(wait.provider)} ${t.limits.window[wait.window] ?? wait.window}`;
  return (
    <span className="ellipsis attention" title={`${t.task.limitWaitTitle(what, fmtCountdown(wait.until - now))}\n${wait.error}`}>
      <Icon name="pause-circle" /> {(wait.resets_at != null ? t.task.limitWait : t.task.limitRetry)(time)}
    </span>
  );
}

/** The sub-agent's checklist: one line per item, its state by icon and weight (in progress bold, finished muted,
 * skipped struck through). */
function Checklist({ items }: { items: ChecklistItem[] | null }) {
  const finished = items?.filter((it) => it.status === "done" || it.status === "skipped").length ?? 0;
  return (
    <details className="card instruction" open>
      <summary className="muted small">{t.task.checklist}{items && items.length > 0 && <>{t.common.sep}{t.task.checklistCount(finished, items.length)}</>}</summary>
      {!items || items.length === 0 ? <div className="muted small">{t.task.noChecklist}</div> : items.map((it, i) => (
        <div key={i} className={`row ${it.status === "done" || it.status === "skipped" ? "muted" : ""}`} title={t.task.item[it.status]}>
          <Icon name={ITEM_ICON[it.status]} />
          {it.status === "in_progress" ? <b>{it.text}</b> : it.status === "skipped" ? <s>{it.text}</s> : <span>{it.text}</span>}
        </div>
      ))}
    </details>
  );
}

const elapsed = (tk: Task, now: number) => fmtCountdown((tk.finished_at ?? now) - tk.created_at);

/** Active first, then newest. */
const byActivity = (a: Task, b: Task) => Number(isTaskActive(b.status)) - Number(isTaskActive(a.status)) || b.created_at - a.created_at;

/** Keeps `tasks_list(botId, true)` live: every `task_changed` re-fetches that one task. */
function useTasks(botId: number | null) {
  const list = useAsync(() => api.tasksList(botId, true), [botId]);
  // Reads can finish out of order: per task, only the latest one's answer is kept.
  const reads = useRef(new Map<number, number>());
  useCoreEvent((e) => {
    if (e.type !== "task_changed" || (botId != null && e.bot_id !== botId)) return;
    const n = (reads.current.get(e.task_id) ?? 0) + 1;
    reads.current.set(e.task_id, n);
    const latest = () => reads.current.get(e.task_id) === n;
    api.taskGet(e.task_id).then(
      (tk) => latest() && list.setData((ts) => [tk, ...(ts ?? []).filter((x) => x.id !== tk.id)].sort(byActivity)),
      // Gone (bot deleted): drop it.
      () => latest() && list.setData((ts) => ts && ts.filter((x) => x.id !== e.task_id)),
    );
  });
  return list;
}

/** Plain progress bar (Meter colors high values as warnings, which reads wrong for progress). */
function Progress({ percent }: { percent: number }) {
  return <span className="meter task-progress" title={`${percent}%`}><span style={{ width: `${Math.min(100, percent)}%` }} /></span>;
}

function TaskRow({ task, bot, now, selected, onOpen }: { task: Task; bot?: Bot; now: number; selected?: boolean; onOpen: () => void }) {
  const active = isTaskActive(task.status);
  const detail = task.status === "working" && task.activity ? task.activity : task.note;
  return (
    <div className={`task-row ${active ? "" : "finished"} ${selected ? "active" : ""}`} onClick={onOpen} title={task.title}>
      {bot && <Avatar avatar={bot.avatar} name={bot.name} size={22} />}
      <div className="task-body">
        <div className="row task-line">
          <StatusIcon status={task.status} limited={!!task.limit_wait} />
          <span className="ellipsis grow">{task.title}</span>
          <span className="muted small nowrap">{elapsed(task, now)}</span>
        </div>
        {task.limit_wait && <div className="small ellipsis"><LimitWaitLine wait={task.limit_wait} now={now} /></div>}
        {detail && (
          <div className="muted small ellipsis">
            {task.status === "working" && task.activity && <Icon name="tools" />} {detail}
          </div>
        )}
        <div className="muted small ellipsis" title={t.task.roleLine(task.role ?? "-", task.model, task.effort ?? t.common.default)}>
          {task.role && <>{task.role}{t.common.sep}</>}{task.model.split("/").pop()}{task.effort && <>{t.common.sep}{task.effort}</>}
        </div>
        {task.percent != null && <Progress percent={task.percent} />}
      </div>
    </div>
  );
}

/** Right tray, VS Code activity bar style: a vertical icon bar on the outer edge picks the panel (every bot's
 * active tasks plus those finished in the last 10 minutes, the open reports waiting for the user, every open
 * answer form, every project's dev servers). A new form, or a report
 * card's 「回答フォームを開く」, opens the form panel at that form. Pressing the selected icon collapses the panel;
 * the bar and its badges stay. */
export function TaskTray({ bots, openTaskId, onOpen, onOpenBot }: { bots: Bot[]; openTaskId: number | null; onOpen: (taskId: number) => void; onOpenBot: (botId: number) => void }) {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSED_KEY) === "1");
  const [tab, setTab] = useState<TrayTab>(() => TRAY_TABS.find((k) => k === localStorage.getItem(TAB_KEY)) ?? "tasks");
  // `n` counts requests, so asking for the same form again scrolls to it again.
  const [focus, setFocus] = useState<{ id: number; n: number } | null>(null);
  const show = (k: TrayTab, hide = false) => {
    localStorage.setItem(TAB_KEY, k);
    localStorage.setItem(COLLAPSED_KEY, hide ? "1" : "0");
    setTab(k);
    setCollapsed(hide);
  };
  const showForm = (id: number) => {
    setFocus((f) => ({ id, n: (f?.n ?? 0) + 1 }));
    show("forms");
  };
  const tasks = useTasks(null);
  const entries = useOpenEntries(bots);
  const forms = useOpenForms(bots, showForm);
  const approvals = useApprovals(() => show("forms"));
  useOpenFormRequest(showForm);
  const servers = useDevServers();
  const now = useNow();
  const botOf = (tk: Task) => bots.find((b) => b.id === tk.bot_id);
  // Rows of deleted bots are hidden until the next reload drops them.
  const shown = (tasks.data ?? []).filter((tk) => botOf(tk) && (isTaskActive(tk.status) || now - (tk.finished_at ?? tk.updated_at) < RECENT_MS));
  const count: Record<TrayTab, number> = {
    tasks: shown.filter((tk) => isTaskActive(tk.status)).length,
    queue: entries.length,
    forms: forms.length + approvals.length,
    servers: (servers.data ?? []).filter((s) => s.status === "running").length,
  };
  const label: Record<TrayTab, string> = { tasks: t.task.tasks, queue: t.queue.waiting, forms: t.forms.title, servers: t.devServers.title };

  return (
    <aside className="task-tray">
      {!collapsed && (
        <div className="task-tray-list" role="tabpanel" aria-label={label[tab]}>
          <div className="task-tray-head"><b>{label[tab]}</b>{tab === "tasks" && <span className="muted small">{t.task.active(count.tasks)}</span>}{tab === "servers" && <span className="muted small">{t.devServers.running(count.servers)}</span>}</div>
          {tab === "tasks" && (
            <>
              {tasks.error && <div className="error small">{tasks.error}</div>}
              {shown.map((tk) => <TaskRow key={tk.id} task={tk} bot={botOf(tk)} now={now} selected={tk.id === openTaskId} onOpen={() => onOpen(tk.id)} />)}
              {shown.length === 0 && <div className="muted small pad">{t.task.noneNow}</div>}
            </>
          )}
          {tab === "queue" && <QueueRows rows={entries} forms={forms} onOpenBot={onOpenBot} />}
          {tab === "servers" && (
            <>
              {servers.error && <div className="error small">{servers.error}</div>}
              {servers.data && <DevServerPanel servers={servers.data} bots={bots} />}
            </>
          )}
          {tab === "forms" && <FormPanel forms={forms} approvals={approvals} bots={bots} focus={focus} onOpenTask={onOpen} onOpenBot={onOpenBot} onClosed={(id) => approvals.length === 0 && lastFormDone(forms.map(({ form }) => form.id), id) && show("queue")} />}
        </div>
      )}
      <div className="activity-bar" role="tablist" aria-orientation="vertical">
        {TRAY_TABS.map((k) => {
          const selected = !collapsed && tab === k;
          return (
            <button key={k} role="tab" aria-selected={selected} aria-label={label[k]} title={label[k]} onClick={() => show(k, selected)}>
              <Icon name={TRAY_ICON[k]} />
              {/* Running tasks and servers are information; open reports and forms wait for the user. */}
              {count[k] > 0 && <span className={`tab-badge ${k === "tasks" || k === "servers" ? "quiet" : ""}`}>{count[k]}</span>}
            </button>
          );
        })}
      </div>
    </aside>
  );
}

/** All tasks of one bot (BotView "tasks" tab). */
export function BotTasks({ bot, onOpen }: { bot: Bot; onOpen: (taskId: number) => void }) {
  const tasks = useTasks(bot.id);
  const now = useNow();
  return (
    <div className="page">
      {tasks.error && <div className="error">{tasks.error}</div>}
      {tasks.data?.map((tk) => <TaskRow key={tk.id} task={tk} now={now} onOpen={() => onOpen(tk.id)} />)}
      {tasks.data?.length === 0 && <p className="muted">{t.task.noneYet}</p>}
    </div>
  );
}

/** One sub-agent task: its instruction, live work thread, and a composer to instruct it directly. */
export function TaskView({ taskId, bots, projects, onOpenBot }: { taskId: number; bots: Bot[]; projects: Project[]; onOpenBot: (botId: number) => void }) {
  const task = useAsync(() => api.taskGet(taskId), [taskId]);
  const team = useAsync(() => api.taskTeam(taskId), [taskId]);
  const [tab, setTab] = useState<"work" | "team">("work");
  const ui = useUi();
  const now = useNow();
  useCoreEvent((e) => {
    if (e.type === "task_changed" && e.task_id === taskId) task.reload();
    if (e.type === "task_changed" && e.task_id === taskId) team.reload();
    if (e.type === "thread_changed" && (e.thread_id === task.data?.thread_id || team.data?.some((m) => m.thread_id === e.thread_id))) team.reload();
  });

  if (task.error) return <div className="page error">{task.error}</div>;
  const tk = task.data;
  if (!tk) return <div className="page muted">{t.common.loading}</div>;
  const bot = bots.find((b) => b.id === tk.bot_id);
  const project = projects.find((p) => p.id === tk.project_id);
  const active = isTaskActive(tk.status);
  const members = team.data ?? [];

  return (
    <div className="task-view">
      <header className="view-head">
        <div className="head-title">
          <h2 className="ellipsis" title={tk.title}><StatusIcon status={tk.status} limited={!!tk.limit_wait} /> {tk.title}</h2>
          <div className="muted small ellipsis">
            {tk.limit_wait ? <LimitWaitLine wait={tk.limit_wait} now={now} /> : t.taskStatus[tk.status]}
            {tk.status === "working" && tk.activity && <>{t.common.sep}<Icon name="tools" /> {tk.activity}</>}
            {tk.note && <>{t.common.sep}{tk.note}</>}
          </div>
        </div>
        {bot && (
          <button className="ghost" onClick={() => onOpenBot(bot.id)} title={t.task.backTo(bot.name)}>
            <Avatar avatar={bot.avatar} name={bot.name} status={bot.status} size={22} /> {bot.name}
          </button>
        )}
        {tk.role && <span className="tag" title={t.task.modelRole}><Icon name="user-gear" /> {tk.role}</span>}
        <span className="tag" title={t.task.model}>{tk.model}</span>
        <span className="tag" title={t.task.effort}><Icon name="brain" /> {tk.effort ?? t.common.default}</span>
        <span className="tag" title={t.task.workingDir}><Icon name="folder" /> {project ? project.name : t.task.botWorkspace}</span>
        <span className="muted small" title={t.task.elapsed}><Icon name="clock" /> {elapsed(tk, now)}</span>
        {tk.percent != null && <Progress percent={tk.percent} />}
        <div className="spacer" />
        {active && (
          <button onClick={() => attempt(() => api.taskCancel(tk.id), ui.error)}><Icon name="stop-circle" /> {t.common.cancel}</button>
        )}
      </header>
      <details className="card instruction" open>
        <summary className="muted small">{t.task.instruction}</summary>
        <div className="pre">{tk.instruction}</div>
      </details>
      <Checklist items={tk.checklist} />
      {members.length > 0 && (
        <div className="tabs pad-x team-tabs" role="tablist">
          <button role="tab" aria-selected={tab === "work"} onClick={() => setTab("work")}>{t.team.work}</button>
          <button role="tab" aria-selected={tab === "team"} onClick={() => setTab("team")}>{t.team.tab} <span className="muted">{members.length}</span></button>
        </div>
      )}
      {tab === "team" && members.length > 0 ? (
        <div className="chat-log doc team-log"><TeamList team={members} /></div>
      ) : (
        <div className="chat">
          <ThreadLog threadId={tk.thread_id} />
          <Composer
            key={tk.id}
            draft={{ task: tk.id }}
            placeholder={active ? t.task.instructActive : t.task.instructDone}
            onSend={(text) => attempt(() => api.taskSend(tk.id, text), ui.error)}
            slash={() => api.slashCommands(tk.bot_id, tk.id)}
          />
        </div>
      )}
    </div>
  );
}
