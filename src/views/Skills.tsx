import { useState } from "react";
import { api, type SkillEntry, type SkillEvent } from "../api";
import { Icon, Table, useUi } from "../components";
import { t } from "../i18n";
import { attempt, fmtTime, useAsync } from "../util";

/** Settings > skills: what every bot can use (global) and what one bot has of its own. */
export function SkillsSettings() {
  const ui = useUi();
  const skills = useAsync(api.skillsList, []);
  const bots = useAsync(api.botsList, []);
  const [open, setOpen] = useState<number | null>(null);
  const events = useAsync(() => (open == null ? Promise.resolve([] as SkillEvent[]) : api.skillEvents(open)), [open]);
  const [shown, setShown] = useState<string | null>(null);
  const [form, setForm] = useState({ bot: "", name: "", description: "", body: "" });
  const rows = skills.data ?? [];
  const byId = new Map((skills.data ?? []).map((s) => [s.id, s]));
  const botName = (id: number | null) => bots.data?.find((b) => b.id === id)?.name ?? `#${id}`;
  const where = (s: SkillEntry) =>
    s.kind === "shared" ? t.skills.scopeGlobal : s.kind === "external" ? t.skills.scopeExternal : s.kind === "managed" ? t.skills.scopeManaged
    : s.scope_kind === "bot" ? t.skills.scopeBot(botName(s.scope_id)) : s.scope_kind === "project" ? t.skills.scopeRepo(s.scope_id) : t.skills.scopeGlobal;
  const state = (s: SkillEntry) => {
    const out: string[] = [];
    if (s.problem) out.push(t.skills.stateProblem(s.problem));
    else if (s.missing_at != null) out.push(t.skills.stateMissing);
    else if (s.shadowed_by != null) out.push(t.skills.stateHidden(byId.get(s.shadowed_by) ? where(byId.get(s.shadowed_by)!) : ""));
    else out.push(s.disabled ? t.skills.stateOff : t.skills.stateOn);
    if (s.state === "stale") out.push(t.skills.stateStale);
    if (s.locked) out.push(t.skills.stateLocked);
    for (const id of s.overridden_by) { const o = byId.get(id); if (o) out.push(t.skills.stateOverridden(where(o))); }
    return out.join(" / ");
  };
  const act = (f: () => Promise<unknown>) => attempt(async () => { await f(); skills.reload(); }, ui.error);
  const undo = (e: SkillEvent) => attempt(async () => {
    const what = `${t.skills.actions[e.action] ?? e.action} ${e.files.join(", ")}`.trim();
    if (!(await ui.ask(e.changed_since ? t.skills.confirmUndoForce(what) : t.skills.confirmUndo(what)))) return;
    await api.skillEventRevert(e.id, e.changed_since);
    skills.reload();
    events.reload();
  }, ui.error);
  const create = () => attempt(async () => {
    await api.skillCreate(form.bot === "" ? null : Number(form.bot), form.name, form.description, form.body);
    setForm({ ...form, name: "", description: "", body: "" });
    skills.reload();
  }, ui.error);

  return (
    <>
      <div className="card">
        <p className="muted small">{t.skills.intro}</p>
        <div className="row">
          <b className="grow">{t.skills.globalFolder}{shown && <span className="muted small"> {shown}</span>}</b>
          <button onClick={() => attempt(async () => setShown(await api.skillsOpenGlobal()), ui.error)}><Icon name="folder" /> {t.skills.openFolder}</button>
          <button className="ghost" onClick={() => skills.reload()}><Icon name="refresh" /> {t.skills.rescan}</button>
        </div>
        <p className="muted small">{t.skills.rescanHint}</p>
      </div>
      <div className="card form">
        <h4>{t.skills.newSkill}</h4>
        <div className="row">
          <label>{t.skills.where}
            <select value={form.bot} onChange={(e) => setForm({ ...form, bot: e.target.value })}>
              <option value="">{t.skills.whereGlobal}</option>
              {bots.data?.map((b) => <option key={b.id} value={b.id}>{t.skills.whereBot(b.name)}</option>)}
            </select>
          </label>
          <label>{t.skills.name}<input placeholder={t.skills.namePlaceholder} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
        </div>
        <label>{t.skills.description}<input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
        <label>{t.skills.body}<textarea rows={6} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} /></label>
        <div className="row"><button disabled={!form.name || !form.description || !form.body.trim()} onClick={create}><Icon name="plus" /> {t.skills.create}</button></div>
      </div>
      <div className="card">
        {skills.error && <div className="error">{skills.error}</div>}
        <Table rows={rows} empty={t.skills.empty} cols={[
          { h: t.skills.colName, f: (s) => <b>{s.name}</b> },
          { h: t.skills.colDescription, f: (s) => <span className="small">{s.description}</span> },
          { h: t.skills.colWhere, f: where },
          { h: t.skills.colReads, num: true, f: (s) => s.read_count },
          { h: t.skills.colLast, f: (s) => (s.last_read_at ? fmtTime(s.last_read_at) : "") },
          { h: t.skills.colState, f: state },
          { h: "", f: (s) => (
            <span className="row">
              {(s.kind === "shared" || s.kind === "bot") && !s.problem && (
                <button className="ghost small" onClick={() => act(() => api.skillSetDisabled(s.id, !s.disabled))}>{s.disabled ? t.skills.turnOn : t.skills.turnOff}</button>
              )}
              {(s.kind === "shared" || s.kind === "bot") && (
                <button className="ghost small" onClick={() => setOpen(open === s.id ? null : s.id)}>{t.skills.history}</button>
              )}
              {s.kind === "bot" && !s.problem && s.missing_at == null && (
                <button className="ghost small" onClick={async () => { if (await ui.ask(t.skills.confirmMove(s.name))) act(() => api.skillMoveToShared(s.id)); }}>{t.skills.moveToGlobal}</button>
              )}
            </span>
          ) },
        ]} />
      </div>
      {open != null && (
        <div className="card">
          <h4>{t.skills.history}: {byId.get(open)?.name}</h4>
          <Table rows={events.data ?? []} empty={t.skills.historyEmpty} cols={[
            { h: "", f: (e) => fmtTime(e.ts) },
            { h: "", f: (e) => `${t.skills.actions[e.action] ?? e.action} (${t.skills.actors[e.actor] ?? e.actor})` },
            { h: "", f: (e) => <span className="small">{e.summary}</span> },
            { h: "", f: (e) => (e.action === "created" || e.action === "patched" || e.action === "reverted")
              ? (e.revertable ? <button className="ghost small" onClick={() => undo(e)}>{t.skills.undo}</button> : <span className="muted small">{t.skills.notKept}</span>)
              : null },
          ]} />
        </div>
      )}
    </>
  );
}
