import { useState } from "react";
import { api, ISSUE_STATES, type Bot, type Issue, type IssueInput, type Project } from "../api";
import { Icon, Modal, ModelPicker, STATE_ICON, useToast } from "../components";
import { t } from "../i18n";
import { attempt, fmtUsd, useAsync, useCoreEvent } from "../util";
import { MemoryView } from "./Memory";

export function Board({ projectId, bots, onOpen, onChanged, onDeleted }: {
  projectId: number; bots: Bot[]; onOpen: (issueId: number) => void; onChanged: () => void; onDeleted: () => void;
}) {
  const project = useAsync(() => api.projectGet(projectId), [projectId]);
  const issues = useAsync(() => api.issuesList(projectId), [projectId]);
  const [tab, setTab] = useState<"board" | "memory" | "settings">("board");
  const [newIssue, setNewIssue] = useState(false);
  const [importing, setImporting] = useState(false);
  const toast = useToast();
  useCoreEvent((e) => e.type === "issue_changed" && e.project_id === projectId && issues.reload());

  const p = project.data;
  if (project.error) return <div className="page error">{project.error}</div>;
  if (!p) return <div className="page muted">{t.common.loading}</div>;
  const all = issues.data ?? [];
  const total = all.reduce((n, i) => n + i.cost_usd, 0);

  return (
    <div className="board-view">
      <header className="view-head">
        <div>
          <h2>{p.name}</h2>
          <div className="muted small">{p.path}{t.common.sep}{p.default_branch}{t.common.sep}{t.board.spent(fmtUsd(total), p.budget_usd != null ? fmtUsd(p.budget_usd) : null)}</div>
        </div>
        <div className="spacer" />
        <button onClick={() => setNewIssue(true)}><Icon name="plus" /> {t.board.newIssue}</button>
        <button onClick={() => setImporting(true)}><Icon name="file-import" /> {t.board.importRoadmap}</button>
        <div className="tabs" role="tablist">
          {([["board", "table-columns"], ["memory", "brain"], ["settings", "settings"]] as const).map(([k, icon]) => (
            <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}><Icon name={icon} /> {t.board.tabs[k]}</button>
          ))}
        </div>
      </header>
      {issues.error && <div className="error pad">{issues.error}</div>}
      {tab === "board" && (
        <div className="columns">
          {ISSUE_STATES.map((s) => {
            const col = all.filter((i) => i.state === s).sort((a, b) => b.priority - a.priority || a.id - b.id);
            return (
              <div key={s} className={`column state-${s}`}>
                <div className="column-head"><Icon name={STATE_ICON[s]} /> {t.issueState[s]} <span className="muted">{col.length}</span></div>
                {col.map((i) => <IssueCard key={i.id} issue={i} onOpen={() => onOpen(i.id)} onQueue={() => attempt(async () => { await api.issueQueue(i.id); issues.reload(); }, toast.error)} />)}
              </div>
            );
          })}
        </div>
      )}
      {tab === "memory" && <MemoryView scope={{ kind: "project", id: p.id }} />}
      {tab === "settings" && (
        <div className="page">
          <ProjectEditor project={p} bots={bots} onSaved={(np) => { project.setData(np); onChanged(); toast.push({ title: t.common.saved, kind: "info" }); }} />
          <hr />
          <button className="danger" onClick={() => toast.ask(t.board.confirmDelete(p.name)).then((ok) => ok && attempt(async () => { await api.projectDelete(p.id); onDeleted(); }, toast.error))}>
            <Icon name="trash" /> {t.board.deleteProject}
          </button>
        </div>
      )}
      {newIssue && (
        <Modal title={t.board.newIssue} onClose={() => setNewIssue(false)} wide>
          <IssueEditor projectId={p.id} issues={all} onSaved={() => { setNewIssue(false); issues.reload(); }} />
        </Modal>
      )}
      {importing && (
        <Modal title={t.board.importTitle} onClose={() => setImporting(false)}>
          <RoadmapImport project={p} onDone={() => { setImporting(false); issues.reload(); }} />
        </Modal>
      )}
    </div>
  );
}

function IssueCard({ issue: i, onOpen, onQueue }: { issue: Issue; onOpen: () => void; onQueue: () => void }) {
  return (
    <div className="issue-card" onClick={onOpen}>
      <div><span className="muted">#{i.id}</span> {i.title}</div>
      <div className="row small muted wrap">
        {i.priority !== 0 && <span className="tag">P{i.priority}</span>}
        {i.labels.map((l) => <span key={l} className="tag">{l}</span>)}
        {i.deps.length > 0 && <span title={t.board.dependsOn}><Icon name="link" /> {i.deps.map((d) => `#${d}`).join(" ")}</span>}
        {i.attempts > 0 && <span>{t.board.tries(i.attempts, i.max_attempts)}</span>}
        {i.cost_usd > 0 && <span>{fmtUsd(i.cost_usd)}</span>}
      </div>
      {i.state === "open" && (
        <button className="small" onClick={(e) => { e.stopPropagation(); onQueue(); }}><Icon name="play" /> {t.board.queue}</button>
      )}
    </div>
  );
}

export function IssueEditor({ projectId, issues, issue, onSaved }: { projectId: number; issues: Issue[]; issue?: Issue; onSaved: (i: Issue) => void }) {
  const [f, setF] = useState<IssueInput>(
    issue
      ? { project_id: projectId, title: issue.title, body: issue.body, acceptance: issue.acceptance, priority: issue.priority, labels: issue.labels, deps: issue.deps, max_attempts: issue.max_attempts }
      : { project_id: projectId, title: "", body: "", acceptance: "", priority: 0, labels: [], deps: [], max_attempts: 3 },
  );
  const [queue, setQueue] = useState(!issue);
  const toast = useToast();
  const set = (patch: Partial<IssueInput>) => setF({ ...f, ...patch });
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        attempt(async () => {
          const saved = issue ? await api.issueUpdate(issue.id, f) : await api.issueCreate(f);
          if (queue && saved.state === "open") await api.issueQueue(saved.id);
          onSaved(saved);
        }, toast.error);
      }}
    >
      <label>{t.board.title}<input required value={f.title} onChange={(e) => set({ title: e.target.value })} /></label>
      <label>{t.board.body}<textarea rows={6} value={f.body} onChange={(e) => set({ body: e.target.value })} /></label>
      <label>{t.board.acceptance}<textarea rows={3} value={f.acceptance} onChange={(e) => set({ acceptance: e.target.value })} /></label>
      <div className="row">
        <label>{t.board.priority}<input type="number" value={f.priority} onChange={(e) => set({ priority: +e.target.value })} /></label>
        <label>{t.board.maxAttempts}<input type="number" min={1} value={f.max_attempts ?? 3} onChange={(e) => set({ max_attempts: +e.target.value })} /></label>
        <label className="grow">{t.board.labels}<input value={f.labels.join(", ")} onChange={(e) => set({ labels: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })} /></label>
      </div>
      <label>
        {t.board.dependsOnLabel}
        <select multiple value={f.deps.map(String)} onChange={(e) => set({ deps: [...e.target.selectedOptions].map((o) => +o.value) })}>
          {issues.filter((i) => i.id !== issue?.id).map((i) => <option key={i.id} value={i.id}>#{i.id} {i.title}</option>)}
        </select>
      </label>
      <div className="row end">
        {(!issue || issue.state === "open") && <label className="check"><input type="checkbox" checked={queue} onChange={(e) => setQueue(e.target.checked)} /> {t.board.queueForWorkers}</label>}
        <button type="submit"><Icon name={issue ? "disk" : "plus"} /> {issue ? t.common.save : t.board.createIssue}</button>
      </div>
    </form>
  );
}

function RoadmapImport({ project, onDone }: { project: Project; onDone: () => void }) {
  const [path, setPath] = useState(`${project.path.replace(/\/$/, "")}/docs/roadmap.md`);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        attempt(async () => {
          const ids = await api.importRoadmap(project.id, path);
          toast.push({ title: t.board.imported, body: t.board.issuesCreated(ids.length), kind: "info" });
          onDone();
        }, toast.error).finally(() => setBusy(false));
      }}
    >
      <p className="muted">{t.board.importHintBefore} <code>- [ ]</code> {t.board.importHintAfter}</p>
      <label>{t.board.markdownFile}<input value={path} onChange={(e) => setPath(e.target.value)} /></label>
      <div className="row end"><button type="submit" disabled={busy}><Icon name="file-import" /> {t.board.import}</button></div>
    </form>
  );
}

export function ProjectEditor({ project, bots, onSaved }: { project?: Project; bots: Bot[]; onSaved: (p: Project) => void }) {
  const [f, setF] = useState<Project>(
    project ?? {
      id: 0, name: "", path: "", default_branch: "main", test_cmd: null, lint_cmd: null, bot_id: bots[0]?.id ?? null,
      worker_model: null, budget_usd: null, concurrency: 1, github_repo: null, github_label: null, created_at: 0,
    },
  );
  const toast = useToast();
  const set = (patch: Partial<Project>) => setF({ ...f, ...patch });
  const opt = (v: string) => (v.trim() ? v : null);
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        attempt(async () => onSaved(project ? await api.projectUpdate(f) : await api.projectCreate(f)), toast.error);
      }}
    >
      <div className="row">
        <label className="grow">{t.board.name}<input required value={f.name} onChange={(e) => set({ name: e.target.value })} /></label>
        <label>{t.board.defaultBranch}<input value={f.default_branch} onChange={(e) => set({ default_branch: e.target.value })} /></label>
      </div>
      <label>{t.board.repoPath}<input required value={f.path} onChange={(e) => set({ path: e.target.value })} placeholder="/Users/me/src/repo" /></label>
      <div className="row">
        <label className="grow">{t.board.testCmd}<input value={f.test_cmd ?? ""} onChange={(e) => set({ test_cmd: opt(e.target.value) })} placeholder="cargo test" /></label>
        <label className="grow">{t.board.lintCmd}<input value={f.lint_cmd ?? ""} onChange={(e) => set({ lint_cmd: opt(e.target.value) })} placeholder="cargo clippy" /></label>
      </div>
      <div className="row">
        <label>
          {t.board.leadBot}
          <select value={f.bot_id ?? ""} onChange={(e) => set({ bot_id: e.target.value ? +e.target.value : null })}>
            <option value="">{t.common.none}</option>
            {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </label>
        <label>{t.board.workerModel} <ModelPicker value={f.worker_model} placeholder={t.board.leadBotModel} onChange={(worker_model) => set({ worker_model })} /></label>
        {f.worker_model && <button type="button" className="ghost small" onClick={() => set({ worker_model: null })}>{t.board.reset}</button>}
      </div>
      <div className="row">
        <label>{t.board.budget}<input type="number" step="0.01" value={f.budget_usd ?? ""} onChange={(e) => set({ budget_usd: e.target.value === "" ? null : +e.target.value })} /></label>
        <label>{t.board.concurrency}<input type="number" min={1} value={f.concurrency} onChange={(e) => set({ concurrency: +e.target.value })} /></label>
      </div>
      <div className="row">
        <label className="grow">{t.board.githubRepo}<input value={f.github_repo ?? ""} onChange={(e) => set({ github_repo: opt(e.target.value) })} /></label>
        <label className="grow">{t.board.githubLabel}<input value={f.github_label ?? ""} onChange={(e) => set({ github_label: opt(e.target.value) })} /></label>
      </div>
      <div className="row end"><button type="submit"><Icon name={project ? "disk" : "plus"} /> {project ? t.common.save : t.board.createProject}</button></div>
    </form>
  );
}
