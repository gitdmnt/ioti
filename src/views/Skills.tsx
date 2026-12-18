import { useState } from "react";
import { api, type CurationReport, type SkillEntry } from "../api";
import { Icon, Table, useUi } from "../components";
import { t } from "../i18n";
import { attempt, fmtDate, fmtInt, fmtTime, formatAggregateCost, useAsync } from "../util";
import { CommitInput, useAutoSave, whole } from "../fields";

const TABS = ["list", "settings"] as const;
type Tab = (typeof TABS)[number];

/** Settings > skills (design-skills 10.1): the list and the settings. */
export function SkillsSettings() {
  const [tab, setTab] = useState<Tab>("list");
  return (
    <>
      <div className="tabs" role="tablist">
        {TABS.map((k) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{t.skills.tabs[k]}</button>)}
      </div>
      {tab === "list" && <SkillsList />}
      {tab === "settings" && <SkillsOptions />}
    </>
  );
}

/** The user's own skills (global, a bot's, external): the ones 8.4 makes stand out before they are put away. */
const isUsers = (s: SkillEntry) => s.kind === "shared" || s.kind === "bot" || s.kind === "external";

/** Every skill under who sees it (global, each bot, each project, external, bundled). An opened row has the user's
 * switches (on, pinned, locked), opening its folder, moving a bot's skill to the global folder, renaming, and its SKILL.md and
 * files. */
function SkillsList() {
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
    s.kind === "shared" ? t.skills.scopeGlobal : s.kind === "external" ? t.skills.scopeExternal : s.kind === "bundled" ? t.skills.scopeBundled
    : s.scope_kind === "bot" ? t.skills.scopeBot(botName(s.scope_id)) : s.scope_kind === "project" ? t.skills.scopeRepo(s.scope_id) : t.skills.scopeGlobal;
  const state = (s: SkillEntry) => {
    const out: string[] = [];
    if (s.problem) out.push(t.skills.stateProblem(s.problem));
    else if (s.missing_at != null) out.push(t.skills.stateMissing);
    else if (s.shadowed_by != null) out.push(t.skills.stateHidden(byId.get(s.shadowed_by) ? where(byId.get(s.shadowed_by)!) : ""));
    else out.push(s.disabled ? t.skills.stateOff : t.skills.stateOn);
    if (s.pinned) out.push(t.skills.statePinned);
    if (s.locked) out.push(t.skills.stateLocked);
    if (s.patch_count > 0 && s.updated_at != null) out.push(t.skills.statePatched(s.patch_count, fmtDate(s.updated_at)));
    for (const id of s.overridden_by) { const o = byId.get(id); if (o) out.push(t.skills.stateOverridden(where(o))); }
    return <>{out.join(" / ")}{s.state === "stale" && <> / {stale(s)}</>}</>;
  };
  // 8.4: a repository skill is only "unused"; the user's skills (external ones too) that will be or would be put away
  // stand out; the rest stay grey.
  const left = (s: SkillEntry) => Math.max(0, (curation.data?.archive_days ?? 0) - (s.idle_days ?? 0));
  const stale = (s: SkillEntry) => {
    if (s.kind === "repo" || s.kind === "bundled") return <span className="muted">{t.skills.staleRepo}</span>;
    if (s.kind === "external") return <b className="attention">{t.skills.staleExternal}</b>;
    if (s.locked || s.disabled || s.pinned) return <span className="muted">{t.skills.staleKept}</span>;
    return <b className="attention">{t.skills.staleLeft(left(s))}</b>;
  };
  // Headings by who sees the skill (10.1): global, each bot, each project, external, bundled.
  const groups: { key: string; title: string; rows: SkillEntry[] }[] = [];
  const group = (key: string, title: string, s: SkillEntry) => {
    const g = groups.find((x) => x.key === key) ?? groups[groups.push({ key, title, rows: [] }) - 1];
    g.rows.push(s);
  };
  const order = (s: SkillEntry) => (s.kind === "shared" ? 0 : s.kind === "bundled" ? 4 : s.kind === "external" ? 3 : s.scope_kind === "bot" ? 1 : 2);
  for (const s of [...rows].sort((a, b) => order(a) - order(b) || (a.scope_id ?? 0) - (b.scope_id ?? 0))) {
    if (s.kind === "shared") group("shared", t.skills.scopeGlobal, s);
    else if (s.kind === "external") group("external", t.skills.scopeExternal, s);
    else if (s.kind === "bundled") group("bundled", t.skills.scopeBundled, s);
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
    if (await ui.ask(t.skills.confirmMove(s.name))) act(() => api.skillMoveToShared(s.id));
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
        {s.kind === "bot" && !s.problem && s.missing_at == null && (
          <button className="ghost small" onClick={() => toMove(s)}>{t.skills.moveToGlobal}</button>
        )}
      </div>
      <div className="row">
        {!s.problem && <label className="check"><input type="checkbox" checked={!s.disabled} onChange={() => act(() => api.skillSetDisabled(s.id, !s.disabled))} /> {t.skills.switchOn}</label>}
        <label className="check" title={t.skills.switchPinnedHint}><input type="checkbox" checked={s.pinned} onChange={() => act(() => api.skillSetPinned(s.id, !s.pinned))} /> {t.skills.switchPinned}</label>
        <label className="check" title={t.skills.switchLockedHint}><input type="checkbox" checked={s.locked} onChange={() => act(() => api.skillSetLocked(s.id, !s.locked))} /> {t.skills.switchLocked}</label>
      </div>
      <p className="muted small mono">{s.dir}</p>
      {s.kind !== "repo" && s.kind !== "bundled" && !s.problem && s.missing_at == null && s.state !== "archived" && (
        <div className="row">
          <input className="grow mono" aria-label={t.skills.renameTo} placeholder={t.skills.renameTo} value={newName} onChange={(e) => setNewName(e.target.value)} />
          <button className="ghost small" disabled={!newName.trim() || newName.trim() === s.name} onClick={() => rename(s)}>{t.skills.rename}</button>
        </div>
      )}
      {peek.data && <div className="md"><pre className="small">{peek.data.text}</pre></div>}
      {peek.data && peek.data.files.length > 0 && (
        <p className="small"><b>{t.skills.files}</b> <span className="mono">{peek.data.files.join(", ")}</span></p>
      )}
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
            <div className="skill-list">
              {g.rows.map((s) => (
                <div key={s.id} className={`skill-item clickable${s.id === open ? " selected" : ""}`} onClick={() => { setNewName(""); setOpen(open === s.id ? null : s.id); }}>
                  <b className="mono">{s.name}</b>
                  <span className="muted small">{t.skills.reads(s.read_count)}{s.last_read_at ? ` / ${t.skills.lastRead(fmtDate(s.last_read_at))}` : ""}</span>
                  {s.description && <span className="small">{s.description}</span>}
                  <span className="muted small">{state(s)}</span>
                </div>
              ))}
            </div>
          </div>
          {g.rows.some((s) => s.id === open) && panel(byId.get(open!)!)}
        </div>
      ))}
      {archived.length > 0 && (
        <details className="card">
          <summary><b>{t.skills.archivedTitle(archived.length)}</b></summary>
          <div className="skill-list">
            {archived.map((s) => (
              <div key={s.id} className="skill-item">
                <b className="mono" title={s.origin_dir ?? ""}>{s.name}</b>
                <span className="row">
                  <button className="ghost small" onClick={() => act(() => api.skillRestore(s.id))}>{t.skills.restore}</button>
                  <button className="ghost small" onClick={() => purge(s)}>{t.skills.purge}</button>
                </span>
                <span className="muted small">{[
                  where(s),
                  s.archived_at ? `${t.skills.colArchivedAt} ${fmtTime(s.archived_at)}` : "",
                  s.archive_reason ? `${t.skills.colReason} ${t.skills.reasons[s.archive_reason] ?? s.archive_reason}` : "",
                ].filter(Boolean).join(" / ")}</span>
              </div>
            ))}
          </div>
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
        {s && (s.reviews == null
          ? <p className="muted">{t.skills.reviewNone}</p>
          : <p>{t.skills.reviewLine(s.tasks_done, s.reviews, share)}<br />{t.skills.reviewCost(s.cost_usd == null ? t.common.unknownCost : formatAggregateCost(s.cost_usd, (s.cost_known_count ?? 0) + (s.cost_unknown_count ?? 0), s.cost_unknown_count))}</p>)}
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

/** Curation (SK-C1, design-skills 8): the day counts, the last pass and its result, a dry run and "curate now",
 * and putting back what the last pass put away. */
function Curation() {
  const ui = useUi();
  const curation = useAsync(api.skillsCuration, []);
  const [result, setResult] = useState<CurationReport | null>(null);
  const [busy, setBusy] = useState(false);
  const curate = (dryRun: boolean) => attempt(async () => {
    setBusy(true);
    try {
      setResult(await api.skillsCurateNow(dryRun));
      curation.reload();
    } finally { setBusy(false); }
  }, ui.error);
  const days = useAutoSave<{ stale: number; archive: number }>(async ({ stale, archive }) => {
    // The saved days come back either way (a rejected value goes away).
    try { await api.skillsCurationSetDays(stale, archive); } finally { curation.reload(); }
  }, { keep: false });
  const saveDays = (stale: number, archive: number) => {
    curation.setData((c) => c && { ...c, stale_days: stale, archive_days: archive });
    days.stage({ stale, archive });
    void days.flush();
  };
  const restorePass = () => attempt(async () => {
    const failed = await api.skillsRestorePass();
    if (failed.length) ui.error(t.skills.restoreFailed(failed.map((f) => `${f.name} (${f.error})`).join(", ")));
    curation.reload();
  }, ui.error);
  const changeLine = (c: CurationReport["changes"][number]) =>
    c.action === "stale" ? t.skills.changeStale(c.name, c.days) : t.skills.changeArchived(c.name, c.days, c.to ?? "");
  const shownResult = result ?? curation.data?.status.last ?? null;

  return (
    <div className="card form">
      <h4>{t.skills.curationTitle}</h4>
      <p className="muted small">{t.skills.curationIntro}</p>
      {curation.error && <div className="error">{curation.error}</div>}
      {curation.data && (
        <div className="row">
          <label>{t.skills.staleDays}
            <CommitInput type="number" min={1} value={curation.data.stale_days} parse={whole(1)} onCommit={(n) => saveDays(n, curation.data!.archive_days)} />
          </label>
          <label>{t.skills.archiveDays}
            <CommitInput type="number" min={1} value={curation.data.archive_days} parse={whole(1)} onCommit={(n) => saveDays(curation.data!.stale_days, n)} />
          </label>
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

/** What a pass did, or (a dry run) would do, and putting back what the pass put away. */
function CurationResult({ r, line, restore }: { r: CurationReport; line: (c: CurationReport["changes"][number]) => string; restore: () => void }) {
  return (
    <>
      <b>{r.dry_run ? t.skills.dryResult : t.skills.passResult} <span className="muted small">{fmtTime(r.at)}</span></b>
      {r.changes.length + r.failed.length === 0
        ? <p className="muted small">{t.skills.nothingToDo}</p>
        : <ul className="small">
            {r.changes.map((c) => <li key={`c${c.skill_id}${c.action}`}>{line(c)}</li>)}
            {r.failed.map((f, i) => <li key={`f${i}`}>{t.skills.changeFailed(f.name, f.error)}</li>)}
          </ul>}
      {!r.dry_run && r.changes.some((c) => c.action === "archived") && (
        <div className="row"><button className="ghost small" onClick={restore}>{t.skills.restorePass}</button></div>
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
  const now = { ...THRESHOLDS, ...(saved.data ?? {}) };
  const save = (k: ThresholdKey, n: number) => attempt(async () => {
    const next = { ...THRESHOLDS, ...((await api.settingsGet<Partial<typeof THRESHOLDS>>("skill_review_thresholds")) ?? {}), [k]: n };
    await api.settingsSet("skill_review_thresholds", next);
    saved.setData(next);
  }, ui.error);
  return (
    <>
      <b>{t.skills.thresholdsTitle}</b>
      <p className="muted small">{t.skills.thresholdsIntro}</p>
      <div className="row wrap">
        {(Object.keys(THRESHOLDS) as ThresholdKey[]).map((k) => (
          <label key={k}>{t.skills.thresholds[k]}
            <CommitInput type="number" min={1} value={now[k]} parse={whole(1)} onCommit={(n) => save(k, n)} />
          </label>
        ))}
      </div>
    </>
  );
}
