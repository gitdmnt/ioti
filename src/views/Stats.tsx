import { useState } from "react";
import { api, type Bot, type BreakdownBy, type Project, type RequestRow, type StatsFilter, type Totals } from "../api";
import { Bars, Icon, LimitRow, LineChart, QuotaRow, Table, providerLabel, useToast, useUsageLimits } from "../components";
import { Calendar, type OpenTarget } from "./Calendar";
import { t } from "../i18n";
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
    attempt(async () => toast.push({ title: t.stats.csvExported, body: await api.statsExportCsv(table, filter), kind: "info" }), toast.error);

  return (
    <div className="stats-view">
      <header className="view-head wrap">
        <h2>{t.stats.title}</h2>
        {tab !== "calendar" && <div className="tabs" role="tablist">
          {RANGES.map((r, i) => <button key={r.label} role="tab" aria-selected={range === i} onClick={() => setRange(i)}>{t.stats.ranges[r.label] ?? r.label}</button>)}
        </div>}
        <select value={f.project_id ?? ""} onChange={(e) => set({ project_id: e.target.value ? +e.target.value : null })}>
          <option value="">{t.stats.allProjects}</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select value={f.bot_id ?? ""} onChange={(e) => set({ bot_id: e.target.value ? +e.target.value : null })}>
          <option value="">{t.stats.allBots}</option>
          {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
        <select value={f.thread_kind ?? ""} onChange={(e) => set({ thread_kind: e.target.value || null })}>
          <option value="">{t.stats.allKinds}</option>
          {["bot", "worker", "review", "forget", "compaction", "memory", "image"].map((k) => <option key={k} value={k}>{t.stats.threadKind[k]}</option>)}
        </select>
        <input className="narrow-ish" placeholder={t.stats.provider} value={f.provider ?? ""} onChange={(e) => set({ provider: e.target.value || null })} />
        <input className="narrow-ish" placeholder={t.stats.providerModel} value={f.model ?? ""} onChange={(e) => set({ model: e.target.value || null })} />
        <div className="spacer" />
        <button className="ghost" onClick={() => exportCsv("requests")}><Icon name="download" /> {t.stats.exportRequests}</button>
        <button className="ghost" onClick={() => exportCsv("tool_calls")}><Icon name="download" /> {t.stats.exportTools}</button>
      </header>
      <div className="tabs pad-x" role="tablist">
        {TABS.map((k) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{t.stats.tabs[k]}</button>)}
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

function TotalsKpis({ totals: x }: { totals: Totals }) {
  return (
    <div className="kpis">
      <Kpi label={t.stats.cost} v={fmtUsd(x.cost)} sub={t.stats.noCache(fmtUsd(x.cost_no_cache))} />
      <Kpi label={t.stats.cacheSavings} v={fmtUsd(x.cache_savings)} sub={t.stats.readRate(fmtPct(x.cache_read_rate))} />
      <Kpi label={t.stats.requests} v={fmtNum(x.requests)} sub={t.stats.premiumEq(fmtNum(x.premium_equivalent))} />
      <Kpi label={t.stats.errors} v={fmtPct(x.error_rate)} sub={t.stats.failed(x.errors)} bad={x.error_rate > 0.05} />
      <Kpi label={t.stats.tokensInOut} v={`${fmtNum(x.input_tokens)} / ${fmtNum(x.output_tokens)}`} sub={t.stats.cacheRW(fmtNum(x.cache_read_tokens), fmtNum(x.cache_write_tokens))} />
      <Kpi label={t.stats.ttftDuration} v={`${fmtMs(x.avg_ttft_ms)} / ${fmtMs(x.avg_duration_ms)}`} sub={t.stats.tokPerS(fmtNum(x.output_tokens_per_s))} />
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
      {totals.data && <TotalsKpis totals={totals.data} />}
      <div className="grid2">
        <div className="card">
          <h4>{bucket === 3_600_000 ? t.stats.costPerHour : t.stats.costPerDay}</h4>
          <LineChart fmt={fmtUsd} series={[
            { name: t.stats.cost, points: s.map((p) => ({ x: p.ts, y: p.cost })) },
            { name: t.stats.withoutCache, points: s.map((p) => ({ x: p.ts, y: p.cost_no_cache })) },
          ]} />
        </div>
        <div className="card">
          <h4>{t.stats.tokens}</h4>
          <LineChart series={[
            { name: t.stats.input, points: s.map((p) => ({ x: p.ts, y: p.input_tokens })) },
            { name: t.stats.output, points: s.map((p) => ({ x: p.ts, y: p.output_tokens })) },
            { name: t.stats.cacheRead, points: s.map((p) => ({ x: p.ts, y: p.cache_read_tokens })) },
          ]} />
        </div>
      </div>
      <div className="card">
        <div className="row">
          <h4>{t.stats.breakdownBy}</h4>
          <div className="tabs" role="tablist">
            {(["model", "provider", "project", "bot", "thread_kind"] as BreakdownBy[]).map((b) => (
              <button key={b} role="tab" aria-selected={by === b} onClick={() => setBy(b)}>{t.stats.breakdown[b]}</button>
            ))}
          </div>
        </div>
        <Table rows={breakdown.data ?? []} cols={[
          { h: t.stats.breakdown[by], f: (r) => r.label ?? (r.key || "—") },
          { h: t.stats.colRequests, f: (r) => fmtNum(r.requests), num: true },
          { h: t.stats.colCost, f: (r) => fmtUsd(r.cost), num: true },
          { h: t.stats.colSavings, f: (r) => fmtUsd(r.cache_savings), num: true },
          { h: t.stats.colCacheRead, f: (r) => fmtPct(r.cache_read_rate), num: true },
          { h: t.stats.colErrors, f: (r) => fmtPct(r.error_rate), num: true },
          { h: t.stats.colIn, f: (r) => fmtNum(r.input_tokens), num: true },
          { h: t.stats.colOut, f: (r) => fmtNum(r.output_tokens), num: true },
          { h: "TTFT", f: (r) => fmtMs(r.avg_ttft_ms), num: true },
          { h: t.stats.colTokS, f: (r) => fmtNum(r.output_tokens_per_s), num: true },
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
          <Kpi label={t.stats.successRate} v={fmtPct(s.success_rate)} sub={t.stats.doneFailed(s.done, s.failed, s.finished)} />
          <Kpi label={t.stats.timeToDone} v={fmtMs(s.avg_time_to_done_ms)} />
          <Kpi label={t.stats.costPerIssue} v={fmtUsd(s.cost_per_issue)} sub={t.stats.perMerged(fmtUsd(s.cost_per_merged_issue))} />
          <Kpi label={t.stats.avgAttempts} v={fmtNum(s.avg_attempts)} />
          <Kpi label={t.stats.interventions} v={String(s.needs_input)} sub={t.issueState.needs_input} />
          <Kpi label={t.stats.reviewRejections} v={String(s.review_rejections)} />
        </div>
      )}
      <div className="card">
        <h4>{t.stats.leaderboard}</h4>
        <Table rows={lb.data ?? []} cols={[
          { h: t.stats.colLabel, f: (r) => (r.label === "*" ? t.stats.allLabels : r.label) },
          { h: t.stats.colModel, f: (r) => r.model },
          { h: t.stats.colIssues, f: (r) => r.issues, num: true },
          { h: t.stats.colDone, f: (r) => r.done, num: true },
          { h: t.stats.colSuccess, f: (r) => fmtPct(r.success_rate), num: true },
          { h: t.stats.colAvgCost, f: (r) => fmtUsd(r.avg_cost), num: true },
          { h: t.stats.colAvgDuration, f: (r) => fmtMs(r.avg_duration_ms), num: true },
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
          <div className="kpis"><Kpi label={t.stats.lostToMisses} v={fmtUsd(c.miss_cost_total)} bad={c.miss_cost_total > 0} /></div>
          <div className="grid2">
            <div className="card">
              <h4>{t.stats.whichSection}</h4>
              <Bars fmt={fmtUsd} data={c.breaks.map((b) => ({ label: b.section, value: b.miss_cost, title: t.stats.breaks(b.count, fmtUsd(b.miss_cost)) }))} />
            </div>
            <div className="card">
              <h4>{t.stats.compactionWarm}</h4>
              <Table rows={c.compactions} cols={[
                { h: t.stats.colWhen, f: (r) => fmtTime(r.ts) },
                { h: t.stats.colThread, f: (r) => r.thread_id },
                { h: t.stats.colGap, f: (r) => fmtMs(r.gap_ms), num: true },
                { h: t.stats.colWarm, f: (r) => (r.warm ? <span className="ok"><Icon name="check" /> {t.stats.warm}</span> : <span className="error"><Icon name="cross-small" /> {t.stats.cold}</span>) },
              ]} />
            </div>
          </div>
          <div className="card">
            <h4>{t.stats.hitRateEpoch}</h4>
            <Table rows={c.by_epoch} cols={[
              { h: t.stats.colBot, f: (r) => r.bot_id ?? "—" },
              { h: t.stats.colThread, f: (r) => r.thread_id ?? "—" },
              { h: t.stats.colEpoch, f: (r) => r.epoch ?? "—" },
              { h: t.stats.colRequests, f: (r) => r.requests, num: true },
              { h: t.stats.colCacheRead, f: (r) => fmtPct(r.cache_read_rate), num: true },
              { h: t.stats.colMissCost, f: (r) => fmtUsd(r.miss_cost), num: true },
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
        <label>{t.stats.thread}
          <select value={threadId ?? ""} onChange={(e) => setThreadId(e.target.value ? +e.target.value : null)}>
            {bots.map((b) => <option key={b.id} value={b.thread_id}>{t.stats.botThread(b.name)}</option>)}
          </select>
        </label>
        <label>{t.stats.orThreadId}<input className="narrow" type="number" onChange={(e) => e.target.value && setThreadId(+e.target.value)} /></label>
      </div>
      <Err e={pts.error} />
      <div className="card">
        <h4>{t.stats.utilization}</h4>
        <LineChart fmt={fmtPct} series={[{ name: t.stats.utilizationSeries, points: data.map((p) => ({ x: p.ts, y: p.utilization })) }]} />
      </div>
      <div className="card">
        <h4>{t.stats.tokensBySection}</h4>
        <LineChart series={sections.map((s) => ({ name: s, points: data.map((p) => ({ x: p.ts, y: p.sections[s] ?? 0 })) }))} />
      </div>
      <div className="card">
        <h4>{t.stats.requestsCompactions}</h4>
        <Table rows={[...data].reverse()} cols={[
          { h: t.stats.colWhen, f: (r) => fmtTime(r.ts) },
          { h: t.stats.colEpoch, f: (r) => r.epoch ?? "—" },
          { h: t.stats.colPrompt, f: (r) => fmtNum(r.prompt_tokens), num: true },
          { h: t.stats.colWindow, f: (r) => fmtNum(r.context_window), num: true },
          { h: t.stats.colUsed, f: (r) => fmtPct(r.utilization), num: true },
          ...sections.map((s) => ({ h: s, f: (r: (typeof data)[number]) => fmtNum(r.sections[s] ?? 0), num: true })),
          { h: "", f: (r) => (r.compacted ? <span className="tag">{t.stats.compacted}</span> : null) },
        ]} />
      </div>
    </>
  );
}

function Tools({ filter, fkey }: P) {
  const tools = useAsync(() => api.statsTools(filter), [fkey]);
  return (
    <>
      <Err e={tools.error} />
      <Table rows={tools.data ?? []} cols={[
        { h: t.stats.colTool, f: (r) => r.tool },
        { h: t.stats.colCalls, f: (r) => r.calls, num: true },
        { h: t.stats.colErrors, f: (r) => `${r.errors} (${fmtPct(r.error_rate)})`, num: true },
        { h: "p50", f: (r) => fmtMs(r.p50_ms), num: true },
        { h: "p95", f: (r) => fmtMs(r.p95_ms), num: true },
        { h: t.stats.colAvgArgs, f: (r) => fmtNum(r.avg_args_chars), num: true },
        { h: t.stats.colAvgResult, f: (r) => fmtNum(r.avg_result_chars), num: true },
        { h: t.stats.colMaxResult, f: (r) => fmtNum(r.max_result_chars), num: true },
        { h: t.stats.colTruncated, f: (r) => fmtPct(r.truncation_rate), num: true },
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
        { h: t.stats.colProvider, f: (r) => r.provider },
        { h: t.stats.colRequests, f: (r) => r.requests, num: true },
        { h: "429", f: (r) => `${r.http_429} (${fmtPct(r.rate_429)})`, num: true },
        { h: "5xx", f: (r) => `${r.http_5xx} (${fmtPct(r.rate_5xx)})`, num: true },
        { h: t.stats.colAuth, f: (r) => r.auth_errors, num: true },
        { h: t.stats.colNetwork, f: (r) => r.network_errors, num: true },
        { h: t.stats.colOther, f: (r) => r.other_errors, num: true },
        { h: t.stats.colRetries, f: (r) => r.retries, num: true },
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
          <h4>{t.stats.subscriptionQuota}</h4>
          <div className="spacer" />
          <button disabled={busy} onClick={() => { setBusy(true); attempt(async () => { await api.quotaFetch(); u.reload(); }, toast.error).finally(() => setBusy(false)); }}>
            <Icon name="refresh" /> {busy ? t.stats.fetching : t.stats.refreshNow}
          </button>
        </div>
        {quotaProviders.map((p) => (
          <div key={p} className="limit-group">
            <b className="ellipsis" title={p}>{providerLabel(p)}</b>
            {u.data!.quota.filter((q) => q.provider === p).map((q) => <QuotaRow key={q.window} q={q} now={now} />)}
          </div>
        ))}
        {quotaProviders.length === 0 && <div className="muted pad">{t.stats.noQuota}</div>}
        <p className="muted small">{t.stats.quotaHint}</p>
      </div>
      <div className="card">
        <h4>{t.stats.rateLimits}</h4>
        {u.data?.rate_limits.map((s) => (
          <div key={`${s.provider}/${s.model}`} className="limit-group">
            <div className="row">
              <b className="ellipsis" title={`${s.provider}/${s.model}`}>{s.provider}/{s.model}</b>
              <span className="spacer" />
              <span className="muted small">{t.limits.asOf(fmtTime(Math.max(...s.windows.map((w) => w.ts))))}</span>
            </div>
            {s.windows.map((w) => <LimitRow key={w.dimension} w={w} now={now} />)}
          </div>
        ))}
        {u.data?.rate_limits.length === 0 && <div className="muted pad">{t.stats.noRateLimits}</div>}
        <p className="muted small">{t.stats.rateLimitsHint}</p>
      </div>
      <div className="card">
        <h4>{t.stats.budgets}</h4>
        <Table rows={b.data ?? []} cols={[
          { h: t.stats.colScope, f: (r) => (r.project_id != null ? projects.find((p) => p.id === r.project_id)?.name ?? t.stats.projectN(r.project_id) : t.stats.scope[r.scope] ?? r.scope) },
          { h: t.stats.colSince, f: (r) => fmtTime(r.period_start) },
          { h: t.stats.colSpent, f: (r) => <span className="meter"><span className={r.exceeded ? "bad" : ""} style={{ width: `${Math.min(100, (r.spent_usd / Math.max(r.limit_usd, 1e-9)) * 100)}%` }} /></span> },
          { h: t.stats.colSpent, f: (r) => fmtUsd(r.spent_usd), num: true },
          { h: t.stats.colLimit, f: (r) => fmtUsd(r.limit_usd), num: true },
          { h: "", f: (r) => (r.exceeded ? <span className="tag bad">{t.stats.exceeded}</span> : null) },
        ]} />
        <p className="muted small">{t.stats.budgetsHint}</p>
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
            <Kpi label={t.stats.searchHitRate} v={fmtPct(d.search_hit_rate)} />
            <Kpi label={t.stats.forgetRuns} v={String(d.forget_runs)} />
          </div>
          <div className="grid2">
            <div className="card"><h4>{t.stats.perLayer}</h4><Bars data={d.layers.map(([l, n]) => ({ label: l, value: n }))} /></div>
            <div className="card"><h4>{t.stats.operations}</h4><Bars data={d.ops.map((o) => ({ label: `${o.op}${o.layer ? `${t.common.sep}${o.layer}` : ""}`, value: o.n }))} /></div>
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
        { h: t.stats.colWhen, f: (r) => fmtTime(r.ts) },
        { h: t.stats.colKind, f: (r) => t.stats.threadKind[r.thread_kind] ?? r.thread_kind },
        { h: t.stats.colModel, f: (r) => `${r.provider}/${r.model}` },
        { h: t.stats.colStop, f: (r) => (r.error_kind ? <span className="tag bad">{r.error_kind}</span> : r.stop_reason) },
        { h: t.stats.colIn, f: (r) => fmtNum(r.input_tokens), num: true },
        { h: t.stats.colOut, f: (r) => fmtNum(r.output_tokens), num: true },
        { h: t.stats.colCacheR, f: (r) => fmtNum(r.cache_read_tokens), num: true },
        { h: t.stats.colCost, f: (r) => fmtUsd(r.cost_total), num: true },
        { h: "TTFT", f: (r) => fmtMs(r.ttft_ms), num: true },
        { h: t.stats.colDur, f: (r) => fmtMs(r.duration_ms), num: true },
        { h: t.stats.colBreak, f: (r) => r.cache_break ?? "" },
      ]} />
      <div className="row end">
        <button className="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}><Icon name="arrow-left" /> {t.stats.newer}</button>
        <button className="ghost" disabled={(rows.data?.length ?? 0) < PAGE} onClick={() => setOffset(offset + PAGE)}>{t.stats.older} <Icon name="arrow-right" /></button>
      </div>
      {open && (
        <div className="drawer">
          <div className="row"><h3>{t.stats.requestN(open.id)}</h3><div className="spacer" /><button className="ghost" aria-label={t.common.close} title={t.common.close} onClick={() => setOpen(null)}><Icon name="cross" /></button></div>
          <Err e={detail.error} />
          <dl className="kv">
            {Object.entries(open).filter(([k]) => k !== "sections" && k !== "prefix_hashes").map(([k, v]) => (
              <div key={k}><dt>{k}</dt><dd>{k === "ts" ? fmtTime(v as number) : String(v ?? "—")}</dd></div>
            ))}
          </dl>
          <h4>{t.stats.contextSections}</h4>
          <Bars data={Object.entries(open.sections).map(([k, v]) => ({ label: k, value: v }))} />
          <h4>{t.stats.prefixHashes}</h4>
          <dl className="kv">{Object.entries(open.prefix_hashes).map(([k, v]) => <div key={k}><dt>{k}</dt><dd><code>{v.slice(0, 16)}</code></dd></div>)}</dl>
          <h4>{t.stats.toolCalls}</h4>
          <Table rows={detail.data?.[1] ?? []} cols={[
            { h: t.stats.colTool, f: (r) => r.tool },
            { h: t.stats.colDur, f: (r) => fmtMs(r.duration_ms), num: true },
            { h: t.stats.colArgs, f: (r) => r.args_chars, num: true },
            { h: t.stats.colResult, f: (r) => r.result_chars, num: true },
            { h: "", f: (r) => [r.is_error && t.stats.error, r.truncated && t.stats.truncated].filter(Boolean).join(" ") },
          ]} />
        </div>
      )}
    </>
  );
}
