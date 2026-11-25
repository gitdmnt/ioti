// Sub-agent tasks: the always-visible tray, a bot's task list, and the task screen.
import { useState } from "react";
import { api, isTaskActive, type Bot, type Project, type Task, type TaskStatus } from "../api";
import { Avatar, Icon, useToast } from "../components";
import { attempt, fmtCountdown, useAsync, useCoreEvent, useNow } from "../util";
import { Composer, ThreadLog } from "./Transcript";

const STATUS_ICON: Record<TaskStatus, string> = {
  queued: "hourglass-start",
  thinking: "brain",
  working: "hammer",
  done: "check-circle",
  failed: "cross-circle",
  cancelled: "ban",
};
const RECENT_MS = 10 * 60_000;
const COLLAPSED_KEY = "taskTrayCollapsed";

function StatusIcon({ status }: { status: TaskStatus }) {
  return (
    <span className={`task-status ${status}`} title={status}>
      {status === "thinking" || status === "working" ? <span className="spinner" /> : <Icon name={STATUS_ICON[status]} />}
    </span>
  );
}

const elapsed = (t: Task, now: number) => fmtCountdown((t.finished_at ?? now) - t.created_at);

/** Active first, then newest. */
const byActivity = (a: Task, b: Task) => Number(isTaskActive(b.status)) - Number(isTaskActive(a.status)) || b.created_at - a.created_at;

/** Keeps `tasks_list(botId, true)` live: every `task_changed` re-fetches that one task. */
function useTasks(botId: number | null) {
  const list = useAsync(() => api.tasksList(botId, true), [botId]);
  useCoreEvent((e) => {
    if (e.type !== "task_changed" || (botId != null && e.bot_id !== botId)) return;
    api.taskGet(e.task_id).then(
      (t) => list.setData((ts) => [t, ...(ts ?? []).filter((x) => x.id !== t.id)].sort(byActivity)),
      // Gone (bot deleted): drop it.
      () => list.setData((ts) => ts && ts.filter((x) => x.id !== e.task_id)),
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
          <StatusIcon status={task.status} />
          <span className="ellipsis grow">{task.title}</span>
          <span className="muted small nowrap">{elapsed(task, now)}</span>
        </div>
        {detail && (
          <div className="muted small ellipsis">
            {task.status === "working" && task.activity && <Icon name="tools" />} {detail}
          </div>
        )}
        <div className="muted small ellipsis" title={`role ${task.role ?? "-"} · ${task.model} · effort ${task.effort ?? "default"}`}>
          {task.role && <>{task.role} · </>}{task.model.split("/").pop()}{task.effort && <> · {task.effort}</>}
        </div>
        {task.percent != null && <Progress percent={task.percent} />}
      </div>
    </div>
  );
}

/** Top-right tray with every bot's active tasks plus those finished in the last 10 minutes. */
export function TaskTray({ bots, openTaskId, onOpen }: { bots: Bot[]; openTaskId: number | null; onOpen: (taskId: number) => void }) {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSED_KEY) === "1");
  const tasks = useTasks(null);
  const now = useNow();
  const botOf = (t: Task) => bots.find((b) => b.id === t.bot_id);
  // Rows of deleted bots are hidden until the next reload drops them.
  const shown = (tasks.data ?? []).filter((t) => botOf(t) && (isTaskActive(t.status) || now - (t.finished_at ?? t.updated_at) < RECENT_MS));
  const activeCount = shown.filter((t) => isTaskActive(t.status)).length;
  const toggle = () => {
    localStorage.setItem(COLLAPSED_KEY, collapsed ? "0" : "1");
    setCollapsed(!collapsed);
  };

  if (collapsed)
    return (
      <aside className="task-tray collapsed">
        <button className={`task-pill ${activeCount ? "busy" : ""}`} onClick={toggle} title="Show tasks">
          {activeCount ? <span className="spinner" /> : <Icon name="list-check" />} {activeCount}
        </button>
      </aside>
    );
  return (
    <aside className="task-tray">
      <div className="task-tray-head">
        <Icon name="list-check" /> <b>Tasks</b> <span className="muted small">{activeCount} active</span>
        <div className="spacer" />
        <button className="ghost small" onClick={toggle} title="Collapse" aria-label="Collapse tasks"><Icon name="angle-double-right" /></button>
      </div>
      <div className="task-tray-list">
        {tasks.error && <div className="error small">{tasks.error}</div>}
        {shown.map((t) => <TaskRow key={t.id} task={t} bot={botOf(t)} now={now} selected={t.id === openTaskId} onOpen={() => onOpen(t.id)} />)}
        {shown.length === 0 && <div className="muted small pad">No tasks right now. Bots delegate work here.</div>}
      </div>
    </aside>
  );
}

/** All tasks of one bot (BotView "tasks" tab). */
export function BotTasks({ botId, onOpen }: { botId: number; onOpen: (taskId: number) => void }) {
  const tasks = useTasks(botId);
  const now = useNow();
  return (
    <div className="page">
      {tasks.error && <div className="error">{tasks.error}</div>}
      {tasks.data?.map((t) => <TaskRow key={t.id} task={t} now={now} onOpen={() => onOpen(t.id)} />)}
      {tasks.data?.length === 0 && <p className="muted">No tasks yet. This bot delegates work to sub-agent tasks; they show up here.</p>}
    </div>
  );
}

/** One sub-agent task: its instruction, live work thread, and a composer to instruct it directly. */
export function TaskView({ taskId, bots, projects, onOpenBot }: { taskId: number; bots: Bot[]; projects: Project[]; onOpenBot: (botId: number) => void }) {
  const task = useAsync(() => api.taskGet(taskId), [taskId]);
  const toast = useToast();
  const now = useNow();
  useCoreEvent((e) => {
    if (e.type === "task_changed" && e.task_id === taskId) task.reload();
  });

  if (task.error) return <div className="page error">{task.error}</div>;
  const t = task.data;
  if (!t) return <div className="page muted">Loading…</div>;
  const bot = bots.find((b) => b.id === t.bot_id);
  const project = projects.find((p) => p.id === t.project_id);
  const active = isTaskActive(t.status);

  return (
    <div className="task-view">
      <header className="view-head">
        <div className="head-title">
          <h2 className="ellipsis" title={t.title}><StatusIcon status={t.status} /> {t.title}</h2>
          <div className="muted small ellipsis">
            {t.status}
            {t.status === "working" && t.activity && <> · <Icon name="tools" /> {t.activity}</>}
            {t.note && <> · {t.note}</>}
          </div>
        </div>
        {bot && (
          <button className="ghost" onClick={() => onOpenBot(bot.id)} title={`Back to ${bot.name}`}>
            <Avatar avatar={bot.avatar} name={bot.name} status={bot.status} size={22} /> {bot.name}
          </button>
        )}
        {t.role && <span className="tag" title="model role"><Icon name="user-gear" /> {t.role}</span>}
        <span className="tag" title="model">{t.model}</span>
        <span className="tag" title="reasoning effort"><Icon name="brain" /> {t.effort ?? "default"}</span>
        <span className="tag" title="working directory"><Icon name="folder" /> {project ? project.name : "bot workspace"}</span>
        <span className="muted small" title="elapsed"><Icon name="clock" /> {elapsed(t, now)}</span>
        {t.percent != null && <Progress percent={t.percent} />}
        <div className="spacer" />
        {active && (
          <button className="danger" onClick={() => attempt(() => api.taskCancel(t.id), toast.error)}><Icon name="stop-circle" /> Cancel</button>
        )}
      </header>
      <details className="card instruction" open>
        <summary className="muted small">Instruction</summary>
        <div className="pre">{t.instruction}</div>
      </details>
      <div className="chat">
        <ThreadLog threadId={t.thread_id} />
        <Composer
          placeholder={active ? "Instruct this sub-agent (interrupts its current turn)…" : "Instruct this sub-agent (reopens the task)…"}
          onSend={(text) => attempt(() => api.taskSend(t.id, text), toast.error)}
        />
      </div>
    </div>
  );
}
