// Settings › projects (docs/design-projects.md 6.2): one row per project, the row opens in place to edit it,
// with the project's memory under it (every project, led or not), and one line at the bottom registers a path by hand. Hooks (H1) and the worktree list (S1) join the open row later.
import { Fragment, useEffect, useState } from "react";
import { api, type Bot, type Integrate, type ProjectCheck, type ProjectPatch, type ProjectRow, type WorktreeSizes } from "../api";
import { Icon, useUi } from "../components";
import { t } from "../i18n";
import { CommitInput, required, useAutoSave } from "../fields";
import { DevServerSettings } from "./DevServers";
import { MemoryView } from "./Memory";
import { attempt, errText, fmtBytes, fmtTime, useAsync, useCoreEvent } from "../util";

const INTEGRATE: Integrate[] = ["local", "pr"];

/** A count the core did not report reads "no report", never 0. */
function Count({ n }: { n: number | null }) {
  return n == null ? <span className="muted">{t.settings.projects.noReport}</span> : <>{n}</>;
}

export function ProjectsSettings({ onChanged }: { onChanged?: () => void }) {
  const list = useAsync(api.projectsList, []);
  const bots = useAsync(api.botsList, []);
  const [open, setOpen] = useState<number | null>(null);
  const p = t.settings.projects;
  useCoreEvent((e) => e.type === "task_changed" && list.reload());

  const rows = [...(list.data ?? [])].sort((a, b) => Number(a.archived_at != null) - Number(b.archived_at != null) || a.name.localeCompare(b.name));
  const ids = rows.map((r) => r.id).join(",");
  // ponytail: one worktree_sizes call per project; fine for a handful, batch it if the list grows.
  const sizes = useAsync(
    () => Promise.all(rows.map((r) => api.worktreeSizes(r.id).then((s) => [r.id, s] as const, () => [r.id, null] as const))),
    [ids],
  );
  const sizeOf = new Map<number, WorktreeSizes | null>(sizes.data ?? []);
  const free = (sizes.data ?? []).map(([, s]) => s?.free_bytes).find((v) => v != null) ?? null;
  const changed = () => {
    list.reload();
    onChanged?.();
  };

  return (
    <>
      <div className="row">
        <span className="muted">{p.free}</span>
        {free == null ? <span className="muted">{p.noReport}</span> : <b>{fmtBytes(free)}</b>}
      </div>
      {list.error && <div className="error">{list.error}</div>}
      <div className="table-wrap">
        <table className="projects">
          <thead>
            <tr>
              <th>{p.colName}</th>
              <th>{p.colPath}</th>
              <th>{p.colBranch}</th>
              <th>{p.colIntegrate}</th>
              <th className="num">{p.colRunning}</th>
              <th className="num">{p.colWorktrees}</th>
              <th className="num">{p.colBranches}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const isOpen = open === r.id;
              const s = sizeOf.get(r.id);
              const bytes = s ? s.tasks.reduce((n, x) => n + x.bytes, 0) : null;
              return (
                <Fragment key={r.id}>
                  <tr className={`clickable ${isOpen ? "open" : ""} ${r.archived_at != null ? "muted" : ""}`} aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : r.id)}>
                    <td><Icon name={isOpen ? "angle-small-down" : "angle-small-right"} /> {r.name}{r.archived_at != null && <span className="tag">{p.archived}</span>}</td>
                    <td className="path" title={r.path}><code>{r.path}</code></td>
                    <td><code>{r.default_branch}</code></td>
                    <td>{p.integrate[r.integrate]}</td>
                    <td className="num"><Count n={r.running_tasks} /></td>
                    <td className="num"><Count n={r.worktrees} />{bytes != null && bytes > 0 && <span className="muted"> {fmtBytes(bytes)}</span>}</td>
                    <td className="num"><Count n={r.branches} /></td>
                  </tr>
                  {isOpen && (
                    <tr className="project-detail">
                      <td colSpan={7}>
                        <ProjectDetail key={r.id} project={r} bots={bots.data ?? []} onSaved={changed} onDeleted={() => { setOpen(null); changed(); }} />
                        <DevServerSettings key={`servers-${r.id}`} projectId={r.id} />
                        <section className="project-memory">
                          <h4><Icon name="brain" /> {p.memory}</h4>
                          <MemoryView key={r.id} scope={{ kind: "project", id: r.id }} />
                        </section>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
        {list.data && rows.length === 0 && <div className="muted pad">{p.none}</div>}
      </div>
      <AddByPath onAdded={(id) => { setOpen(id); changed(); }} />
    </>
  );
}

/** Each change saves itself: the name and branch when left, the carried files once typing pauses, the integration at once. */
function ProjectDetail({ project: r, bots, onSaved, onDeleted }: { project: ProjectRow; bots: Bot[]; onSaved: () => void; onDeleted: () => void }) {
  const p = t.settings.projects;
  const [carry, setCarry] = useState(r.carry.join("\n"));
  const ui = useUi();
  const q = useAutoSave<ProjectPatch>(async (pt) => {
    await api.projectUpdate(r.id, pt);
    onSaved();
  }, { merge: (a, b) => ({ ...a, ...b }) });
  const carryOf = (text: string) => text.split("\n").map((s) => s.trim()).filter(Boolean);
  const carryList = carryOf(carry);
  // The saved list comes back (a save landed, or another change): show it unless something else is typed.
  const savedCarry = r.carry.join("\n");
  useEffect(() => setCarry((cur) => (carryOf(cur).join("\n") === savedCarry || q.dirty ? cur : savedCarry)), [savedCarry]); // eslint-disable-line react-hooks/exhaustive-deps
  const update = (pt: ProjectPatch) => {
    q.stage(pt);
    void q.flush();
  };
  const lead = bots.find((b) => b.id === r.bot_id);

  return (
    <form className="form" onSubmit={(e) => e.preventDefault()}>
      <div className="row wrap">
        <label className="grow">{p.name}<CommitInput required value={r.name} parse={required} onCommit={(name) => update({ name })} /></label>
        <label className="grow">{p.defaultBranch}<CommitInput required value={r.default_branch} parse={required} onCommit={(default_branch) => update({ default_branch })} /></label>
        {/* Not a <label>: a click on its text would press the first tab. */}
        <div className="field">
          <span>{p.integrateLabel}</span>
          <span className="tabs" role="tablist" aria-label={p.integrateLabel}>
            {INTEGRATE.map((k) => {
              const off = k === "pr" && !r.github_repo;
              return (
                <button key={k} type="button" role="tab" aria-selected={r.integrate === k} disabled={off} title={off ? p.prNeedsGithub : undefined} onClick={() => r.integrate !== k && update({ integrate: k })}>
                  {p.integrate[k]}
                </button>
              );
            })}
          </span>
        </div>
      </div>
      <label>{p.carry}<textarea rows={Math.max(2, carryList.length + 1)} placeholder={p.carryAuto} value={carry} onChange={(e) => { setCarry(e.target.value); q.schedule({ carry: carryOf(e.target.value) }); }} onBlur={() => void q.flush()} /></label>
      <dl className="kv project-facts">
        <div><dt>{p.remote}</dt><dd>{r.remote ?? p.unset}</dd></div>
        <div><dt>{p.github}</dt><dd>{r.github_repo ?? p.unset}</dd></div>
        <div><dt>{p.leadBot}</dt><dd>{lead?.name ?? p.unset}</dd></div>
        <div><dt>{p.waiting}</dt><dd><Count n={r.waiting_tasks} /></dd></div>
        <div><dt>{p.registered}</dt><dd>{fmtTime(r.created_at || null)}</dd></div>
      </dl>
      <div className="row">
        <div className="spacer" />
        <button type="button" className="ghost" onClick={() => update({ archived: r.archived_at == null })}>
          <Icon name={r.archived_at == null ? "box" : "box-open"} /> {r.archived_at == null ? p.archive : p.unarchive}
        </button>
        <button type="button" className="ghost" onClick={() => ui.ask(p.confirmDelete(r.name)).then((ok) => ok && attempt(async () => { await api.projectDelete(r.id); onDeleted(); }, ui.error))}>
          <Icon name="trash" /> {t.common.delete}
        </button>
      </div>
    </form>
  );
}

type CheckState = { path: string; result: ProjectCheck | null | "checking" | { error: string } };

/** One line: a path, an optional name, the check result for that path, and the button. */
function AddByPath({ onAdded }: { onAdded: (id: number) => void }) {
  const p = t.settings.projects;
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [check, setCheck] = useState<CheckState | null>(null);
  const [busy, setBusy] = useState(false);
  const ui = useUi();
  const trimmed = path.trim();

  // Checks the path once typing pauses; a stale answer for an older path is dropped.
  useEffect(() => {
    if (!trimmed) return setCheck(null);
    setCheck({ path: trimmed, result: "checking" });
    const timer = setTimeout(() => {
      api.projectCheck(trimmed).then(
        (result) => setCheck((c) => (c?.path === trimmed ? { path: trimmed, result } : c)),
        (e) => setCheck((c) => (c?.path === trimmed ? { path: trimmed, result: { error: errText(e) } } : c)),
      );
    }, 400);
    return () => clearTimeout(timer);
  }, [trimmed]);

  const res = check?.path === trimmed ? check.result : "checking";
  const refused = res != null && res !== "checking" && ("error" in res || res.status === "refused");
  const init = res != null && res !== "checking" && !("error" in res) && res.status === "init";
  // The core may answer with the repository's toplevel; show it when it differs from what was typed.
  const toplevel = res != null && res !== "checking" && !("error" in res) && res.path && res.path !== trimmed ? ` (${res.path})` : "";
  const status =
    !trimmed ? null
    : res === "checking" ? p.checking
    : res == null ? p.checkUnavailable
    : "error" in res ? res.error
    : res.status === "refused" ? res.reason ?? ""
    : res.status === "ok" ? p.checkOk + toplevel
    : (res.create_dir ? p.checkCreate : res.files != null && res.bytes != null ? p.checkInitCount(res.files, fmtBytes(res.bytes)) : p.checkInit) + toplevel;

  const submit = () => {
    setBusy(true);
    attempt(async () => {
      const { project } = await api.projectCreate(trimmed, name.trim() || null);
      setPath("");
      setName("");
      onAdded(project.id);
    }, ui.error).finally(() => setBusy(false));
  };

  return (
    <form className="row wrap add-project" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <b>{p.add}</b>
      <input className="grow" placeholder={p.path} value={path} onChange={(e) => setPath(e.target.value)} spellCheck={false} autoComplete="off" />
      <input placeholder={p.nameOptional} value={name} onChange={(e) => setName(e.target.value)} />
      <button type="submit" disabled={!trimmed || busy || res === "checking" || refused}><Icon name="plus" /> {init ? p.initAndAdd : p.addButton}</button>
      {status && <span className="muted small check-status">{status}</span>}
    </form>
  );
}
