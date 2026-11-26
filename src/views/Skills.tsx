import { useState } from "react";
import { api, type CurationReport, type SkillEntry } from "../api";
import { Icon, Table, useUi } from "../components";
import { t } from "../i18n";
import { attempt, fmtTime, fmtUsd, useAsync } from "../util";
import { SkillsHistory } from "./SkillsHistory";

const TABS = ["list", "history", "settings"] as const;
type Tab = (typeof TABS)[number];

/** Settings > skills (design-skills 10.1): the list, the history (the only place automatic changes are told, K11)
 * and the settings. */
export function SkillsSettings({ onOpenTask }: { onOpenTask?: (taskId: number) => void }) {
  const [tab, setTab] = useState<Tab>("list");
  return (
    <>
      <div className="tabs" role="tablist">
        {TABS.map((k) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{t.skills.tabs[k]}</button>)}
      </div>
      {tab === "list" && <SkillsList onOpenTask={onOpenTask} />}
      {tab === "history" && <SkillsHistory onOpenTask={onOpenTask} />}
      {tab === "settings" && <SkillsOptions />}
    </>
  );
}

/** The user's own skills (global, a bot's, external): the ones 8.4 makes stand out before they are put away. */
const isUsers = (s: SkillEntry) => s.kind === "shared" || s.kind === "bot" || s.kind === "external";

/** What every bot can use (global) and what one bot has of its own. */
function SkillsList({ onOpenTask }: { onOpenTask?: (taskId: number) => void }) {
  const ui = useUi();
  const skills = useAsync(api.skillsList, []);
  const bots = useAsync(api.botsList, []);
  const curation = useAsync(api.skillsCuration, []);
  const [open, setOpen] = useState<number | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  const [form, setForm] = useState({ bot: "", name: "", description: "", body: "" });
  const all = skills.data ?? [];
  const rows = all.filter((s) => s.state !== "archived");
  const archived = all.filter((s) => s.state === "archived");
  const soon = rows.filter((s) => s.state === "stale" && isUsers(s) && !s.pinned && !s.locked && !s.disabled);
  const byId = new Map(all.map((s) => [s.id, s]));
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
    if (s.pinned) out.push(t.skills.statePinned);
    if (s.locked) out.push(t.skills.stateLocked);
    for (const id of s.overridden_by) { const o = byId.get(id); if (o) out.push(t.skills.stateOverridden(where(o))); }
    return <>{out.join(" / ")}{s.state === "stale" && <> / {stale(s)}</>}</>;
  };
  // 8.4: a repository skill is only "unused"; the user's skills (external ones too) that will be or would be put away
  // stand out; the rest stay grey.
  const left = (s: SkillEntry) => Math.max(0, (curation.data?.archive_days ?? 0) - (s.idle_days ?? 0));
  const stale = (s: SkillEntry) => {
    if (s.kind === "repo") return <span className="muted">{t.skills.staleRepo}</span>;
    if (s.kind === "external") return <b className="attention">{t.skills.staleExternal}</b>;
    if (s.locked || s.disabled || s.pinned) return <span className="muted">{t.skills.staleKept}</span>;
    if (s.kind === "managed") return <span className="muted">{t.skills.staleLeft(left(s))}</span>;
    return <b className="attention">{t.skills.staleLeft(left(s))}</b>;
  };
  const act = (f: () => Promise<unknown>) => attempt(async () => { await f(); skills.reload(); }, ui.error);
  const purge = (s: SkillEntry) => attempt(async () => {
    if (await ui.ask(t.skills.confirmPurge(s.name))) act(() => api.skillPurge(s.id));
  }, ui.error);
  const create = () => attempt(async () => {
    await api.skillCreate(form.bot === "" ? null : Number(form.bot), form.name, form.description, form.body);
    setForm({ ...form, name: "", description: "", body: "" });
    skills.reload();
  }, ui.error);

  return (
    <>
      {soon.length > 0 && (
        <div className="card skills-band">
          <b>{t.skills.staleBand(soon.length)}</b>
          {soon.map((s) => (
            <div key={s.id} className="row">
              <b className="mono">{s.name}</b>
              <span className="grow muted small">{s.kind === "external" ? t.skills.staleExternalNote : `${where(s)} / ${t.skills.staleLeft(left(s))}`}</span>
              <button className="small" onClick={() => act(() => api.skillSetPinned(s.id, true))}>{t.skills.pin}</button>
              <button className="small" onClick={() => act(() => api.skillSetLocked(s.id, true))}>{t.skills.lock}</button>
            </div>
          ))}
        </div>
      )}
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
              <button className="ghost small" onClick={() => setOpen(open === s.id ? null : s.id)}>{t.skills.history}</button>
              {s.kind === "bot" && !s.problem && s.missing_at == null && (
                <button className="ghost small" onClick={async () => { if (await ui.ask(t.skills.confirmMove(s.name))) act(() => api.skillMoveToShared(s.id)); }}>{t.skills.moveToGlobal}</button>
              )}
            </span>
          ) },
        ]} />
      </div>
      {open != null && (
        <>
          <h4>{t.skills.history}: {byId.get(open)?.name}</h4>
          <SkillsHistory key={open} skillId={open} onChanged={skills.reload} onOpenTask={onOpenTask} />
        </>
      )}
      {archived.length > 0 && (
        <details className="card">
          <summary><b>{t.skills.archivedTitle(archived.length)}</b></summary>
          <Table rows={archived} cols={[
            { h: t.skills.colName, f: (s) => <b title={s.origin_dir ?? ""}>{s.name}</b> },
            { h: t.skills.colWhere, f: where },
            { h: t.skills.colArchivedAt, f: (s) => (s.archived_at ? fmtTime(s.archived_at) : "") },
            { h: t.skills.colReason, f: (s) => (s.archive_reason ? t.skills.reasons[s.archive_reason] ?? s.archive_reason : "") },
            { h: "", f: (s) => (
              <span className="row end">
                <button className="ghost small" onClick={() => act(() => api.skillRestore(s.id))}>{t.skills.restore}</button>
                <button className="ghost small" onClick={() => purge(s)}>{t.skills.purge}</button>
              </span>
            ) },
          ]} />
        </details>
      )}
    </>
  );
}

/** The settings tab: curation (days, last pass, dry run, curate now), how many finished tasks went on to a review and
 * what reviews cost (6.5), and per project whether a review may fix the repository's skills (7.7). */
function SkillsOptions() {
  const ui = useUi();
  const stats = useAsync(api.skillsReviewStats, []);
  const projects = useAsync(api.skillsProjectSwitches, []);
  const s = stats.data;
  const share = s && s.reviews != null && s.tasks_done > 0 ? t.skills.reviewShare(`${Math.round((s.reviews / s.tasks_done) * 100)} %`) : "";
  const setFix = (id: number, on: boolean) => attempt(async () => { await api.skillProjectSetAutofix(id, on); projects.reload(); }, ui.error);

  return (
    <>
      <Curation />
      <div className="card form">
        <h4>{t.skills.reviewTitle}</h4>
        {stats.error && <div className="error">{stats.error}</div>}
        {s && (s.reviews == null || s.cost_usd == null
          ? <p className="muted">{t.skills.reviewNone}</p>
          : <>
              <p>{t.skills.reviewLine(s.tasks_done, s.reviews, share)}<br />{t.skills.reviewCost(fmtUsd(s.cost_usd))}</p>
              <p className="muted small">{t.skills.reviewCounts}</p>
            </>)}
        <Thresholds />
      </div>
      <div className="card">
        <h4>{t.skills.repoTitle}</h4>
        <p className="muted small">{t.skills.repoIntro}</p>
        {projects.error && <div className="error">{projects.error}</div>}
        <Table rows={projects.data ?? []} empty={t.skills.repoNone} cols={[
          { h: t.skills.colProject, f: (p) => <b>{p.name}</b> },
          { h: "", f: (p) => (
            <span className="tabs" role="tablist" aria-label={p.name}>
              <button role="tab" aria-selected={p.repo_autofix} onClick={() => setFix(p.id, true)}>{t.skills.repoFix}</button>
              <button role="tab" aria-selected={!p.repo_autofix} onClick={() => setFix(p.id, false)}>{t.skills.repoRead}</button>
            </span>
          ) },
        ]} />
      </div>
    </>
  );
}

/** Curation (SK-C1, design-skills 8.1 and 8.2): the day counts, the last pass and its result, a dry run and "curate
 * now", and putting back what a pass put away. */
function Curation() {
  const ui = useUi();
  const curation = useAsync(api.skillsCuration, []);
  const [days, setDays] = useState<{ stale: string; archive: string } | null>(null);
  const [result, setResult] = useState<CurationReport | null>(null);
  const [busy, setBusy] = useState(false);
  const curate = (dryRun: boolean) => attempt(async () => {
    setBusy(true);
    try {
      setResult(await api.skillsCurateNow(dryRun));
      curation.reload();
    } finally { setBusy(false); }
  }, ui.error);
  const saveDays = () => attempt(async () => {
    if (!days) return;
    await api.skillsCurationSetDays(Number(days.stale), Number(days.archive));
    setDays(null);
    curation.reload();
  }, ui.error);
  const restorePass = (groupId: string) => attempt(async () => {
    const failed = await api.skillsRestorePass(groupId);
    if (failed.length) ui.error(t.skills.restoreFailed(failed.map((f) => `${f.name} (${f.error})`).join(", ")));
  }, ui.error);
  const changeLine = (c: CurationReport["changes"][number]) =>
    c.action === "stale" ? t.skills.changeStale(c.name, c.days)
    : c.reason === "project_removed" ? t.skills.changeProjectRemoved(c.name, c.to ?? "")
    : t.skills.changeArchived(c.name, c.days, c.to ?? "");
  const shownResult = result ?? curation.data?.status.last ?? null;

  return (
    <div className="card form">
      <h4>{t.skills.curationTitle}</h4>
      <p className="muted small">{t.skills.curationIntro}</p>
      {curation.error && <div className="error">{curation.error}</div>}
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
          {!shownResult.dry_run && shownResult.changes.some((c) => c.action === "archived") && (
            <div className="row"><button className="ghost small" onClick={() => restorePass(shownResult.group_id)}>{t.skills.restorePass}</button></div>
          )}
        </>
      )}
    </div>
  );
}

/** The 6.2 difficulty thresholds (`core_lib::skills::Thresholds`); unset keys take these defaults. */
const THRESHOLDS = { tool_calls: 80, tool_errors: 8, compactions: 1, turns: 3, merge_trouble: 1, user_messages: 1, again_after: 40 };
type ThresholdKey = keyof typeof THRESHOLDS;

/** When a finished task counts as hard (one signal at or over its number) and when a reviewed one goes again. */
function Thresholds() {
  const ui = useUi();
  const saved = useAsync(() => api.settingsGet<Partial<typeof THRESHOLDS>>("skill_review_thresholds"), []);
  const [edit, setEdit] = useState<Partial<Record<ThresholdKey, string>>>({});
  const now = { ...THRESHOLDS, ...(saved.data ?? {}) };
  const save = () => attempt(async () => {
    const next = { ...now };
    for (const [k, v] of Object.entries(edit) as [ThresholdKey, string][]) next[k] = Math.max(1, Math.round(Number(v)) || THRESHOLDS[k]);
    await api.settingsSet("skill_review_thresholds", next);
    setEdit({});
    saved.reload();
  }, ui.error);
  return (
    <>
      <b>{t.skills.thresholdsTitle}</b>
      <p className="muted small">{t.skills.thresholdsIntro}</p>
      <div className="row wrap">
        {(Object.keys(THRESHOLDS) as ThresholdKey[]).map((k) => (
          <label key={k}>{t.skills.thresholds[k]}
            <input type="number" min={1} value={edit[k] ?? now[k]} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} />
          </label>
        ))}
      </div>
      {Object.keys(edit).length > 0 && <div className="row"><button onClick={save}>{t.skills.saveDays}</button></div>}
    </>
  );
}
