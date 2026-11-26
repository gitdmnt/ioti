import { Fragment, useEffect, useState } from "react";
import { api, type SkillEvent, type SkillFileDiff } from "../api";
import { DiffLines, useUi } from "../components";
import { t } from "../i18n";
import { attempt, fmtTime, useAsync } from "../util";

/** Settings > skills > history (design-skills 10.1): every change to a skill, newest first. The only place automatic
 * changes are told (K11). A line not opened yet is marked; opening it shows the diff and "undo this change". A curator
 * pass is one block with its own undo. `skillId` narrows it to one skill (the list's row). */
export function SkillsHistory({ skillId, onChanged, onOpenTask }: {
  skillId?: number;
  /** Something was undone (the list reloads). */
  onChanged?: () => void;
  onOpenTask?: (taskId: number) => void;
}) {
  const ui = useUi();
  const feed = useAsync(() => api.skillsHistory(skillId ?? null), [skillId]);
  const [open, setOpen] = useState<number | null>(null);
  const rows = feed.data ?? [];
  const done = () => { feed.reload(); onChanged?.(); };
  const seen = (id: number) => feed.setData((es) => es && es.map((e) => (e.id === id ? { ...e, unread: false } : e)));

  const undoRound = (group: string, lines: SkillEvent[]) => attempt(async () => {
    const changed = [...new Set(lines.filter((e) => e.changed_since).map((e) => e.name))];
    if (changed.length && !(await ui.ask(t.skills.confirmRound(changed.join(", "))))) return;
    await api.skillGroupRevert(group, changed.length > 0);
    done();
  }, ui.error);

  // A curator pass (one group) is shown as one block under its own header line.
  const rounds = new Map<string, SkillEvent[]>();
  for (const e of rows) if (e.actor === "curator" && e.group_id) rounds.set(e.group_id, [...(rounds.get(e.group_id) ?? []), e]);
  const cols = 7;

  return (
    <div className="card">
      {!skillId && <p className="muted small">{t.skills.historyAll}</p>}
      {feed.error && <div className="error">{feed.error}</div>}
      <div className="table-wrap">
        <table className="skill-history">
          <thead>
            <tr>
              <th>{t.skills.colWhen}</th><th>{t.skills.colWhat}</th><th>{t.skills.colSkill}</th><th>{t.skills.colSource}</th>
              <th>{t.skills.colWho}</th><th>{t.skills.colTask}</th><th>{t.skills.colSummary}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e, i) => {
              const round = e.actor === "curator" && e.group_id ? rounds.get(e.group_id)! : null;
              const first = round && rows[i - 1]?.group_id !== e.group_id;
              return (
                <Fragment key={e.id}>
                  {first && (
                    <tr className="round">
                      <td colSpan={cols}>
                        <span className="row">
                          <b className="grow">{t.skills.round(fmtTime(round[round.length - 1].ts), round.length)}</b>
                          {round.some((x) => x.revertable) && <button className="small" onClick={() => undoRound(e.group_id!, round)}>{t.skills.undoRound}</button>}
                        </span>
                      </td>
                    </tr>
                  )}
                  <tr className={`clickable${open === e.id ? " open" : ""}`} onClick={() => setOpen(open === e.id ? null : e.id)}>
                    <td className="mono nowrap">{fmtTime(e.ts)}</td>
                    <td className="nowrap"><span className={e.unread ? "attention" : ""}>{t.skills.actions[e.action] ?? e.action}</span></td>
                    <td><b>{e.name}</b>{e.name_now && <span className="muted small"> {t.skills.renamedTo(e.name_now)}</span>}</td>
                    <td className="nowrap">{t.skills.sources[e.kind] ?? e.kind}</td>
                    <td className="nowrap">{t.skills.actors[e.actor] ?? e.actor}</td>
                    <td>{e.task_id != null && <a className="link" onClick={(ev) => { ev.stopPropagation(); onOpenTask?.(e.task_id!); }}>#{e.task_id}</a>}</td>
                    <td className="small">{e.summary}</td>
                  </tr>
                  {open === e.id && (
                    <tr className="detail"><td colSpan={cols}><EventDetail e={e} onSeen={() => seen(e.id)} onDone={done} /></td></tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
        {feed.data && rows.length === 0 && <div className="muted pad">{t.skills.historyNone}</div>}
      </div>
    </div>
  );
}

/** An opened line: the diff of each file it wrote (and, when the file moved on since, the diff to now, which is the
 * confirmation the undo asks for), where a move took the skill, and the undo. */
function EventDetail({ e, onSeen, onDone }: { e: SkillEvent; onSeen: () => void; onDone: () => void }) {
  const ui = useUi();
  const diffs = useAsync(() => (e.files.length ? api.skillEventDiff(e.id) : Promise.resolve([] as SkillFileDiff[])), [e.id]);
  useEffect(() => {
    if (e.unread) api.skillEventOpen(e.id).then(onSeen, () => {});
  }, [e.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const undo = () => attempt(async () => { await api.skillEventRevert(e.id, e.changed_since); onDone(); }, ui.error);
  const changed = diffs.data?.some((d) => d.since) ?? false;

  return (
    <div className="skill-event">
      {diffs.error && <div className="error">{diffs.error}</div>}
      {diffs.data?.map((d) => (
        <Fragment key={d.rel}>
          <b className="mono">{d.rel}</b>
          {d.change ? <div className="diff"><DiffLines text={d.change} /></div> : <p className="muted small">{t.skills.textGone}</p>}
          {d.since && (
            <>
              <b>{t.skills.changedSince}</b>
              <div className="diff"><DiffLines text={d.since} /></div>
            </>
          )}
        </Fragment>
      ))}
      {(e.moved_from || e.kept_in) && (
        <dl className="skill-moves">
          {e.moved_from && <><dt>{t.skills.movedFrom}</dt><dd className="mono">{e.moved_from}</dd></>}
          {e.kept_in && <><dt>{t.skills.keptIn}</dt><dd className="mono">{e.kept_in}</dd></>}
        </dl>
      )}
      {e.action === "renamed" && e.group_id && e.revertable && <p className="muted small">{t.skills.renameGroup}</p>}
      {e.revertable && (
        <div className="row">
          <button className="primary" onClick={undo}>{e.changed_since || changed ? t.skills.undoAnyway : t.skills.undo}</button>
        </div>
      )}
    </div>
  );
}
