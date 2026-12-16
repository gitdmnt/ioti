// The team of a task (`src-tauri/src/tasks/team.rs`): the members its sub-agent called, each folded under its name,
// with what the sub-agent sent it and its replies.
import type { TeamExchange, TeamMember } from "../api";
import { Avatar, Icon } from "../components";
import { t } from "../i18n";
import { Md } from "./Transcript";

export function TeamList({ team }: { team: TeamMember[] }) {
  if (team.length === 0) return <p className="muted pad-x">{t.common.noData}</p>;
  return (
    <div className="team">
      {team.map((m) => <Member key={m.thread_id} m={m} />)}
    </div>
  );
}

function Member({ m }: { m: TeamMember }) {
  const running = m.exchanges.some((e) => e.running);
  return (
    <details className="block member" open={running || undefined}>
      <summary>
        <Avatar avatar="" name={m.name} size={18} /> <b>{m.name}</b>
        <span className="tag" title={t.team.startTitle}>{m.start === "fork" ? t.team.fork : t.team.fresh}</span>
        <span className="tag" title={t.task.modelRole}><Icon name="user-gear" /> {m.role}</span>
        <span className="tag" title={t.task.model}>{m.model}</span>
        <span className="muted small">{t.team.exchanges(m.exchanges.length)}</span>
        {running && <span className="spinner" title={t.team.working} />}
      </summary>
      <div className="team-exchanges">
        {m.exchanges.map((e, i) => <Exchange key={i} name={m.name} e={e} />)}
      </div>
    </details>
  );
}

function Exchange({ name, e }: { name: string; e: TeamExchange }) {
  return (
    <>
      <div className="block letter">
        <div className="who"><Avatar avatar="" name={t.team.lead} size={20} /> {t.team.lead} <span className="muted"><Icon name="arrow-right" /> {name}</span></div>
        <Md text={e.text} />
        {e.files.length > 0 && <div className="muted small">{t.team.files} {e.files.map((f, i) => <span key={f}>{i > 0 && "　"}<code>{f}</code></span>)}</div>}
      </div>
      {e.reply != null ? (
        <div className="block letter">
          <div className="who"><Avatar avatar="" name={name} size={20} /> {name}</div>
          <Md text={e.reply} />
        </div>
      ) : e.running ? (
        <div className="muted small"><span className="spinner" /> {t.team.working}</div>
      ) : (
        <div className="muted small">{t.team.noReply}{e.error && <>{t.common.sep}{e.error}</>}</div>
      )}
    </>
  );
}
