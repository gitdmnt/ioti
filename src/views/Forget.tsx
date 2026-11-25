import { useEffect, useState } from "react";
import { api, type Bot, type ForgetJob } from "../api";
import { Icon, useToast } from "../components";
import { t } from "../i18n";
import { attempt, fmtTime, useAsync, useCoreEvent } from "../util";

const STEPS = ["searching", "ready", "applying", "verifying", "done"];

export function ForgetView({ bots, initialBotId }: { bots: Bot[]; initialBotId?: number }) {
  const jobs = useAsync(api.forgetList, []);
  const [selected, setSelected] = useState<number | null>(null);
  const [botId, setBotId] = useState<number | null>(initialBotId ?? null);
  const [target, setTarget] = useState("");
  const toast = useToast();
  useCoreEvent((e) => e.type === "forget_changed" && jobs.reload());
  useEffect(() => {
    if (selected == null && jobs.data?.length) setSelected(jobs.data[0].id);
  }, [jobs.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const job = jobs.data?.find((j) => j.id === selected) ?? null;
  const botName = (id: number | null) => (id == null ? t.forget.allBots : bots.find((b) => b.id === id)?.name ?? t.forget.botN(id));

  return (
    <div className="forget-view">
      <div className="page">
        <h2>{t.forget.title}</h2>
        <p className="muted">
          {t.forget.intro}
        </p>
        <form
          className="card form"
          onSubmit={(e) => {
            e.preventDefault();
            attempt(async () => {
              const id = await api.forgetStart(botId, target.trim());
              setTarget("");
              setSelected(id);
              jobs.reload();
            }, toast.error);
          }}
        >
          <div className="row">
            <label>
              {t.forget.bot}
              <select value={botId ?? ""} onChange={(e) => setBotId(e.target.value ? +e.target.value : null)}>
                <option value="">{t.forget.allBotsOption}</option>
                {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </label>
            <label className="grow">{t.forget.what}<input value={target} onChange={(e) => setTarget(e.target.value)} placeholder={t.forget.whatPlaceholder} /></label>
            <button type="submit" disabled={!target.trim()}><Icon name="search" /> {t.forget.search}</button>
          </div>
        </form>
        {jobs.error && <div className="error">{jobs.error}</div>}
      </div>
      <div className="forget-body">
        <div className="job-list">
          {jobs.data?.map((j) => (
            <div key={j.id} className={`nav-item ${j.id === selected ? "active" : ""}`} onClick={() => setSelected(j.id)}>
              <div className="nav-text">
                <div>#{j.id} {j.target || <span className="muted">{t.forget.targetWiped}</span>}</div>
                <div className="muted small">{botName(j.bot_id)}{t.common.sep}{t.forget.state[j.state] ?? j.state}{t.common.sep}{fmtTime(j.created_at)}</div>
              </div>
            </div>
          ))}
        </div>
        {job ? <JobPanel key={job.id} job={job} onChanged={jobs.reload} /> : <p className="muted pad">{t.forget.noJobs}</p>}
      </div>
    </div>
  );
}

function JobPanel({ job, onChanged }: { job: ForgetJob; onChanged: () => void }) {
  const preview = useAsync(() => (job.state === "ready" ? api.forgetPreview(job.id) : Promise.resolve([])), [job.id, job.state]);
  const toast = useToast();
  const step = STEPS.indexOf(job.state);
  return (
    <div className="job-panel">
      <div className="steps">
        {STEPS.map((s, n) => (
          <span key={s} className={`step ${n < step ? "past" : n === step ? "now" : ""}`}>{t.forget.state[s]}</span>
        ))}
        {(job.state === "failed" || job.state === "discarded") && <span className="step now bad">{t.forget.state[job.state]}</span>}
      </div>
      {(job.state === "searching" || job.state === "applying" || job.state === "verifying") && (
        <p className="muted"><span className="spinner" /> {job.state === "searching" ? t.forget.searching : job.state === "applying" ? t.forget.applying : t.forget.verifying}</p>
      )}
      {job.state === "ready" && (
        <>
          {preview.error && <div className="error">{preview.error}</div>}
          <div className="row">
            <b>{t.forget.proposed(preview.data?.length ?? 0)}</b>
            <div className="spacer" />
            <button className="ghost" onClick={() => attempt(async () => { await api.forgetDiscard(job.id); onChanged(); }, toast.error)}><Icon name="cross-small" /> {t.forget.discard}</button>
            <button
              className="danger"
              disabled={!preview.data?.length}
              onClick={() => toast.ask(t.forget.confirmApply).then((ok) => ok && attempt(async () => { await api.forgetApply(job.id); onChanged(); }, toast.error))}
            >
              <Icon name="trash" /> {t.forget.approve}
            </button>
          </div>
          {preview.data?.map((p, n) => (
            <div key={n} className="card preview-item">
              <div className="muted small">
                <span className={`tag ${p.after == null ? "bad" : ""}`}>{p.op}</span> {p.kind}{p.id != null && ` #${p.id}`}{p.field && `${t.common.sep}${p.field}`}{p.path && `${t.common.sep}${p.path}`}
              </div>
              <div className="muted small">{p.reason}</div>
              <div className="before-after">
                <div className="d-del pre">{p.before}</div>
                <div className="d-add pre">{p.after ?? <i className="muted">{t.forget.deleted}</i>}</div>
              </div>
            </div>
          ))}
        </>
      )}
      {job.audit && (
        <div className="card">
          <h4>{t.forget.residualReport}</h4>
          <div className="kpis">
            <Kpi label={t.forget.memoriesDeleted} v={job.audit.deleted_memories} />
            <Kpi label={t.forget.eventsDeleted} v={job.audit.deleted_events} />
            <Kpi label={t.forget.eventsRewritten} v={job.audit.rewritten_events} />
            <Kpi label={t.forget.otherRewritten} v={job.audit.rewritten_other} />
            <Kpi label={t.forget.residualHits} v={job.audit.residual_hits} bad={job.audit.residual_hits > 0} />
          </div>
          {job.residuals.length === 0 ? (
            <p className="ok"><Icon name="check-circle" /> {t.forget.noResiduals}</p>
          ) : (
            <ul>
              {job.residuals.map((r, n) => <li key={n}>{r.kind}{r.id != null && ` #${r.id}`}{r.path && ` ${r.path}`}</li>)}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function Kpi({ label, v, bad }: { label: string; v: number; bad?: boolean }) {
  return <div className={`kpi ${bad ? "bad" : ""}`}><div className="kpi-v">{v}</div><div className="muted small">{label}</div></div>;
}
