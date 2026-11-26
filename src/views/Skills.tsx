import { useState } from "react";
import { api, type CurationReport, type SkillEntry } from "../api";
import { Icon, Table, useUi } from "../components";
import { t } from "../i18n";
import { attempt, fmtDate, fmtInt, fmtTime, fmtUsd, useAsync } from "../util";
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

/** Every skill under who sees it (global, each bot with its managed skills, each project, external). An opened row
 * has the user's switches (on, pinned, locked), Finder, moving to the global folder ("make it mine" for a managed
 * one), its SKILL.md and files, and its history. */
function SkillsList({ onOpenTask }: { onOpenTask?: (taskId: number) => void }) {
  const ui = useUi();
  const skills = useAsync(api.skillsList, []);
  const bots = useAsync(api.botsList, []);
  const projects = useAsync(api.projectsList, []);
  const settings = useAsync(api.skillsSettings, []);
  const curation = useAsync(api.skillsCuration, []);
  const [open, setOpen] = useState<number | null>(null);
  const peek = useAsync(() => (open == null ? Promise.resolve(null) : api.skillPeek(open).catch(() => null)), [open]);
  const [shown, setShown] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [form, setForm] = useState({ bot: "", name: "", description: "", body: "" });
  const all = skills.data ?? [];
  const rows = all.filter((s) => s.state !== "archived");
  const archived = all.filter((s) => s.state === "archived");
  const soon = rows.filter((s) => s.state === "stale" && isUsers(s) && !s.pinned && !s.locked && !s.disabled);
  const byId = new Map(all.map((s) => [s.id, s]));
  const botName = (id: number | null) => bots.data?.find((b) => b.id === id)?.name ?? `#${id}`;
  const projectName = (id: number | null) => projects.data?.find((p) => p.id === id)?.name ?? `#${id}`;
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
    if (s.repo_hash != null) out.push(t.skills.stateRepoCopy);
    if (s.patch_count > 0 && s.updated_at != null) out.push(t.skills.statePatched(s.patch_count, fmtDate(s.updated_at)));
    for (const id of s.overridden_by) { const o = byId.get(id); if (o) out.push(t.skills.stateOverridden(where(o))); }
    return <span className="small cell-wrap">{out.join(" / ")}{s.repo_changed && <> / <b className="attention">{t.skills.stateRepoChanged}</b></>}{s.state === "stale" && <> / {stale(s)}</>}</span>;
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
  // Headings by who sees the skill (10.1): global, each bot (its own and its managed ones), each project, external.
  const groups: { key: string; title: string; rows: SkillEntry[] }[] = [];
  const group = (key: string, title: string, s: SkillEntry) => {
    const g = groups.find((x) => x.key === key) ?? groups[groups.push({ key, title, rows: [] }) - 1];
    g.rows.push(s);
  };
  const order = (s: SkillEntry) => (s.kind === "shared" ? 0 : s.kind === "external" ? 3 : s.scope_kind === "bot" ? 1 : 2);
  for (const s of [...rows].sort((a, b) => order(a) - order(b) || (a.scope_id ?? 0) - (b.scope_id ?? 0))) {
    if (s.kind === "shared") group("shared", t.skills.scopeGlobal, s);
    else if (s.kind === "external") group("external", t.skills.scopeExternal, s);
    else if (s.scope_kind === "bot") group(`bot-${s.scope_id}`, t.skills.groupBot(botName(s.scope_id)), s);
    else group(`project-${s.scope_id}`, t.skills.groupProject(projectName(s.scope_id)), s);
  }
  const reload = () => { skills.reload(); settings.reload(); peek.reload(); };
  const act = (f: () => Promise<unknown>) => attempt(async () => { await f(); reload(); }, ui.error);
  const purge = (s: SkillEntry) => attempt(async () => {
    if (await ui.ask(t.skills.confirmPurge(s.name))) act(() => api.skillPurge(s.id));
  }, ui.error);
  const create = () => attempt(async () => {
    await api.skillCreate(form.bot === "" ? null : Number(form.bot), form.name, form.description, form.body);
    setForm({ ...form, name: "", description: "", body: "" });
    reload();
  }, ui.error);
  const toMove = async (s: SkillEntry) => {
    if (await ui.ask(s.kind === "managed" ? t.skills.confirmMakeMine(s.name) : t.skills.confirmMove(s.name))) act(() => api.skillMoveToShared(s.id));
  };
  const rename = (s: SkillEntry) => attempt(async () => {
    await api.skillRename(s.id, newName.trim());
    setNewName("");
    reload();
  }, ui.error);
  const cfg = settings.data;

  const panel = (s: SkillEntry) => (
    <div className="card">
      <div className="row">
        <h4 className="grow">{s.name}</h4>
        <button className="ghost small" onClick={() => attempt(() => api.skillOpen(s.id), ui.error)}><Icon name="folder" /> {t.skills.openFolder}</button>
        {s.repo_hash != null && s.missing_at == null && (
          <button className="ghost small" onClick={() => act(() => api.skillCopyDrop(s.id))}>{t.skills.dropRepoCopy}</button>
        )}
        {(s.kind === "bot" || s.kind === "managed") && s.repo_hash == null && !s.problem && s.missing_at == null && (
          <button className="ghost small" onClick={() => toMove(s)}>{s.kind === "managed" ? t.skills.makeMine : t.skills.moveToGlobal}</button>
        )}
      </div>
      <div className="row">
        {!s.problem && <label className="check"><input type="checkbox" checked={!s.disabled} onChange={() => act(() => api.skillSetDisabled(s.id, !s.disabled))} /> {t.skills.switchOn}</label>}
        <label className="check" title={t.skills.switchPinnedHint}><input type="checkbox" checked={s.pinned} onChange={() => act(() => api.skillSetPinned(s.id, !s.pinned))} /> {t.skills.switchPinned}</label>
        <label className="check" title={t.skills.switchLockedHint}><input type="checkbox" checked={s.locked} onChange={() => act(() => api.skillSetLocked(s.id, !s.locked))} /> {t.skills.switchLocked}</label>
      </div>
      <p className="muted small mono">{s.dir}</p>
      {s.kind !== "repo" && s.repo_hash == null && !s.problem && s.missing_at == null && s.state !== "archived" && (
        <div className="row">
          <input className="grow mono" aria-label={t.skills.renameTo} placeholder={t.skills.renameTo} value={newName} onChange={(e) => setNewName(e.target.value)} />
          <button className="ghost small" disabled={!newName.trim() || newName.trim() === s.name} onClick={() => rename(s)}>{t.skills.rename}</button>
        </div>
      )}
      {peek.data && peek.data.aliases.length > 0 && (
        <p className="small"><b>{t.skills.oldNames}</b>{" "}
          {peek.data.aliases.map((a) => (
            <span key={a} className="mono">{a}<button className="ghost small" aria-label={t.skills.forgetOldName(a)} title={t.skills.forgetOldName(a)} onClick={() => act(() => api.skillAliasRemove(s.id, a))}><Icon name="cross-small" /></button> </span>
          ))}
        </p>
      )}
      {peek.data && <div className="md"><pre className="small">{peek.data.text}</pre></div>}
      {peek.data && peek.data.files.length > 0 && (
        <p className="small"><b>{t.skills.files}</b> <span className="mono">{peek.data.files.join(", ")}</span></p>
      )}
      <h4>{t.skills.history}</h4>
      <SkillsHistory key={s.id} skillId={s.id} onChanged={reload} onOpenTask={onOpenTask} />
    </div>
  );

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
          <button className="ghost" onClick={reload}><Icon name="refresh" /> {t.skills.rescan}</button>
        </div>
        <p className="muted small">{t.skills.rescanHint}</p>
        {cfg && cfg.sizes.length > 0 && (
          <p className="small"><b>{t.skills.promptSizes}</b>{" "}
            {cfg.sizes.map((z) => t.skills.promptSize(botName(z.bot_id), fmtInt(z.chars), Math.round((z.chars / cfg.list_budget) * 100))).join(t.skills.listSep)}
          </p>
        )}
      </div>
      {skills.error && <div className="error">{skills.error}</div>}
      {groups.length === 0 && <div className="card"><p className="muted">{t.skills.empty}</p></div>}
      {groups.map((g) => (
        <div key={g.key}>
          <div className="card">
            <h4>{g.title}</h4>
            <Table rows={g.rows} onRow={(s) => { setNewName(""); setOpen(open === s.id ? null : s.id); }} rowClass={(s) => (s.id === open ? "selected" : "")} cols={[
              { h: t.skills.colName, mono: true, f: (s) => <><b>{s.name}</b>{s.kind === "managed" && <span className="muted small"> {t.skills.managedTag}</span>}</> },
              { h: t.skills.colDescription, f: (s) => <span className="small cell-wrap">{s.description}</span> },
              { h: t.skills.colReads, num: true, f: (s) => s.read_count },
              { h: t.skills.colLast, mono: true, f: (s) => (s.last_read_at ? fmtDate(s.last_read_at) : "") },
              { h: t.skills.colState, f: state },
            ]} />
          </div>
          {g.rows.some((s) => s.id === open) && panel(byId.get(open!)!)}
        </div>
      ))}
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
    </>
  );
}

/** The external folders read (10.1), each on or off, and whether a newly found external skill starts locked. */
function ExternalDirs() {
  const ui = useUi();
  const settings = useAsync(api.skillsSettings, []);
  const cfg = settings.data;
  const act = (f: () => Promise<unknown>) => attempt(async () => { await f(); settings.reload(); }, ui.error);
  return (
    <div className="card">
      <h4>{t.skills.externalDirs}</h4>
      {settings.error && <div className="error">{settings.error}</div>}
      {cfg?.external.map((d) => (
        <label key={d.path} className="check">
          <input type="checkbox" checked={d.on} onChange={() => act(() => api.skillsSetExternal(d.path, !d.on))} />
          <span className="mono">{d.path}</span>{!d.exists && <span className="muted small">{t.skills.externalMissing}</span>}
        </label>
      ))}
      {cfg && (
        <label className="check">
          <input type="checkbox" checked={cfg.lock_new_external} onChange={() => act(() => api.skillsSetLockNewExternal(!cfg.lock_new_external))} /> {t.skills.lockNewExternal}
        </label>
      )}
    </div>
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
      <ExternalDirs />
      <Curation />
      <div className="card form">
        <h4>{t.skills.reviewTitle}</h4>
        {stats.error && <div className="error">{stats.error}</div>}
        {s && (s.reviews == null || s.cost_usd == null
          ? <p className="muted">{t.skills.reviewNone}</p>
          : <p>{t.skills.reviewLine(s.tasks_done, s.reviews, share)}<br />{t.skills.reviewCost(fmtUsd(s.cost_usd))}</p>)}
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

/** Curation (SK-C1 and SK-C2, design-skills 8): the day counts, whether alike skills are merged, the last pass and
 * its result, a dry run and "curate now", and putting back what a pass did. */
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
  const restorePass = (groupId: string, merged: boolean) => attempt(async () => {
    // A pass that merged also wrote skills: the history's undo of the whole round puts those back too.
    if (merged) await api.skillGroupRevert(groupId, false);
    else {
      const failed = await api.skillsRestorePass(groupId);
      if (failed.length) ui.error(t.skills.restoreFailed(failed.map((f) => `${f.name} (${f.error})`).join(", ")));
    }
    curation.reload();
  }, ui.error);
  const setMerge = (on: boolean) => attempt(async () => { await api.settingsSet("skills_merge", on); curation.reload(); }, ui.error);
  const changeLine = (c: CurationReport["changes"][number]) =>
    c.action === "stale" ? t.skills.changeStale(c.name, c.days)
    : c.action === "merged" ? t.skills.changeMerged(c.name, c.into ?? "", c.to ?? "")
    : c.action === "rewritten" ? t.skills.changeRewritten(c.name)
    : c.action === "created" ? t.skills.changeCreated(c.name)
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
          <span className="grow" />
          <span className="tabs" role="tablist" aria-label={t.skills.mergeLabel}>
            <button role="tab" aria-selected={curation.data.merge} onClick={() => setMerge(true)}>{t.skills.mergeOn}</button>
            <button role="tab" aria-selected={!curation.data.merge} onClick={() => setMerge(false)}>{t.skills.mergeOff}</button>
          </span>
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
      {shownResult && <CurationResult r={shownResult} line={changeLine} restore={restorePass} />}
    </div>
  );
}

/** What a pass did, or (a dry run) would do: the changes, the skills alike enough to be asked about (the dry run asks
 * no model, so it stops at these), and putting the pass back. */
function CurationResult({ r, line, restore }: { r: CurationReport; line: (c: CurationReport["changes"][number]) => string; restore: (groupId: string, merged: boolean) => void }) {
  const candidates = r.dry_run ? r.candidates ?? [] : [];
  const merged = r.changes.some((c) => c.action === "merged" || c.action === "rewritten" || c.action === "created");
  return (
    <>
      <b>{r.dry_run ? t.skills.dryResult : t.skills.passResult} <span className="muted small">{fmtTime(r.at)}</span></b>
      {r.changes.length + r.failed.length + candidates.length === 0 && !r.merge_error
        ? <p className="muted small">{t.skills.nothingToDo}</p>
        : <ul className="small">
            {r.changes.map((c) => <li key={`c${c.skill_id}${c.action}`}>{line(c)}</li>)}
            {candidates.map((c) => <li key={`m${c.skills[0].id}`}>{t.skills.mergeCandidate(c.skills.map((s) => s.name).join(", "), c.reasons.map((x) => t.skills.mergeReasons[x] ?? x).join(", "))}</li>)}
            {r.failed.map((f, i) => <li key={`f${i}`}>{t.skills.changeFailed(f.name, f.error)}</li>)}
            {r.merge_error && <li>{t.skills.mergeFailed(r.merge_error)}</li>}
          </ul>}
      {!r.dry_run && (merged || r.changes.some((c) => c.action === "archived")) && (
        <div className="row"><button className="ghost small" onClick={() => restore(r.group_id, merged)}>{merged ? t.skills.undoRound : t.skills.restorePass}</button></div>
      )}
    </>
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
