// Development servers: the tray tab (every project's servers, their state, who started them, the log of the selected
// one as it grows, and start, stop and restart by hand) and the configured servers of a project in its settings.
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type Bot, type DevServer, type DevServerConfig, type DevServerSpec } from "../api";
import { Icon, useUi } from "../components";
import { parseEnv, parsePort } from "../devServers";
import { t } from "../i18n";
import { attempt, useAsync, useCoreEvent } from "../util";

/** Lines of the log the tab shows. */
const LOG_LINES = 200;
const LOG_POLL_MS = 1000;

/** Every project's servers, kept live by `dev_servers_changed`. */
export function useDevServers() {
  const list = useAsync(api.devServersList, []);
  useCoreEvent((e) => e.type === "dev_servers_changed" && list.reload());
  return list;
}

const keyOf = (s: DevServer) => `${s.project_id}/${s.name}`;
const failed = (s: DevServer) => s.status === "exited" && s.exit_code !== 0;

function StateIcon({ server: s }: { server: DevServer }) {
  const icon = s.status === "running" ? "play" : s.status === "stopped" ? "square" : failed(s) ? "cross-circle" : "check-circle";
  return <span className={`task-status ${s.status === "running" ? "dev-running" : failed(s) ? "failed" : ""}`}><Icon name={icon} /></span>;
}

function stateText(s: DevServer) {
  const d = t.devServers;
  if (s.status !== "exited") return d.status[s.status];
  if (s.exit_code != null) return (s.exit_code === 0 ? d.exited : d.failed)(s.exit_code);
  return d.killed(s.signal ?? 0);
}

/** The tray tab: servers grouped by project, in the order of the projects. */
export function DevServerPanel({ servers, bots }: { servers: DevServer[]; bots: Bot[] }) {
  const projects = useAsync(api.projectsList, []);
  useCoreEvent((e) => e.type === "dev_servers_changed" && projects.reload());
  const [selected, setSelected] = useState<string | null>(null);
  const groups = (projects.data ?? []).map((p) => ({ project: p, servers: servers.filter((s) => s.project_id === p.id) })).filter((g) => g.servers.length > 0);

  if (projects.data && groups.length === 0) return <div className="muted small pad">{t.devServers.none}</div>;
  return (
    <>
      {groups.map(({ project, servers }) => (
        <Fragment key={project.id}>
          <div className="dev-project muted small ellipsis">{project.name}</div>
          {servers.map((s) => {
            const k = keyOf(s);
            return <DevServerRow key={k} server={s} bots={bots} selected={selected === k} onSelect={() => setSelected(selected === k ? null : k)} />;
          })}
        </Fragment>
      ))}
    </>
  );
}

function DevServerRow({ server: s, bots, selected, onSelect }: { server: DevServer; bots: Bot[]; selected: boolean; onSelect: () => void }) {
  const d = t.devServers;
  const starter = s.started_at == null ? null : s.started_by == null ? d.byHand : d.byBot(bots.find((b) => b.id === s.started_by)?.name ?? `#${s.started_by}`);
  return (
    <div className={`task-row dev-row ${s.status === "running" ? "" : "finished"} ${selected ? "active" : ""}`} onClick={onSelect} title={s.command}>
      <div className="row task-line">
        <StateIcon server={s} />
        <span className="ellipsis grow">{s.name}</span>
        {s.config_id == null && <span className="tag">{d.unconfigured}</span>}
        {s.port != null && <code className="small">:{s.port}</code>}
      </div>
      <div className="muted small ellipsis">
        {failed(s) ? <b>{stateText(s)}</b> : stateText(s)}
        {starter && <>{t.common.sep}{starter}</>}
      </div>
      {selected && <DevServerDetail server={s} />}
    </div>
  );
}

/** Start, stop and restart by hand, and the end of the log. */
function DevServerDetail({ server: s }: { server: DevServer }) {
  const d = t.devServers;
  const ui = useUi();
  const [busy, setBusy] = useState(false);
  const act = (f: () => Promise<unknown>) => {
    setBusy(true);
    void attempt(f, ui.error).finally(() => setBusy(false));
  };
  return (
    <div className="dev-detail" onClick={(e) => e.stopPropagation()}>
      <div className="row">
        {s.status === "running" ? (
          <>
            <button className="small" disabled={busy} onClick={() => act(() => api.devServerStop(s.project_id, s.name))}><Icon name="stop" /> {d.stop}</button>
            <button className="small" disabled={busy} onClick={() => act(() => api.devServerRestart(s.project_id, s.name))}><Icon name="rotate-right" /> {d.restart}</button>
          </>
        ) : (
          <button className="small primary" disabled={busy} onClick={() => act(() => api.devServerStart(s.project_id, s.name))}><Icon name="play" /> {d.start}</button>
        )}
      </div>
      <DevServerLog projectId={s.project_id} name={s.name} />
    </div>
  );
}

/** The end of the log, read again every second; it stays at the bottom unless scrolled up. */
function DevServerLog({ projectId, name }: { projectId: number; name: string }) {
  // undefined: not read yet; null: no log.
  const [text, setText] = useState<string | null | undefined>(undefined);
  const ref = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    let live = true;
    const load = () => api.devServerLog(projectId, name, LOG_LINES).then((v) => live && setText(v), () => {});
    void load();
    const timer = setInterval(load, LOG_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [projectId, name]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [text]);
  if (text === undefined) return null;
  if (text === null) return <div className="muted small">{t.devServers.noLog}</div>;
  if (text === "") return <div className="muted small">{t.devServers.emptyLog}</div>;
  return (
    <pre
      ref={ref}
      className="dev-log"
      onScroll={(e) => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
      }}
    >
      {text}
    </pre>
  );
}

// ---------- project settings ----------

/** The configured servers of a project: one line each, opened in place to edit; one more line adds a server. */
export function DevServerSettings({ projectId }: { projectId: number }) {
  const d = t.devServers;
  const ui = useUi();
  const list = useAsync(() => api.devServerConfigs(projectId), [projectId]);
  useCoreEvent((e) => e.type === "dev_servers_changed" && e.project_id === projectId && list.reload());
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const done = () => {
    setEditing(null);
    list.reload();
  };
  const remove = (c: DevServerConfig) =>
    ui.ask(d.confirmDelete(c.name)).then((ok) => ok && attempt(async () => { await api.devServerDelete(c.id); list.reload(); }, ui.error));

  return (
    <section className="project-servers">
      <h4><Icon name="terminal" /> {d.title}</h4>
      {list.error && <div className="error">{list.error}</div>}
      {list.data?.length === 0 && editing !== "new" && <div className="muted">{d.settingsNone}</div>}
      {list.data?.map((c) =>
        editing === c.id ? (
          <DevServerForm key={c.id} projectId={projectId} config={c} onDone={done} />
        ) : (
          <div key={c.id} className="row dev-config">
            <b>{c.name}</b>
            <code className="ellipsis grow" title={c.command}>{c.command}</code>
            {c.cwd && <code className="muted small">{c.cwd}</code>}
            {Object.keys(c.env).map((k) => <span key={k} className="tag">{k}</span>)}
            {c.port != null && <code className="muted small">:{c.port}</code>}
            <button type="button" className="ghost small" onClick={() => setEditing(c.id)}><Icon name="pencil" /> {t.common.edit}</button>
            <button type="button" className="ghost small" onClick={() => void remove(c)}><Icon name="trash" /> {t.common.delete}</button>
          </div>
        ),
      )}
      {editing === "new" ? (
        <DevServerForm projectId={projectId} onDone={done} />
      ) : (
        <div className="row">
          <button type="button" className="ghost" onClick={() => setEditing("new")}><Icon name="plus" /> {d.add}</button>
        </div>
      )}
    </section>
  );
}

function DevServerForm({ projectId, config, onDone }: { projectId: number; config?: DevServerConfig; onDone: () => void }) {
  const d = t.devServers;
  const ui = useUi();
  const [name, setName] = useState(config?.name ?? "");
  const [command, setCommand] = useState(config?.command ?? "");
  const [cwd, setCwd] = useState(config?.cwd ?? "");
  const [env, setEnv] = useState(Object.entries(config?.env ?? {}).map(([k, v]) => `${k}=${v}`).join("\n"));
  const [port, setPort] = useState(config?.port?.toString() ?? "");
  const save = () =>
    attempt(async () => {
      const vars = parseEnv(env);
      if ("bad" in vars) throw new Error(d.badEnv(vars.bad));
      const p = parsePort(port);
      if (p === undefined) throw new Error(d.badPort);
      const spec: DevServerSpec = { name, command, cwd, env: vars.env, port: p };
      await api.devServerSave(projectId, config?.id ?? null, spec);
      onDone();
    }, ui.error);
  return (
    <form className="form dev-config-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div className="row wrap">
        <label className="grow">{d.name}<input type="text" required value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="grow">{d.cwd}<input type="text" placeholder={d.cwdRoot} value={cwd} onChange={(e) => setCwd(e.target.value)} /></label>
        <label>{d.port}<input type="text" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} /></label>
      </div>
      <label>{d.command}<input type="text" required className="mono" value={command} onChange={(e) => setCommand(e.target.value)} /></label>
      <label>{d.env}<textarea rows={Math.max(2, env.split("\n").length + 1)} value={env} onChange={(e) => setEnv(e.target.value)} /></label>
      <div className="row end">
        <button type="button" className="ghost" onClick={onDone}>{t.common.cancel}</button>
        <button type="submit" className="primary">{t.common.save}</button>
      </div>
    </form>
  );
}
