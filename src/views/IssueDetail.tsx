import { useEffect, useState } from "react";
import { api, type Issue } from "../api";
import { Icon, Modal, STATE_ICON, useToast } from "../components";
import { t } from "../i18n";
import { attempt, fmtMs, fmtTime, fmtUsd, useAsync, useCoreEvent } from "../util";
import { ThreadLog } from "./Transcript";
import { IssueEditor } from "./Board";

type Tab = "log" | "diff" | "comments";

export function IssueDetail({ issueId, onBack }: { issueId: number; onBack: (projectId: number) => void }) {
  const issue = useAsync(() => api.issueGet(issueId), [issueId]);
  const threads = useAsync(() => api.issueThreads(issueId), [issueId]);
  const [tab, setTab] = useState<Tab>("log");
  const [threadId, setThreadId] = useState<number | null>(null);
  const [editing, setEditing] = useState(false);
  const toast = useToast();

  useCoreEvent((e) => {
    if (e.type === "issue_changed" && e.issue_id === issueId) {
      issue.reload();
      threads.reload();
    }
  });
  // Follow the newest attempt unless the user picked one.
  useEffect(() => {
    const ts = threads.data;
    if (ts?.length && (threadId == null || !ts.some((th) => th.id === threadId))) setThreadId(ts[ts.length - 1].id);
  }, [threads.data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (issue.error) return <div className="page error">{issue.error}</div>;
  const i = issue.data;
  if (!i) return <div className="page muted">{t.common.loading}</div>;
  const act = (f: () => Promise<unknown>) => attempt(async () => { await f(); issue.reload(); }, toast.error);
  const active = ["queued", "running", "needs_input", "review"].includes(i.state);
  const elapsed = i.started_at ? (i.finished_at ?? Date.now()) - i.started_at : null;

  return (
    <div className="issue-view">
      <header className="view-head">
        <button className="ghost" onClick={() => onBack(i.project_id)}><Icon name="arrow-left" /> {t.issue.board}</button>
        <div className="grow">
          <h2>#{i.id} {i.title}</h2>
          <div className="muted small">
            <span className={`tag state-${i.state}`}><Icon name={STATE_ICON[i.state]} /> {t.issueState[i.state]}</span> {t.board.tries(i.attempts, i.max_attempts)}{t.common.sep}{fmtUsd(i.cost_usd)}
            {i.model && `${t.common.sep}${i.model}`}{t.common.sep}{elapsed != null ? fmtMs(elapsed) : t.issue.notStarted}
            {i.branch && <>{t.common.sep}<code>{i.branch}</code></>}
            {i.pr_url && <>{t.common.sep}<a className="link" onClick={() => api.openLink(i.pr_url!)}><Icon name="link" /> PR</a></>}
            {i.github_number != null && `${t.common.sep}GitHub #${i.github_number}`}
          </div>
        </div>
        {i.state === "open" && <button onClick={() => act(() => api.issueQueue(i.id))}><Icon name="play" /> {t.issue.queue}</button>}
        {i.state === "review" && <button onClick={() => act(() => api.issueApprove(i.id))}><Icon name="check-circle" /> {t.issue.approve}</button>}
        {(i.state === "failed" || i.state === "cancelled") && <button onClick={() => act(() => api.issueRetry(i.id))}><Icon name="refresh" /> {t.issue.retry}</button>}
        {active && <button className="danger" onClick={() => toast.ask(t.issue.confirmCancel).then((ok) => ok && act(() => api.issueCancel(i.id)))}><Icon name="ban" /> {t.issue.cancel}</button>}
        {i.state === "open" && <button className="ghost" onClick={() => setEditing(true)}><Icon name="pencil" /> {t.common.edit}</button>}
        {!active && (
          <button className="ghost danger" onClick={() => toast.ask(t.issue.confirmDelete).then((ok) => ok && attempt(async () => { await api.issueDelete(i.id); onBack(i.project_id); }, toast.error))}>
            <Icon name="trash" /> {t.common.delete}
          </button>
        )}
      </header>
      {i.state === "needs_input" && <AnswerBox issue={i} onDone={issue.reload} />}
      <details className="card" open={!i.started_at}>
        <summary>{t.issue.description}</summary>
        <div className="pre">{i.body || <span className="muted">{t.issue.noBody}</span>}</div>
        {i.acceptance && (<><h4>{t.issue.acceptance}</h4><div className="pre">{i.acceptance}</div></>)}
        <div className="muted small">
          {t.issue.times(fmtTime(i.created_at), fmtTime(i.started_at), fmtTime(i.finished_at))}
          {i.deps.length > 0 && t.issue.dependsOn(i.deps.map((d) => `#${d}`).join(", "))}
          {i.labels.length > 0 && t.issue.labels(i.labels.join(", "))}
        </div>
      </details>
      <div className="tabs pad-x" role="tablist">
        {([["log", "list"], ["diff", "code-compare"], ["comments", "comments"]] as [Tab, string][]).map(([k, icon]) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}><Icon name={icon} /> {t.issue.tabs[k]}</button>
        ))}
        {tab === "log" && threads.data && threads.data.length > 0 && (
          <select value={threadId ?? ""} onChange={(e) => setThreadId(+e.target.value)}>
            {threads.data.map((th, n) => <option key={th.id} value={th.id}>{t.issue.threadKind[th.kind] ?? th.kind} #{n + 1}{t.common.sep}{fmtTime(th.created_at)}</option>)}
          </select>
        )}
      </div>
      {tab === "log" && (threadId != null ? <div className="chat"><ThreadLog threadId={threadId} /></div> : <p className="muted pad">{t.issue.noRun}</p>)}
      {tab === "diff" && <DiffView issue={i} />}
      {tab === "comments" && <Comments issueId={i.id} />}
      {editing && (
        <Modal title={t.issue.editTitle(i.id)} onClose={() => setEditing(false)} wide>
          <IssueEditor projectId={i.project_id} issues={[]} issue={i} onSaved={(n) => { setEditing(false); issue.setData(n); }} />
        </Modal>
      )}
    </div>
  );
}

function AnswerBox({ issue, onDone }: { issue: Issue; onDone: () => void }) {
  const [text, setText] = useState("");
  const toast = useToast();
  return (
    <form
      className="card answer"
      onSubmit={(e) => {
        e.preventDefault();
        attempt(async () => { await api.issueAnswer(issue.id, text); setText(""); onDone(); }, toast.error);
      }}
    >
      <b>{t.issue.waiting}</b> <span className="muted small">{t.issue.waitingHint}</span>
      <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
      <div className="row end"><button type="submit" disabled={!text.trim()}><Icon name="paper-plane" /> {t.issue.answer}</button></div>
    </form>
  );
}

function DiffView({ issue }: { issue: Issue }) {
  const diff = useAsync(() => (issue.branch ? api.issueDiff(issue.id) : Promise.resolve("")), [issue.id, issue.state]);
  if (!issue.branch) return <p className="muted pad">{t.issue.noBranch}</p>;
  if (diff.error) return <div className="error pad">{diff.error}</div>;
  if (diff.data == null) return <p className="muted pad">{t.issue.loadingDiff}</p>;
  if (!diff.data.trim()) return <p className="muted pad">{t.issue.noChanges}</p>;
  const files = diff.data.split("\n").filter((l) => l.startsWith("diff --git")).length;
  return (
    <div className="diff">
      <div className="muted small pad-x">{t.issue.filesChanged(files)}{t.common.sep}<button className="ghost small" onClick={diff.reload}><Icon name="refresh" /> {t.issue.refresh}</button></div>
      <pre>
        {diff.data.split("\n").map((l, n) => (
          <div key={n} className={l.startsWith("+++") || l.startsWith("---") ? "d-file" : l.startsWith("+") ? "d-add" : l.startsWith("-") ? "d-del" : l.startsWith("@@") ? "d-hunk" : l.startsWith("diff ") ? "d-head" : ""}>
            {l || " "}
          </div>
        ))}
      </pre>
    </div>
  );
}

function Comments({ issueId }: { issueId: number }) {
  const list = useAsync(() => api.issueComments(issueId), [issueId]);
  const [text, setText] = useState("");
  const toast = useToast();
  useCoreEvent((e) => e.type === "issue_changed" && e.issue_id === issueId && list.reload());
  return (
    <div className="page">
      {list.error && <div className="error">{list.error}</div>}
      {list.data?.map((c) => (
        <div key={c.id} className={`card comment ${c.author}`}>
          <div className="muted small">{t.issue.author[c.author] ?? c.author}{t.common.sep}{fmtTime(c.created_at)}</div>
          <div className="pre">{c.body}</div>
        </div>
      ))}
      {list.data?.length === 0 && <p className="muted">{t.issue.noComments}</p>}
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          attempt(async () => { await api.issueAddComment(issueId, text); setText(""); list.reload(); }, toast.error);
        }}
      >
        <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder={t.issue.addComment} />
        <div className="row end"><button type="submit" disabled={!text.trim()}><Icon name="comment-alt" /> {t.issue.comment}</button></div>
      </form>
    </div>
  );
}
