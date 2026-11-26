import { useState } from "react";
import { api, type CurationReport, type SkillEntry, type SkillEvent } from "../api";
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
  const curation = useAsync(api.skillsCuration, []);
  const [days, setDays] = useState<{ stale: string; archive: string } | null>(null);
  const [result, setResult] = useState<CurationReport | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = (skills.data ?? []).filter((s) => s.state !== "archived");
  const archived = (skills.data ?? []).filter((s) => s.state === "archived");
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
    if (s.locked) out.push(t.skills.stateLocked);
    for (const id of s.overridden_by) { const o = byId.get(id); if (o) out.push(t.skills.stateOverridden(where(o))); }
    return <>{out.join(" / ")}{s.state === "stale" && <> / {stale(s)}</>}</>;
  };
  // 8.4: the user's skills (external ones too) that will be or would be put away stand out; the rest stay grey.
  const stale = (s: SkillEntry) => {
    const left = Math.max(0, (curation.data?.archive_days ?? 0) - (s.idle_days ?? 0));
    if (s.kind === "repo") return <span className="muted">{t.skills.staleRepo}</span>;
    if (s.kind === "external") return <b className="attention">{t.skills.staleExternal}</b>;
    if (s.locked || s.disabled || s.pinned) return <span className="muted">{t.skills.staleKept}</span>;
    if (s.kind === "managed") return <span className="muted">{t.skills.staleLeft(left)}</span>;
    return <b className="attention">{t.skills.staleLeft(left)}</b>;
  };
  const curate = (dryRun: boolean) => attempt(async () => {
    setBusy(true);
    try {
      setResult(await api.skillsCurateNow(dryRun));
      skills.reload();
      curation.reload();
    } finally { setBusy(false); }
  }, ui.error);
  const saveDays = () => attempt(async () => {
    if (!days) return;
    await api.skillsCurationSetDays(Number(days.stale), Number(days.archive));
    setDays(null);
    curation.reload();
    skills.reload();
  }, ui.error);
  const restorePass = (groupId: string) => attempt(async () => {
    const failed = await api.skillsRestorePass(groupId);
    skills.reload();
    if (failed.length) ui.error(t.skills.restoreFailed(failed.map((f) => `${f.name} (${f.error})`).join(", ")));
  }, ui.error);
  const changeLine = (c: CurationReport["changes"][number]) =>
    c.action === "stale" ? t.skills.changeStale(c.name, c.days)
    : c.reason === "project_removed" ? t.skills.changeProjectRemoved(c.name, c.to ?? "")
    : t.skills.changeArchived(c.name, c.days, c.to ?? "");
  const shownResult = result ?? curation.data?.status.last ?? null;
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
      {archived.length > 0 && (
        <details className="card">
          <summary><b>{t.skills.archivedTitle(archived.length)}</b></summary>
          <Table rows={archived} cols={[
            { h: t.skills.colName, f: (s) => <b title={s.origin_dir ?? ""}>{s.name}</b> },
            { h: t.skills.colWhere, f: where },
            { h: t.skills.colArchivedAt, f: (s) => (s.archived_at ? fmtTime(s.archived_at) : "") },
            { h: t.skills.colReason, f: (s) => (s.archive_reason ? t.skills.reasons[s.archive_reason] ?? s.archive_reason : "") },
            { h: "", f: (s) => <button className="ghost small" onClick={() => act(() => api.skillRestore(s.id))}>{t.skills.restore}</button> },
          ]} />
        </details>
      )}
      <div className="card form">
        <h4>{t.skills.curationTitle}</h4>
        <p className="muted small">{t.skills.curationIntro}</p>
        {curation.data && (
          <div className="row">
            <label>{t.skills.staleDays}
              <input type="number" min={1} value={days?.stale ?? curation.data.stale_days} onChange={(e) => setDays({ stale: e.target.value, archive: days?.archive ?? String(curation.data!.archive_days) })} />
            </label>
            <label>{t.skills.archiveDays}
              <input type="number" min={1} value={days?.archive ?? curation.data.archive_days} onChange={(e) => setDays({ stale: days?.stale ?? String(curation.data!.stale_days), archive: e.target.value })} />
            </label>
            {days && <button onClick={saveDays}>{t.skills.saveDays}</button>}
          </div>
        )}
        <div className="row">
          <span className="grow muted small">
            {curation.data?.status.last_at ? t.skills.lastPass(fmtTime(curation.data.status.last_at)) : t.skills.neverRan}
            {curation.data?.status.first_at != null && <> / {t.skills.countingFrom(fmtTime(curation.data.status.first_at))}</>}
          </span>
          <button disabled={busy} onClick={() => curate(true)}>{t.skills.dryRun}</button>
          <button className="primary" disabled={busy} onClick={() => curate(false)}>{t.skills.curateNow}</button>
        </div>
        {shownResult && (
          <>
            <b>{shownResult.dry_run ? t.skills.dryResult : t.skills.passResult} <span className="muted small">{fmtTime(shownResult.at)}</span></b>
            {shownResult.changes.length + shownResult.failed.length === 0
              ? <p className="muted small">{t.skills.nothingToDo}</p>
              : <ul className="small">
                  {shownResult.changes.map((c) => <li key={`c${c.skill_id}`}>{changeLine(c)}</li>)}
                  {shownResult.failed.map((f) => <li key={`f${f.skill_id}`}>{t.skills.changeFailed(f.name, f.error)}</li>)}
                </ul>}
            {!shownResult.dry_run && shownResult.changes.some((c) => c.action === "archived") && archived.length > 0 && (
              <div className="row"><button className="ghost small" onClick={() => restorePass(shownResult.group_id)}>{t.skills.restorePass}</button></div>
            )}
          </>
        )}
      </div>
      {open != null && (
        <div className="card">
          <h4>{t.skills.history}: {byId.get(open)?.name}</h4>
          <Table rows={events.data ?? []} empty={t.skills.historyEmpty} cols={[
            { h: "", f: (e) => fmtTime(e.ts) },
            { h: "", f: (e) => `${t.skills.actions[e.action] ?? e.action} (${t.skills.actors[e.actor] ?? e.actor})` },
            { h: "", f: (e) => <span className="small">{e.summary}</span> },
            { h: "", f: (e) => (e.action === "created" || e.action === "patched" || e.action === "reverted" || e.action === "archived")
              ? (e.revertable ? <button className="ghost small" onClick={() => undo(e)}>{t.skills.undo}</button> : <span className="muted small">{t.skills.notKept}</span>)
              : null },
          ]} />
        </div>
      )}
    </>
  );
}
