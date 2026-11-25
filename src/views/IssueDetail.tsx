import { useEffect, useState } from "react";
import { api, type Issue } from "../api";
import { Icon, Modal, STATE_ICON, useToast } from "../components";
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
    if (ts?.length && (threadId == null || !ts.some((t) => t.id === threadId))) setThreadId(ts[ts.length - 1].id);
  }, [threads.data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (issue.error) return <div className="page error">{issue.error}</div>;
  const i = issue.data;
  if (!i) return <div className="page muted">Loading…</div>;
  const act = (f: () => Promise<unknown>) => attempt(async () => { await f(); issue.reload(); }, toast.error);
  const active = ["queued", "running", "needs_input", "review"].includes(i.state);
  const elapsed = i.started_at ? (i.finished_at ?? Date.now()) - i.started_at : null;

  return (
    <div className="issue-view">
      <header className="view-head">
        <button className="ghost" onClick={() => onBack(i.project_id)}><Icon name="arrow-left" /> Board</button>
        <div className="grow">
          <h2>#{i.id} {i.title}</h2>
          <div className="muted small">
            <span className={`tag state-${i.state}`}><Icon name={STATE_ICON[i.state]} /> {i.state.replace("_", " ")}</span> try {i.attempts}/{i.max_attempts} · {fmtUsd(i.cost_usd)}
            {i.model && ` · ${i.model}`} · {elapsed != null ? fmtMs(elapsed) : "not started"}
            {i.branch && <> · <code>{i.branch}</code></>}
            {i.pr_url && <> · <a className="link" onClick={() => api.openLink(i.pr_url!)}><Icon name="link" /> PR</a></>}
            {i.github_number != null && ` · GitHub #${i.github_number}`}
          </div>
        </div>
        {i.state === "open" && <button onClick={() => act(() => api.issueQueue(i.id))}><Icon name="play" /> Queue</button>}
        {i.state === "review" && <button onClick={() => act(() => api.issueApprove(i.id))}><Icon name="check-circle" /> Approve & merge</button>}
        {(i.state === "failed" || i.state === "cancelled") && <button onClick={() => act(() => api.issueRetry(i.id))}><Icon name="refresh" /> Retry</button>}
        {active && <button className="danger" onClick={() => toast.ask("Cancel this issue?").then((ok) => ok && act(() => api.issueCancel(i.id)))}><Icon name="ban" /> Cancel</button>}
        {i.state === "open" && <button className="ghost" onClick={() => setEditing(true)}><Icon name="pencil" /> Edit</button>}
        {!active && (
          <button className="ghost danger" onClick={() => toast.ask("Delete this issue?").then((ok) => ok && attempt(async () => { await api.issueDelete(i.id); onBack(i.project_id); }, toast.error))}>
            <Icon name="trash" /> Delete
          </button>
        )}
      </header>
      {i.state === "needs_input" && <AnswerBox issue={i} onDone={issue.reload} />}
      <details className="card" open={!i.started_at}>
        <summary>Description</summary>
        <div className="pre">{i.body || <span className="muted">No body.</span>}</div>
        {i.acceptance && (<><h4>Acceptance</h4><div className="pre">{i.acceptance}</div></>)}
        <div className="muted small">
          created {fmtTime(i.created_at)} · started {fmtTime(i.started_at)} · finished {fmtTime(i.finished_at)}
          {i.deps.length > 0 && ` · depends on ${i.deps.map((d) => `#${d}`).join(", ")}`}
          {i.labels.length > 0 && ` · labels ${i.labels.join(", ")}`}
        </div>
      </details>
      <div className="tabs pad-x" role="tablist">
        {([["log", "list"], ["diff", "code-compare"], ["comments", "comments"]] as [Tab, string][]).map(([t, icon]) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}><Icon name={icon} /> {t}</button>
        ))}
        {tab === "log" && threads.data && threads.data.length > 0 && (
          <select value={threadId ?? ""} onChange={(e) => setThreadId(+e.target.value)}>
            {threads.data.map((t, n) => <option key={t.id} value={t.id}>{t.kind} #{n + 1} · {fmtTime(t.created_at)}</option>)}
          </select>
        )}
      </div>
      {tab === "log" && (threadId != null ? <div className="chat"><ThreadLog threadId={threadId} /></div> : <p className="muted pad">No worker run yet.</p>)}
      {tab === "diff" && <DiffView issue={i} />}
      {tab === "comments" && <Comments issueId={i.id} />}
      {editing && (
        <Modal title={`Edit #${i.id}`} onClose={() => setEditing(false)} wide>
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
      <b>The agent is waiting for your answer.</b> <span className="muted small">(see the latest question in the log or comments)</span>
      <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
      <div className="row end"><button type="submit" disabled={!text.trim()}><Icon name="paper-plane" /> Answer & resume</button></div>
    </form>
  );
}

function DiffView({ issue }: { issue: Issue }) {
  const diff = useAsync(() => (issue.branch ? api.issueDiff(issue.id) : Promise.resolve("")), [issue.id, issue.state]);
  if (!issue.branch) return <p className="muted pad">No branch yet.</p>;
  if (diff.error) return <div className="error pad">{diff.error}</div>;
  if (diff.data == null) return <p className="muted pad">Loading diff…</p>;
  if (!diff.data.trim()) return <p className="muted pad">No changes against the default branch.</p>;
  const files = diff.data.split("\n").filter((l) => l.startsWith("diff --git")).length;
  return (
    <div className="diff">
      <div className="muted small pad-x">{files} files changed · <button className="ghost small" onClick={diff.reload}><Icon name="refresh" /> refresh</button></div>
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
          <div className="muted small">{c.author} · {fmtTime(c.created_at)}</div>
          <div className="pre">{c.body}</div>
        </div>
      ))}
      {list.data?.length === 0 && <p className="muted">No comments.</p>}
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          attempt(async () => { await api.issueAddComment(issueId, text); setText(""); list.reload(); }, toast.error);
        }}
      >
        <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="Add a comment…" />
        <div className="row end"><button type="submit" disabled={!text.trim()}><Icon name="comment-alt" /> Comment</button></div>
      </form>
    </div>
  );
}
