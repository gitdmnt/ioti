import { useState } from "react";
import { api, type Bot, type BreakdownBy, type Project, type RequestRow, type StatsFilter, type Totals } from "../api";
import { Bars, Icon, LimitRow, LineChart, QuotaRow, Table, providerLabel, useToast, useUsageLimits } from "../components";
import { Calendar, type OpenTarget } from "./Calendar";
import { attempt, fmtMs, fmtNum, fmtPct, fmtTime, fmtUsd, useAsync, useNow } from "../util";

const RANGES: { label: string; ms: number | null }[] = [
  { label: "24h", ms: 86_400_000 },
  { label: "7d", ms: 7 * 86_400_000 },
  { label: "30d", ms: 30 * 86_400_000 },
  { label: "90d", ms: 90 * 86_400_000 },
  { label: "all", ms: null },
];
const TABS = ["overview", "calendar", "issues", "cache", "context", "tools", "providers", "limits & budgets", "memory", "requests"] as const;
type Tab = (typeof TABS)[number];
export type StatsTab = Tab;

export function StatsView({ bots, projects, onOpen, initialTab }: { bots: Bot[]; projects: Project[]; onOpen?: OpenTarget; initialTab?: Tab }) {
  const [tab, setTab] = useState<Tab>(initialTab ?? "overview");
  const [range, setRange] = useState(1);
  const [f, setF] = useState<StatsFilter>({});
  const toast = useToast();
  const span = RANGES[range].ms;
  // Rounded to the minute so the filter object is stable across renders.
  const from = span ? Math.floor((Date.now() - span) / 60_000) * 60_000 : null;
  const filter: StatsFilter = { ...f, from };
  const key = JSON.stringify(filter);
  const set = (patch: Partial<StatsFilter>) => setF({ ...f, ...patch });
  const exportCsv = (table: "requests" | "tool_calls") =>
    attempt(async () => toast.push({ title: "CSV exported", body: await api.statsExportCsv(table, filter), kind: "info" }), toast.error);

  return (
    <div className="stats-view">
      <header className="view-head wrap">
        <h2>Stats</h2>
        {tab !== "calendar" && <div className="tabs" role="tablist">
          {RANGES.map((r, i) => <button key={r.label} role="tab" aria-selected={range === i} onClick={() => setRange(i)}>{r.label}</button>)}
        </div>}
        <select value={f.project_id ?? ""} onChange={(e) => set({ project_id: e.target.value ? +e.target.value : null })}>
          <option value="">all projects</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select value={f.bot_id ?? ""} onChange={(e) => set({ bot_id: e.target.value ? +e.target.value : null })}>
          <option value="">all bots</option>
          {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
        <select value={f.thread_kind ?? ""} onChange={(e) => set({ thread_kind: e.target.value || null })}>
          <option value="">all kinds</option>
          {["bot", "worker", "review", "forget", "compaction", "memory", "image"].map((k) => <option key={k}>{k}</option>)}
        </select>
        <input className="narrow-ish" placeholder="provider" value={f.provider ?? ""} onChange={(e) => set({ provider: e.target.value || null })} />
        <input className="narrow-ish" placeholder="provider/model" value={f.model ?? ""} onChange={(e) => set({ model: e.target.value || null })} />
        <div className="spacer" />
        <button className="ghost" onClick={() => exportCsv("requests")}><Icon name="download" /> Export requests CSV</button>
        <button className="ghost" onClick={() => exportCsv("tool_calls")}><Icon name="download" /> Export tool calls CSV</button>
      </header>
      <div className="tabs pad-x" role="tablist">
        {TABS.map((t) => <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>{t}</button>)}
      </div>
      <div className="page">
        {tab === "overview" && <Overview filter={filter} fkey={key} span={span} />}
        {tab === "calendar" && <Calendar f={f} onOpen={onOpen} />}
        {tab === "issues" && <Issues filter={filter} fkey={key} />}
        {tab === "cache" && <Cache filter={filter} fkey={key} />}
        {tab === "context" && <Context filter={filter} fkey={key} bots={bots} />}
        {tab === "tools" && <Tools filter={filter} fkey={key} />}
        {tab === "providers" && <Providers filter={filter} fkey={key} />}
        {tab === "limits & budgets" && <LimitsBudgets projects={projects} />}
        {tab === "memory" && <MemoryStatsView filter={filter} fkey={key} />}
        {tab === "requests" && <Requests filter={filter} fkey={key} />}
      </div>
    </div>
  );
}

interface P { filter: StatsFilter; fkey: string }

function Err({ e }: { e: string | null }) {
  return e ? <div className="error">{e}</div> : null;
}

function Kpi({ label, v, sub, bad }: { label: string; v: string; sub?: string; bad?: boolean }) {
  return (
    <div className={`kpi ${bad ? "bad" : ""}`}>
      <div className="kpi-v">{v}</div>
      <div className="muted small">{label}</div>
      {sub && <div className="muted small">{sub}</div>}
    </div>
  );
}

function TotalsKpis({ t }: { t: Totals }) {
  return (
    <div className="kpis">
      <Kpi label="cost" v={fmtUsd(t.cost)} sub={`no-cache ${fmtUsd(t.cost_no_cache)}`} />
      <Kpi label="cache savings" v={fmtUsd(t.cache_savings)} sub={`read rate ${fmtPct(t.cache_read_rate)}`} />
      <Kpi label="requests" v={fmtNum(t.requests)} sub={`${fmtNum(t.premium_equivalent)} premium eq.`} />
      <Kpi label="errors" v={fmtPct(t.error_rate)} sub={`${t.errors} failed`} bad={t.error_rate > 0.05} />
      <Kpi label="tokens in / out" v={`${fmtNum(t.input_tokens)} / ${fmtNum(t.output_tokens)}`} sub={`cache r ${fmtNum(t.cache_read_tokens)} w ${fmtNum(t.cache_write_tokens)}`} />
      <Kpi label="TTFT / duration" v={`${fmtMs(t.avg_ttft_ms)} / ${fmtMs(t.avg_duration_ms)}`} sub={`${t.output_tokens_per_s.toFixed(1)} tok/s`} />
    </div>
  );
}

function Overview({ filter, fkey, span }: P & { span: number | null }) {
  const bucket = span != null && span <= 2 * 86_400_000 ? 3_600_000 : 86_400_000;
  const totals = useAsync(() => api.statsOverview(filter), [fkey]);
  const series = useAsync(() => api.statsTimeSeries(filter, bucket), [fkey, bucket]);
  const [by, setBy] = useState<BreakdownBy>("model");
  const breakdown = useAsync(() => api.statsBreakdown(filter, by), [fkey, by]);
  const s = series.data ?? [];
  return (
    <>
      <Err e={totals.error ?? series.error ?? breakdown.error} />
      {totals.data && <TotalsKpis t={totals.data} />}
      <div className="grid2">
        <div className="card">
          <h4>Cost per {bucket === 3_600_000 ? "hour" : "day"}</h4>
          <LineChart fmt={fmtUsd} series={[
            { name: "cost", points: s.map((p) => ({ x: p.ts, y: p.cost })) },
            { name: "without cache", points: s.map((p) => ({ x: p.ts, y: p.cost_no_cache })) },
          ]} />
        </div>
        <div className="card">
          <h4>Tokens</h4>
          <LineChart series={[
            { name: "input", points: s.map((p) => ({ x: p.ts, y: p.input_tokens })) },
            { name: "output", points: s.map((p) => ({ x: p.ts, y: p.output_tokens })) },
            { name: "cache read", points: s.map((p) => ({ x: p.ts, y: p.cache_read_tokens })) },
          ]} />
        </div>
      </div>
      <div className="card">
        <div className="row">
          <h4>Breakdown by</h4>
          <div className="tabs" role="tablist">
            {(["model", "provider", "project", "bot", "thread_kind"] as BreakdownBy[]).map((b) => (
              <button key={b} role="tab" aria-selected={by === b} onClick={() => setBy(b)}>{b}</button>
            ))}
          </div>
        </div>
        <Table rows={breakdown.data ?? []} cols={[
          { h: by, f: (r) => r.label ?? (r.key || "—") },
          { h: "requests", f: (r) => fmtNum(r.requests), num: true },
          { h: "cost", f: (r) => fmtUsd(r.cost), num: true },
          { h: "savings", f: (r) => fmtUsd(r.cache_savings), num: true },
          { h: "cache read", f: (r) => fmtPct(r.cache_read_rate), num: true },
          { h: "errors", f: (r) => fmtPct(r.error_rate), num: true },
          { h: "in", f: (r) => fmtNum(r.input_tokens), num: true },
          { h: "out", f: (r) => fmtNum(r.output_tokens), num: true },
          { h: "TTFT", f: (r) => fmtMs(r.avg_ttft_ms), num: true },
          { h: "tok/s", f: (r) => r.output_tokens_per_s.toFixed(1), num: true },
        ]} />
      </div>
    </>
  );
}

function Issues({ filter, fkey }: P) {
  const st = useAsync(() => api.statsIssues(filter), [fkey]);
  const lb = useAsync(() => api.statsLeaderboard(filter), [fkey]);
  const s = st.data;
  return (
    <>
      <Err e={st.error ?? lb.error} />
      {s && (
        <div className="kpis">
          <Kpi label="success rate" v={fmtPct(s.success_rate)} sub={`${s.done} done / ${s.failed} failed of ${s.finished}`} />
          <Kpi label="time to done" v={fmtMs(s.avg_time_to_done_ms)} />
          <Kpi label="cost / issue" v={fmtUsd(s.cost_per_issue)} sub={`per merged ${fmtUsd(s.cost_per_merged_issue)}`} />
          <Kpi label="avg attempts" v={s.avg_attempts?.toFixed(2) ?? "—"} />
          <Kpi label="human interventions" v={String(s.needs_input)} sub="needs_input" />
          <Kpi label="review rejections" v={String(s.review_rejections)} />
        </div>
      )}
      <div className="card">
        <h4>Model leaderboard (your issues)</h4>
        <Table rows={lb.data ?? []} cols={[
          { h: "label", f: (r) => (r.label === "*" ? "all" : r.label) },
          { h: "model", f: (r) => r.model },
          { h: "issues", f: (r) => r.issues, num: true },
          { h: "done", f: (r) => r.done, num: true },
          { h: "success", f: (r) => fmtPct(r.success_rate), num: true },
          { h: "avg cost", f: (r) => fmtUsd(r.avg_cost), num: true },
          { h: "avg duration", f: (r) => fmtMs(r.avg_duration_ms), num: true },
        ]} />
      </div>
    </>
  );
}

function Cache({ filter, fkey }: P) {
  const d = useAsync(() => api.statsCache(filter), [fkey]);
  const c = d.data;
  return (
    <>
      <Err e={d.error} />
      {c && (
        <>
          <div className="kpis"><Kpi label="lost to cache misses" v={fmtUsd(c.miss_cost_total)} bad={c.miss_cost_total > 0} /></div>
          <div className="grid2">
            <div className="card">
              <h4>Which prefix section broke the cache</h4>
              <Bars fmt={fmtUsd} data={c.breaks.map((b) => ({ label: b.section, value: b.miss_cost, title: `${b.count} breaks, ${fmtUsd(b.miss_cost)} lost` }))} />
            </div>
            <div className="card">
              <h4>Compaction while cache warm</h4>
              <Table rows={c.compactions} cols={[
                { h: "when", f: (r) => fmtTime(r.ts) },
                { h: "thread", f: (r) => r.thread_id },
                { h: "gap", f: (r) => fmtMs(r.gap_ms), num: true },
                { h: "warm", f: (r) => (r.warm ? <span className="ok"><Icon name="check" /> warm</span> : <span className="error"><Icon name="cross-small" /> cold</span>) },
              ]} />
            </div>
          </div>
          <div className="card">
            <h4>Hit rate per bot epoch</h4>
            <Table rows={c.by_epoch} cols={[
              { h: "bot", f: (r) => r.bot_id ?? "—" },
              { h: "thread", f: (r) => r.thread_id ?? "—" },
              { h: "epoch", f: (r) => r.epoch ?? "—" },
              { h: "requests", f: (r) => r.requests, num: true },
              { h: "cache read", f: (r) => fmtPct(r.cache_read_rate), num: true },
              { h: "miss cost", f: (r) => fmtUsd(r.miss_cost), num: true },
            ]} />
          </div>
        </>
      )}
    </>
  );
}

function Context({ filter, fkey, bots }: P & { bots: Bot[] }) {
  const [threadId, setThreadId] = useState<number | null>(bots[0]?.thread_id ?? null);
  const pts = useAsync(() => (threadId ? api.statsContext(threadId, filter) : Promise.resolve([])), [fkey, threadId]);
  const data = pts.data ?? [];
  const sections = [...new Set(data.flatMap((p) => Object.keys(p.sections)))];
  return (
    <>
      <div className="row">
        <label>Thread
          <select value={threadId ?? ""} onChange={(e) => setThreadId(e.target.value ? +e.target.value : null)}>
            {bots.map((b) => <option key={b.id} value={b.thread_id}>{b.name} (bot thread)</option>)}
          </select>
        </label>
        <label>or thread id<input className="narrow" type="number" onChange={(e) => e.target.value && setThreadId(+e.target.value)} /></label>
      </div>
      <Err e={pts.error} />
      <div className="card">
        <h4>Context window utilization</h4>
        <LineChart fmt={fmtPct} series={[{ name: "utilization", points: data.map((p) => ({ x: p.ts, y: p.utilization })) }]} />
      </div>
      <div className="card">
        <h4>Tokens by section</h4>
        <LineChart series={sections.map((s) => ({ name: s, points: data.map((p) => ({ x: p.ts, y: p.sections[s] ?? 0 })) }))} />
      </div>
      <div className="card">
        <h4>Requests (compactions marked)</h4>
        <Table rows={[...data].reverse()} cols={[
          { h: "when", f: (r) => fmtTime(r.ts) },
          { h: "epoch", f: (r) => r.epoch ?? "—" },
          { h: "prompt", f: (r) => fmtNum(r.prompt_tokens), num: true },
          { h: "window", f: (r) => fmtNum(r.context_window), num: true },
          { h: "used", f: (r) => fmtPct(r.utilization), num: true },
          ...sections.map((s) => ({ h: s, f: (r: (typeof data)[number]) => fmtNum(r.sections[s] ?? 0), num: true })),
          { h: "", f: (r) => (r.compacted ? <span className="tag">compacted</span> : null) },
        ]} />
      </div>
    </>
  );
}

function Tools({ filter, fkey }: P) {
  const t = useAsync(() => api.statsTools(filter), [fkey]);
  return (
    <>
      <Err e={t.error} />
      <Table rows={t.data ?? []} cols={[
        { h: "tool", f: (r) => r.tool },
        { h: "calls", f: (r) => r.calls, num: true },
        { h: "errors", f: (r) => `${r.errors} (${fmtPct(r.error_rate)})`, num: true },
        { h: "p50", f: (r) => fmtMs(r.p50_ms), num: true },
        { h: "p95", f: (r) => fmtMs(r.p95_ms), num: true },
        { h: "avg args", f: (r) => fmtNum(r.avg_args_chars), num: true },
        { h: "avg result", f: (r) => fmtNum(r.avg_result_chars), num: true },
        { h: "max result", f: (r) => fmtNum(r.max_result_chars), num: true },
        { h: "truncated", f: (r) => fmtPct(r.truncation_rate), num: true },
      ]} />
    </>
  );
}

function Providers({ filter, fkey }: P) {
  const h = useAsync(() => api.statsProviderHealth(filter), [fkey]);
  return (
    <>
      <Err e={h.error} />
      <Table rows={h.data ?? []} cols={[
        { h: "provider", f: (r) => r.provider },
        { h: "requests", f: (r) => r.requests, num: true },
        { h: "429", f: (r) => `${r.http_429} (${fmtPct(r.rate_429)})`, num: true },
        { h: "5xx", f: (r) => `${r.http_5xx} (${fmtPct(r.rate_5xx)})`, num: true },
        { h: "auth", f: (r) => r.auth_errors, num: true },
        { h: "network", f: (r) => r.network_errors, num: true },
        { h: "other", f: (r) => r.other_errors, num: true },
        { h: "retries", f: (r) => r.retries, num: true },
        { h: "TTFT", f: (r) => fmtMs(r.avg_ttft_ms), num: true },
        { h: "p50", f: (r) => fmtMs(r.p50_duration_ms), num: true },
        { h: "p95", f: (r) => fmtMs(r.p95_duration_ms), num: true },
      ]} />
    </>
  );
}

function LimitsBudgets({ projects }: { projects: Project[] }) {
  const u = useUsageLimits();
  const b = useAsync(api.statsBudgets, []);
  const now = useNow(1000);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const quotaProviders = [...new Set(u.data?.quota.map((q) => q.provider))];
  return (
    <>
      <Err e={u.error ?? b.error} />
      <div className="card">
        <div className="row">
          <h4>Subscription quota</h4>
          <div className="spacer" />
          <button disabled={busy} onClick={() => { setBusy(true); attempt(async () => { await api.quotaFetch(); u.reload(); }, toast.error).finally(() => setBusy(false)); }}>
            <Icon name="refresh" /> {busy ? "Fetching…" : "Refresh now"}
          </button>
        </div>
        {quotaProviders.map((p) => (
          <div key={p} className="limit-group">
            <b className="ellipsis" title={p}>{providerLabel(p)}</b>
            {u.data!.quota.filter((q) => q.provider === p).map((q) => <QuotaRow key={q.window} q={q} now={now} />)}
          </div>
        ))}
        {quotaProviders.length === 0 && <div className="muted pad">No subscription quota recorded.</div>}
        <p className="muted small">From the usage endpoints (polled) and the headers of every Claude and Codex response. "reset" means the window has reset since the last snapshot.</p>
      </div>
      <div className="card">
        <h4>Rate limits</h4>
        {u.data?.rate_limits.map((s) => (
          <div key={`${s.provider}/${s.model}`} className="limit-group">
            <div className="row">
              <b className="ellipsis" title={`${s.provider}/${s.model}`}>{s.provider}/{s.model}</b>
              <span className="spacer" />
              <span className="muted small">as of {fmtTime(Math.max(...s.windows.map((w) => w.ts)))}</span>
            </div>
            {s.windows.map((w) => <LimitRow key={w.dimension} w={w} now={now} />)}
          </div>
        ))}
        {u.data?.rate_limits.length === 0 && <div className="muted pad">No rate-limit headers recorded yet.</div>}
        <p className="muted small">From the provider's rate-limit headers on the latest response per model. "stale" means the window has reset since.</p>
      </div>
      <div className="card">
        <h4>Budgets</h4>
        <Table rows={b.data ?? []} cols={[
          { h: "scope", f: (r) => (r.project_id != null ? projects.find((p) => p.id === r.project_id)?.name ?? `project ${r.project_id}` : r.scope) },
          { h: "since", f: (r) => fmtTime(r.period_start) },
          { h: "spent", f: (r) => <span className="meter"><span className={r.exceeded ? "bad" : ""} style={{ width: `${Math.min(100, (r.spent_usd / Math.max(r.limit_usd, 1e-9)) * 100)}%` }} /></span> },
          { h: "spent", f: (r) => fmtUsd(r.spent_usd), num: true },
          { h: "limit", f: (r) => fmtUsd(r.limit_usd), num: true },
          { h: "", f: (r) => (r.exceeded ? <span className="tag bad">exceeded</span> : null) },
        ]} />
        <p className="muted small">Daily/monthly limits are set in Settings; project limits in each project's settings.</p>
      </div>
    </>
  );
}

function MemoryStatsView({ filter, fkey }: P) {
  const m = useAsync(() => api.statsMemory(filter), [fkey]);
  const d = m.data;
  return (
    <>
      <Err e={m.error} />
      {d && (
        <>
          <div className="kpis">
            <Kpi label="search hit rate" v={fmtPct(d.search_hit_rate)} />
            <Kpi label="forget runs" v={String(d.forget_runs)} />
          </div>
          <div className="grid2">
            <div className="card"><h4>Memories per layer</h4><Bars data={d.layers.map(([l, n]) => ({ label: l, value: n }))} /></div>
            <div className="card"><h4>Operations</h4><Bars data={d.ops.map((o) => ({ label: `${o.op}${o.layer ? ` · ${o.layer}` : ""}`, value: o.n }))} /></div>
          </div>
        </>
      )}
    </>
  );
}

const PAGE = 100;
function Requests({ filter, fkey }: P) {
  const [offset, setOffset] = useState(0);
  const rows = useAsync(() => api.statsRequests(filter, PAGE, offset), [fkey, offset]);
  const [open, setOpen] = useState<RequestRow | null>(null);
  const detail = useAsync(() => (open ? api.statsRequestDetail(open.id) : Promise.resolve(null)), [open?.id]);
  return (
    <>
      <Err e={rows.error} />
      <Table rows={rows.data ?? []} onRow={setOpen} cols={[
        { h: "when", f: (r) => fmtTime(r.ts) },
        { h: "kind", f: (r) => r.thread_kind },
        { h: "model", f: (r) => `${r.provider}/${r.model}` },
        { h: "stop", f: (r) => (r.error_kind ? <span className="tag bad">{r.error_kind}</span> : r.stop_reason) },
        { h: "in", f: (r) => fmtNum(r.input_tokens), num: true },
        { h: "out", f: (r) => fmtNum(r.output_tokens), num: true },
        { h: "cache r", f: (r) => fmtNum(r.cache_read_tokens), num: true },
        { h: "cost", f: (r) => fmtUsd(r.cost_total), num: true },
        { h: "TTFT", f: (r) => fmtMs(r.ttft_ms), num: true },
        { h: "dur", f: (r) => fmtMs(r.duration_ms), num: true },
        { h: "break", f: (r) => r.cache_break ?? "" },
      ]} />
      <div className="row end">
        <button className="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}><Icon name="arrow-left" /> newer</button>
        <button className="ghost" disabled={(rows.data?.length ?? 0) < PAGE} onClick={() => setOffset(offset + PAGE)}>older <Icon name="arrow-right" /></button>
      </div>
      {open && (
        <div className="drawer">
          <div className="row"><h3>Request #{open.id}</h3><div className="spacer" /><button className="ghost" aria-label="Close" title="Close" onClick={() => setOpen(null)}><Icon name="cross" /></button></div>
          <Err e={detail.error} />
          <dl className="kv">
            {Object.entries(open).filter(([k]) => k !== "sections" && k !== "prefix_hashes").map(([k, v]) => (
              <div key={k}><dt>{k}</dt><dd>{k === "ts" ? fmtTime(v as number) : String(v ?? "—")}</dd></div>
            ))}
          </dl>
          <h4>Context sections (est. tokens)</h4>
          <Bars data={Object.entries(open.sections).map(([k, v]) => ({ label: k, value: v }))} />
          <h4>Prefix hashes</h4>
          <dl className="kv">{Object.entries(open.prefix_hashes).map(([k, v]) => <div key={k}><dt>{k}</dt><dd><code>{v.slice(0, 16)}</code></dd></div>)}</dl>
          <h4>Tool calls</h4>
          <Table rows={detail.data?.[1] ?? []} cols={[
            { h: "tool", f: (r) => r.tool },
            { h: "dur", f: (r) => fmtMs(r.duration_ms), num: true },
            { h: "args", f: (r) => r.args_chars, num: true },
            { h: "result", f: (r) => r.result_chars, num: true },
            { h: "", f: (r) => [r.is_error && "error", r.truncated && "truncated"].filter(Boolean).join(" ") },
          ]} />
        </div>
      )}
    </>
  );
}
