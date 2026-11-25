import { useState } from "react";
import { api, ISSUE_STATES, type Bot, type Issue, type IssueInput, type Project } from "../api";
import { Icon, Modal, ModelPicker, STATE_ICON, useToast } from "../components";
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
  if (!p) return <div className="page muted">Loading…</div>;
  const all = issues.data ?? [];
  const total = all.reduce((n, i) => n + i.cost_usd, 0);

  return (
    <div className="board-view">
      <header className="view-head">
        <div>
          <h2>{p.name}</h2>
          <div className="muted small">{p.path} · {p.default_branch} · {fmtUsd(total)}{p.budget_usd != null && ` / ${fmtUsd(p.budget_usd)}`} spent</div>
        </div>
        <div className="spacer" />
        <button onClick={() => setNewIssue(true)}><Icon name="plus" /> New issue</button>
        <button onClick={() => setImporting(true)}><Icon name="file-import" /> Import roadmap</button>
        <div className="tabs" role="tablist">
          {([["board", "table-columns"], ["memory", "brain"], ["settings", "settings"]] as const).map(([t, icon]) => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}><Icon name={icon} /> {t}</button>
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
                <div className="column-head"><Icon name={STATE_ICON[s]} /> {s.replace("_", " ")} <span className="muted">{col.length}</span></div>
                {col.map((i) => <IssueCard key={i.id} issue={i} onOpen={() => onOpen(i.id)} onQueue={() => attempt(async () => { await api.issueQueue(i.id); issues.reload(); }, toast.error)} />)}
              </div>
            );
          })}
        </div>
      )}
      {tab === "memory" && <MemoryView scope={{ kind: "project", id: p.id }} />}
      {tab === "settings" && (
        <div className="page">
          <ProjectEditor project={p} bots={bots} onSaved={(np) => { project.setData(np); onChanged(); toast.push({ title: "Saved", kind: "info" }); }} />
          <hr />
          <button className="danger" onClick={() => toast.ask(`Delete project ${p.name} and all its issues? (the repository is left untouched)`).then((ok) => ok && attempt(async () => { await api.projectDelete(p.id); onDeleted(); }, toast.error))}>
            <Icon name="trash" /> Delete project
          </button>
        </div>
      )}
      {newIssue && (
        <Modal title="New issue" onClose={() => setNewIssue(false)} wide>
          <IssueEditor projectId={p.id} issues={all} onSaved={() => { setNewIssue(false); issues.reload(); }} />
        </Modal>
      )}
      {importing && (
        <Modal title="Import roadmap checkboxes" onClose={() => setImporting(false)}>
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
        {i.deps.length > 0 && <span title="depends on"><Icon name="link" /> {i.deps.map((d) => `#${d}`).join(" ")}</span>}
        {i.attempts > 0 && <span>try {i.attempts}/{i.max_attempts}</span>}
        {i.cost_usd > 0 && <span>{fmtUsd(i.cost_usd)}</span>}
      </div>
      {i.state === "open" && (
        <button className="small" onClick={(e) => { e.stopPropagation(); onQueue(); }}><Icon name="play" /> Queue</button>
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
      <label>Title<input required value={f.title} onChange={(e) => set({ title: e.target.value })} /></label>
      <label>Body<textarea rows={6} value={f.body} onChange={(e) => set({ body: e.target.value })} /></label>
      <label>Acceptance criteria<textarea rows={3} value={f.acceptance} onChange={(e) => set({ acceptance: e.target.value })} /></label>
      <div className="row">
        <label>Priority<input type="number" value={f.priority} onChange={(e) => set({ priority: +e.target.value })} /></label>
        <label>Max attempts<input type="number" min={1} value={f.max_attempts ?? 3} onChange={(e) => set({ max_attempts: +e.target.value })} /></label>
        <label className="grow">Labels (comma separated)<input value={f.labels.join(", ")} onChange={(e) => set({ labels: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })} /></label>
      </div>
      <label>
        Depends on
        <select multiple value={f.deps.map(String)} onChange={(e) => set({ deps: [...e.target.selectedOptions].map((o) => +o.value) })}>
          {issues.filter((i) => i.id !== issue?.id).map((i) => <option key={i.id} value={i.id}>#{i.id} {i.title}</option>)}
        </select>
      </label>
      <div className="row end">
        {(!issue || issue.state === "open") && <label className="check"><input type="checkbox" checked={queue} onChange={(e) => setQueue(e.target.checked)} /> queue for workers</label>}
        <button type="submit"><Icon name={issue ? "disk" : "plus"} /> {issue ? "Save" : "Create issue"}</button>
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
          toast.push({ title: "Roadmap imported", body: `${ids.length} issues created`, kind: "info" });
          onDone();
        }, toast.error).finally(() => setBusy(false));
      }}
    >
      <p className="muted">Unchecked <code>- [ ]</code> items become issues (already imported items are skipped).</p>
      <label>Markdown file<input value={path} onChange={(e) => setPath(e.target.value)} /></label>
      <div className="row end"><button type="submit" disabled={busy}><Icon name="file-import" /> Import</button></div>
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
        <label className="grow">Name<input required value={f.name} onChange={(e) => set({ name: e.target.value })} /></label>
        <label>Default branch<input value={f.default_branch} onChange={(e) => set({ default_branch: e.target.value })} /></label>
      </div>
      <label>Local git repository path<input required value={f.path} onChange={(e) => set({ path: e.target.value })} placeholder="/Users/me/src/repo" /></label>
      <div className="row">
        <label className="grow">Test command<input value={f.test_cmd ?? ""} onChange={(e) => set({ test_cmd: opt(e.target.value) })} placeholder="cargo test" /></label>
        <label className="grow">Lint command<input value={f.lint_cmd ?? ""} onChange={(e) => set({ lint_cmd: opt(e.target.value) })} placeholder="cargo clippy" /></label>
      </div>
      <div className="row">
        <label>
          Lead bot
          <select value={f.bot_id ?? ""} onChange={(e) => set({ bot_id: e.target.value ? +e.target.value : null })}>
            <option value="">none</option>
            {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </label>
        <label>Worker model <ModelPicker value={f.worker_model} placeholder="lead bot's model" onChange={(worker_model) => set({ worker_model })} /></label>
        {f.worker_model && <button type="button" className="ghost small" onClick={() => set({ worker_model: null })}>reset</button>}
      </div>
      <div className="row">
        <label>Budget (USD, empty = unlimited)<input type="number" step="0.01" value={f.budget_usd ?? ""} onChange={(e) => set({ budget_usd: e.target.value === "" ? null : +e.target.value })} /></label>
        <label>Concurrency<input type="number" min={1} value={f.concurrency} onChange={(e) => set({ concurrency: +e.target.value })} /></label>
      </div>
      <div className="row">
        <label className="grow">GitHub repo (owner/name)<input value={f.github_repo ?? ""} onChange={(e) => set({ github_repo: opt(e.target.value) })} /></label>
        <label className="grow">GitHub label to import<input value={f.github_label ?? ""} onChange={(e) => set({ github_label: opt(e.target.value) })} /></label>
      </div>
      <div className="row end"><button type="submit"><Icon name={project ? "disk" : "plus"} /> {project ? "Save" : "Create project"}</button></div>
    </form>
  );
}
