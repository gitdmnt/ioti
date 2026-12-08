import { useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api, type Bot, type BreakdownBy, type BreakdownRow, type Load, type Project, type ProjectCompareRow, type RequestRow, type SeriesPoint, type StatsFilter, type Totals } from "../api";
import {
  Bars, Chart, Icon, LimitRow, Meter, OTHER_SHADE, PALETTE, QuotaRow, SHADES, ShareBar, Sparkline, Table, TimeChart,
  bucketAxis, densify, providerLabel, useUi, useUsageLimits, type ChartSeries,
} from "../components";
import { Calendar, type OpenTarget } from "./Calendar";
import { locale, t } from "../i18n";
import { attempt, fmtBytes, fmtDate, fmtInt, fmtMs, fmtNum, fmtPct, fmtTime, fmtUsd, formatAggregateCost, formatCostSum, useAsync, useNow } from "../util";

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Range presets and the chart bucket of each (about 24 to 90 bars). `load`: the load tab's, finer (up to 168), as
 *  its samples come every 30 s and a peak of many agents at once lasts minutes. */
const RANGES: { label: string; ms: number | null; bucket: number; load: number }[] = [
  { label: "24h", ms: DAY, bucket: HOUR, load: 10 * 60_000 },
  { label: "7d", ms: 7 * DAY, bucket: 6 * HOUR, load: HOUR },
  { label: "30d", ms: 30 * DAY, bucket: DAY, load: 6 * HOUR },
  { label: "90d", ms: 90 * DAY, bucket: DAY, load: DAY },
  { label: "all", ms: null, bucket: DAY, load: DAY },
];
const TABS = ["overview", "projects", "models", "providers", "cache", "tools", "memory", "requests", "calendar", "load"] as const;
type Tab = (typeof TABS)[number];
export type StatsTab = Tab;
const TAB_ICON: Record<Tab, string> = {
  overview: "dashboard",
  projects: "folder",
  models: "microchip",
  providers: "plug",
  cache: "layers",
  tools: "wrench-simple",
  memory: "brain",
  requests: "list",
  calendar: "calendar",
  load: "tachometer-fast",
};
const KINDS = ["bot", "forget", "compaction", "memory", "image", "skill"];
const DIMS: BreakdownBy[] = ["model", "provider", "project", "bot", "thread_kind"];

export function StatsView({ bots, projects, onOpen, initialTab }: { bots: Bot[]; projects: Project[]; onOpen?: OpenTarget; initialTab?: Tab }) {
  const [tab, setTab] = useState<Tab>(initialTab ?? "overview");
  const [range, setRange] = useState(1);
  const [f, setF] = useState<StatsFilter>({});
  const { ms: span, bucket } = RANGES[range];
  // Rounded to the minute so the filter object is stable across renders.
  const from = span ? Math.floor((Date.now() - span) / 60_000) * 60_000 : null;
  const filter: StatsFilter = { ...f, from };
  const key = JSON.stringify(filter);
  const set = (patch: Partial<StatsFilter>) => setF({ ...f, ...patch });
  // Model and provider choices: everything seen in the range, whatever the other filters.
  const seen = useAsync(() => api.statsBreakdown({ from }, "model"), [from]);
  const models = (seen.data ?? []).map((r) => r.key).filter(Boolean).sort();
  const providers = [...new Set(models.map((m) => m.split("/")[0]))];
  const p: P = { filter, fkey: key, from, bucket, bots, projects };

  return (
    <div className="stats-view">
      <header className="view-head">
        <h2>{t.stats.title}</h2>
        <div className="tabs" role="tablist">
          {TABS.map((k) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}><Icon name={TAB_ICON[k]} /> {t.stats.tabs[k]}</button>)}
        </div>
      </header>
      <div className="filter-bar">
        {tab !== "calendar" && <div className="tabs" role="tablist">
          {RANGES.map((r, i) => <button key={r.label} role="tab" aria-selected={range === i} onClick={() => setRange(i)}>{t.stats.ranges[r.label] ?? r.label}</button>)}
        </div>}
        {tab === "load" && <span className="muted small">{t.stats.load.scope}</span>}
        {tab !== "load" && <>
          <select value={f.project_id ?? ""} onChange={(e) => set({ project_id: e.target.value ? +e.target.value : null })}>
            <option value="">{t.stats.allProjects}</option>
            {projects.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
          <select value={f.bot_id ?? ""} onChange={(e) => set({ bot_id: e.target.value ? +e.target.value : null })}>
            <option value="">{t.stats.allBots}</option>
            {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </>}
        {tab !== "calendar" && tab !== "load" && <>
          <select value={f.thread_kind ?? ""} onChange={(e) => set({ thread_kind: e.target.value || null })}>
            <option value="">{t.stats.allKinds}</option>
            {KINDS.map((k) => <option key={k} value={k}>{t.stats.threadKind[k]}</option>)}
          </select>
          <select value={f.provider ?? ""} onChange={(e) => set({ provider: e.target.value || null, model: null })}>
            <option value="">{t.stats.allProviders}</option>
            {[...new Set([...providers, ...(f.provider ? [f.provider] : [])])].map((x) => <option key={x} value={x}>{providerLabel(x)}</option>)}
          </select>
          <select value={f.model ?? ""} onChange={(e) => set({ model: e.target.value || null })}>
            <option value="">{t.stats.allModels}</option>
            {[...new Set([...models.filter((m) => !f.provider || m.startsWith(`${f.provider}/`)), ...(f.model ? [f.model] : [])])].map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </>}
      </div>
      <div className="page">
        {tab === "overview" && <Overview {...p} />}
        {tab === "projects" && <Projects {...p} />}
        {tab === "models" && <Models {...p} />}
        {tab === "providers" && <Providers {...p} />}
        {tab === "cache" && <CacheContext {...p} />}
        {tab === "tools" && <Tools {...p} />}
        {tab === "memory" && <MemoryStatsView {...p} />}
        {tab === "requests" && <Requests {...p} />}
        {tab === "calendar" && <Calendar f={f} onOpen={onOpen} />}
        {tab === "load" && <LoadView from={from} bucket={RANGES[range].load} />}
      </div>
    </div>
  );
}

interface P { filter: StatsFilter; fkey: string; from: number | null; bucket: number; bots: Bot[]; projects: Project[] }

function Err({ e }: { e: string | null }) {
  return e ? <div className="error">{e}</div> : null;
}

/** "Nothing to report" for a value the source did not give (never shown as 0). */
const NA = () => <span className="muted">{t.stats.notReported}</span>;
const opt = (v: number | null | undefined, f: (n: number) => string): ReactNode => (v == null ? <NA /> : f(v));
const fmtChars = (v: number) => t.stats.chars(fmtNum(Math.round(v)));
/** Cost on a chart axis: gridlines are round, so fewer digits than `fmtUsd`. */
const usdAxis = (v: number) => `$${v >= 10 || v === 0 ? v.toFixed(0) : v >= 0.1 ? v.toFixed(2) : v.toPrecision(2)}`;
const tokensOf = (x: Totals) => x.input_tokens + x.output_tokens + x.cache_read_tokens + x.cache_write_tokens;

/** Stat tile: label, big value, one sub line, an optional trend. `strong` = needs attention (accent frame). */
function Stat({ label, v, sub, spark, strong }: { label: string; v: ReactNode; sub?: ReactNode; spark?: number[]; strong?: boolean }) {
  return (
    <div className={`stat ${strong ? "strong" : ""}`}>
      <div className="muted small">{strong && <Icon name="exclamation" />} {label}</div>
      <div className="stat-v num">{v}</div>
      {sub != null && <div className="muted small">{sub}</div>}
      {spark && <Sparkline values={spark} />}
    </div>
  );
}

/** Label and value pairs in one line, for secondary figures. */
function Strip({ items }: { items: [string, ReactNode][] }) {
  return <div className="stat-strip">{items.map(([k, v]) => <span key={k}><span className="muted">{k}</span> <b className="num">{v}</b></span>)}</div>;
}

/** Card title row with optional controls on the right. */
function Head({ title, hint, children }: { title: string; hint?: string; children?: ReactNode }) {
  return (
    <div className="card-head">
      <h4 title={hint}>{title}{hint && <> <Icon name="info" /></>}</h4>
      {children}
    </div>
  );
}

function Seg<K extends string>({ options, value, onChange, label }: { options: readonly K[]; value: K; onChange: (k: K) => void; label: (k: K) => string }) {
  return (
    <div className="tabs" role="tablist">
      {options.map((k) => <button key={k} role="tab" aria-selected={value === k} onClick={() => onChange(k)}>{label(k)}</button>)}
    </div>
  );
}

/** Share of a whole as a thin bar inside a table cell. */
function CellBar({ fraction, children }: { fraction: number; children?: ReactNode }) {
  return <span className="cell-bar"><span className="cell-bar-track"><span style={{ width: `${Math.min(1, Math.max(0, fraction)) * 100}%` }} /></span>{children}</span>;
}

/** Counts of one row split into parts (e.g. task outcomes), as one small stacked bar. */
function CellStack({ parts }: { parts: { name: string; value: number; color: string }[] }) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  return (
    <span className="cell-stack" title={parts.map((p) => `${p.name}: ${fmtInt(p.value)}`).join("\n")}>
      {total > 0 && parts.filter((p) => p.value > 0).map((p) => <span key={p.name} style={{ flexGrow: p.value, background: p.color }} />)}
    </span>
  );
}

const TOKEN_PARTS = [
  { key: "input", color: SHADES[0], tokens: (x: Totals) => x.input_tokens, cost: (x: Totals) => x.cost_input },
  { key: "output", color: SHADES[1], tokens: (x: Totals) => x.output_tokens, cost: (x: Totals) => x.cost_output },
  { key: "cacheRead", color: SHADES[2], tokens: (x: Totals) => x.cache_read_tokens, cost: (x: Totals) => x.cost_cache_read },
  { key: "cacheWrite", color: SHADES[3], tokens: (x: Totals) => x.cache_write_tokens, cost: (x: Totals) => x.cost_cache_write },
] as const;

/** Series of a range on its full bucket axis (empty buckets are 0; `rate` buckets without requests are gaps). */
function useBuckets(points: SeriesPoint[], from: number | null, bucket: number) {
  return useMemo(() => {
    const buckets = bucketAxis(from, bucket, points.map((p) => p.ts));
    const byTs = new Map(points.map((p) => [p.ts, p]));
    return {
      buckets,
      of: (f: (p: SeriesPoint) => number) => densify(points, buckets, f),
      rate: (f: (p: SeriesPoint) => number) => buckets.map((b) => { const p = byTs.get(b); return p && p.requests > 0 ? f(p) : null; }),
    };
  }, [points, from, bucket]);
}

type Metric = "cost" | "tokens" | "requests";
const METRICS: Metric[] = ["cost", "tokens", "requests"];
const metricOf: Record<Metric, (x: Totals) => number> = { cost: (x) => x.cost ?? 0, tokens: tokensOf, requests: (x) => x.requests };
const metricFmt: Record<Metric, (v: number) => string> = { cost: fmtUsd, tokens: fmtNum, requests: fmtInt };
const aggregateCost = (x: Totals, value = x.cost) => formatAggregateCost(value, x.requests, x.cost_unknown_count);

// ---------- overview ----------
function Overview({ filter, fkey, from, bucket, bots, projects }: P) {
  const totals = useAsync(() => api.statsOverview(filter), [fkey]);
  const series = useAsync(() => api.statsTimeSeries(filter, bucket), [fkey, bucket]);
  const ax = useBuckets(series.data ?? [], from, bucket);
  const [chart, setChart] = useState<Metric | "rates">("cost");
  const x = totals.data;
  const s = t.stats;
  const chartSeries: ChartSeries[] =
    chart === "cost" ? [
      { key: "cost", name: s.cost, color: SHADES[0], values: ax.of((p) => p.cost ?? 0) },
      { key: "nc", name: s.withoutCache, color: SHADES[3], values: ax.of((p) => p.cost_no_cache ?? 0), kind: "line" },
    ] : chart === "tokens" ? TOKEN_PARTS.map((tp) => ({ key: tp.key, name: s.part[tp.key], color: tp.color, values: ax.of(tp.tokens) }))
    : chart === "requests" ? [
      { key: "ok", name: s.succeeded, color: SHADES[1], values: ax.of((p) => p.requests - p.errors) },
      { key: "err", name: s.failedSeries, color: SHADES[0], values: ax.of((p) => p.errors) },
    ] : [
      { key: "cache", name: s.cacheReadRate, color: SHADES[0], values: ax.rate((p) => p.cache_read_rate), kind: "line" },
      { key: "err", name: s.errorRate, color: SHADES[3], values: ax.rate((p) => p.error_rate), kind: "line" },
    ];
  return (
    <>
      <Err e={totals.error ?? series.error} />
      {x && (
        <>
          <div className="stat-grid">
            <Stat label={s.cost} v={aggregateCost(x)} sub={s.noCache(aggregateCost(x, x.cost_no_cache))} spark={ax.of((p) => p.cost ?? 0)} />
            <Stat label={s.tokens} v={fmtNum(tokensOf(x))} sub={s.outputN(fmtNum(x.output_tokens))} spark={ax.of(tokensOf)} />
            <Stat label={s.requests} v={fmtInt(x.requests)} sub={s.failed(fmtInt(x.errors))} spark={ax.of((p) => p.requests)} />
            <Stat label={s.cacheReadRate} v={fmtPct(x.cache_read_rate)} sub={s.saved(aggregateCost(x, x.cache_savings))} spark={ax.rate((p) => p.cache_read_rate).map((v) => v ?? 0)} />
            <Stat label={s.errorRate} v={fmtPct(x.error_rate)} sub={s.failed(fmtInt(x.errors))} spark={ax.of((p) => p.errors)} strong={x.error_rate > 0.05} />
          </div>
          <Strip items={[
            [s.avgTtft, opt(x.avg_ttft_ms, fmtMs)],
            [s.avgDuration, opt(x.avg_duration_ms, fmtMs)],
            [s.outputSpeed, x.output_tokens_per_s > 0 ? s.tokPerS(fmtNum(Math.round(x.output_tokens_per_s))) : <NA />],
            ...(x.premium_equivalent > 0 ? [[s.premiumEq, fmtInt(x.premium_equivalent)] as [string, ReactNode]] : []),
          ]} />
        </>
      )}
      <div className="grid-main-side">
        <div className="card">
          <Head title={bucket < DAY ? s.perBucketH(bucket / HOUR) : s.perDay}>
            <Seg options={[...METRICS, "rates"] as const} value={chart} onChange={setChart} label={(k) => s.metric[k]} />
          </Head>
          {chart === "cost" && x?.cost == null && x?.requests ? <div className="muted">{t.common.unknownCost}</div> : <TimeChart buckets={ax.buckets} bucketMs={bucket} series={chartSeries} height={220}
            fmt={chart === "cost" ? fmtUsd : chart === "rates" ? fmtPct : chart === "requests" ? fmtInt : fmtNum}
            fmtAxis={chart === "cost" ? usdAxis : undefined}
            yMax={chart === "rates" ? 1 : undefined} total={chart !== "rates"} />}
        </div>
        <div className="card">
          <Head title={s.composition} />
          {x && <>
            <div className="muted small">{s.cost}</div>
            {x.cost == null && x.requests ? <div className="muted">{aggregateCost(x)}</div> : <ShareBar fmt={fmtUsd} segments={TOKEN_PARTS.map((tp) => ({ key: tp.key, label: s.part[tp.key], value: tp.cost(x) ?? 0, color: tp.color }))} />}
            <div className="muted small">{s.tokens}</div>
            <ShareBar segments={TOKEN_PARTS.map((tp) => ({ key: tp.key, label: s.part[tp.key], value: tp.tokens(x), color: tp.color }))} />
          </>}
        </div>
      </div>
      <Breakdown filter={filter} fkey={fkey} from={from} bucket={bucket} bots={bots} projects={projects} />
    </>
  );
}

/** Display name of a breakdown key. */
function keyLabel(by: BreakdownBy, r: { key: string; label?: string | null }) {
  if (by === "thread_kind") return t.stats.threadKind[r.key] ?? r.key;
  if (!r.key) return t.stats.unattributed[by] ?? t.common.none;
  if (by === "provider") return providerLabel(r.key);
  if (by === "project") return r.label ?? t.stats.projectN(r.key);
  if (by === "bot") return r.label ?? t.stats.botN(r.key);
  return r.label ?? r.key;
}

const TOP = 5;
/** Cost (or tokens, requests) per model, provider, project, bot or kind: stacked over time and ranked. */
function Breakdown({ filter, fkey, from, bucket }: P) {
  const [by, setBy] = useState<BreakdownBy>("model");
  const [metric, setMetric] = useState<Metric>("cost");
  const rows = useAsync(() => api.statsBreakdown(filter, by), [fkey, by]);
  const pts = useAsync(() => api.statsBreakdownSeries(filter, by, bucket), [fkey, by, bucket]);
  const m = metricOf[metric];
  const fmt = metricFmt[metric];
  const ranked = [...(rows.data ?? [])].sort((a, b) => m(b) - m(a));
  const top = ranked.slice(0, TOP).map((r) => r.key);
  const color = (k: string) => { const i = top.indexOf(k); return i < 0 ? OTHER_SHADE : SHADES[i]; };
  const total = ranked.reduce((a, r) => a + m(r), 0);
  const chart = useMemo(() => {
    const data = pts.data ?? [];
    const buckets = bucketAxis(from, bucket, data.map((p) => p.ts));
    const idx = new Map(buckets.map((b, i) => [b, i]));
    const keys = [...top, ...(ranked.length > TOP ? [""] : [])];
    const vals = keys.map(() => buckets.map(() => 0));
    for (const p of data) {
      const i = idx.get(p.ts);
      if (i == null) continue;
      const k = top.indexOf(p.key);
      vals[k < 0 ? keys.length - 1 : k][i] += m(p);
    }
    const byKey = new Map(ranked.map((r) => [r.key, r]));
    const series: ChartSeries[] = keys.map((k, j) => ({
      key: `s${j}`,
      name: j < top.length ? keyLabel(by, byKey.get(k) ?? { key: k }) : t.stats.others,
      color: j < top.length ? SHADES[j] : OTHER_SHADE,
      values: vals[j],
    }));
    return { buckets, series };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pts.data, rows.data, metric, from, bucket]);
  return (
    <div className="card">
      <Head title={t.stats.breakdownBy}>
        <Seg options={DIMS} value={by} onChange={setBy} label={(k) => t.stats.breakdown[k]} />
        <div className="spacer" />
        <Seg options={METRICS} value={metric} onChange={setMetric} label={(k) => t.stats.metric[k]} />
      </Head>
      <Err e={rows.error ?? pts.error} />
      <TimeChart buckets={chart.buckets} bucketMs={bucket} series={chart.series} fmt={fmt} fmtAxis={metric === "cost" ? usdAxis : undefined} height={180} />
      <Table<BreakdownRow> rows={ranked} cols={[
        { h: t.stats.breakdown[by], mono: by === "model", f: (r) => <span className="swatch-label"><i style={{ background: color(r.key) }} />{keyLabel(by, r)}</span> },
        { h: t.stats.metric[metric], f: (r) => <CellBar fraction={total > 0 ? m(r) / total : 0}>{metric === "cost" ? aggregateCost(r) : fmt(m(r))}</CellBar>, num: true },
        { h: t.stats.share, f: (r) => metric === "cost" && r.cost == null && r.requests > 0 ? t.common.unknownCost : fmtPct(total > 0 ? m(r) / total : 0), num: true },
        ...(metric === "requests" ? [] : [{ h: t.stats.colRequests, f: (r: BreakdownRow) => fmtInt(r.requests), num: true }]),
        ...(metric === "cost" ? [] : [{ h: t.stats.colCost, f: (r: BreakdownRow) => aggregateCost(r), num: true }]),
        { h: t.stats.colSavings, f: (r) => aggregateCost(r, r.cache_savings), num: true },
        { h: t.stats.colCacheRead, f: (r) => fmtPct(r.cache_read_rate), num: true },
        { h: t.stats.colErrors, f: (r) => fmtPct(r.error_rate), num: true },
        ...(metric === "tokens" ? [] : [{ h: t.stats.colTokens, f: (r: BreakdownRow) => fmtNum(tokensOf(r)), num: true }]),
        { h: "TTFT", f: (r) => opt(r.avg_ttft_ms, fmtMs), num: true },
        { h: t.stats.colTokS, f: (r) => (r.output_tokens_per_s > 0 ? fmtNum(Math.round(r.output_tokens_per_s)) : <NA />), num: true },
      ]} />
    </div>
  );
}

// ---------- projects ----------
const GROUP_ICON: Record<ProjectCompareRow["group"], string> = { project: "folder", unassigned: "interrogation", bot: "robot" };
const promptTokens = (r: Totals) => r.input_tokens + r.cache_read_tokens + r.cache_write_tokens;

/** One row per project, then tasks without a project, then the bots' own work; bars are shares of the column. */
function Projects({ filter, fkey }: P) {
  const d = useAsync(() => api.statsProjects(filter), [fkey]);
  const s = t.stats.projects;
  const rows = d.data ?? [];
  const sum = (f: (r: ProjectCompareRow) => number) => rows.reduce((a, r) => a + f(r), 0);
  const total = { input: sum(promptTokens), cost: sum((r) => r.cost ?? 0), work: sum((r) => r.work_ms) };
  const bar = (v: number, of: number, text: string) => <CellBar fraction={of > 0 ? v / of : 0}>{text}</CellBar>;
  /** Task columns do not apply to the bots' own work: the cell stays empty. */
  const task = (f: (r: ProjectCompareRow) => ReactNode) => (r: ProjectCompareRow) => (r.group === "bot" ? null : f(r));
  return (
    <>
      <Err e={d.error} />
      <div className="card">
        <Head title={s.title} />
        <Table<ProjectCompareRow> rows={rows} empty={t.stats.notReported} rowClass={(r) => (r.group === "project" ? "" : "aside")} cols={[
          { h: s.project, f: (r) => <span className="row-label"><Icon name={GROUP_ICON[r.group]} />{r.group === "project" ? r.label ?? t.stats.projectN(String(r.project_id)) : s[r.group]}</span> },
          { h: s.tasks, f: task((r) => fmtInt(r.tasks)), num: true },
          { h: s.merged, f: task((r) => fmtInt(r.merged_tasks)), num: true },
          { h: s.requests, f: (r) => fmtInt(r.requests), num: true },
          { h: s.input, f: (r) => bar(promptTokens(r), total.input, fmtNum(promptTokens(r))), num: true },
          { h: s.cacheRead, f: (r) => fmtNum(r.cache_read_tokens), num: true },
          { h: s.cacheWrite, f: (r) => fmtNum(r.cache_write_tokens), num: true },
          { h: s.output, f: (r) => fmtNum(r.output_tokens), num: true },
          { h: s.cacheRate, f: (r) => (promptTokens(r) > 0 ? fmtPct(r.cache_read_rate) : <NA />), num: true },
          { h: s.cost, f: (r) => bar(r.cost ?? 0, total.cost, aggregateCost(r)), num: true },
          { h: s.costPerTask, f: task((r) => (r.tasks > 0 ? aggregateCost(r, r.cost == null ? null : r.cost / r.tasks) : <NA />)), num: true },
          { h: s.modelTime, f: (r) => fmtMs(r.model_ms), num: true },
          { h: s.workTime, hint: s.workHint, f: task((r) => (r.work_ms > 0 ? bar(r.work_ms, total.work, fmtMs(r.work_ms)) : <NA />)), num: true },
        ]} />
      </div>
    </>
  );
}

// ---------- models ----------
const OUTCOME = [
  { key: "done", color: SHADES[0] },
  { key: "failed", color: SHADES[3] },
  { key: "cancelled", color: SHADES[4] },
] as const;

function Models({ filter, fkey }: P) {
  const d = useAsync(() => api.statsLeaderboard(filter), [fkey]);
  const perf = useAsync(() => api.statsBreakdown(filter, "model"), [fkey]);
  const m = t.stats.models;
  const rows = perf.data ?? [];
  const ttft = rows.filter((r) => r.avg_ttft_ms != null).sort((a, b) => a.avg_ttft_ms! - b.avg_ttft_ms!);
  const speed = rows.filter((r) => r.output_tokens_per_s > 0).sort((a, b) => b.output_tokens_per_s - a.output_tokens_per_s);
  const perReq = rows.filter((r) => r.cost != null && r.requests > r.cost_unknown_count).map((r) => ({ r, v: r.cost! / (r.requests - r.cost_unknown_count) })).sort((a, b) => b.v - a.v);
  return (
    <>
      <Err e={d.error ?? perf.error} />
      <div className="card">
        <Head title={m.title} hint={m.note}>
          <div className="spacer" />
          <div className="legend">{OUTCOME.map((o) => <span key={o.key}><i style={{ background: o.color }} />{m[o.key]}</span>)}</div>
        </Head>
        <Table rows={d.data ?? []} cols={[
          { h: m.model, mono: true, f: (r) => r.model },
          { h: m.effort, f: (r) => r.effort ?? <span className="muted">{m.noEffort}</span> },
          { h: m.outcome, f: (r) => <CellStack parts={OUTCOME.map((o) => ({ name: m[o.key], value: r[o.key], color: o.color }))} /> },
          { h: m.tasks, f: (r) => fmtInt(r.tasks), num: true },
          { h: m.successRate, f: (r) => fmtPct(r.success_rate), num: true },
          { h: m.failed, f: (r) => fmtInt(r.failed), num: true },
          { h: m.avgDuration, f: (r) => opt(r.avg_duration_ms, fmtMs), num: true },
          { h: m.avgRequests, f: (r) => opt(r.avg_requests, (n) => fmtInt(Math.round(n))), num: true },
          { h: m.avgIn, f: (r) => opt(r.avg_input_tokens, fmtNum), num: true },
          { h: m.avgOut, f: (r) => opt(r.avg_output_tokens, fmtNum), num: true },
          { h: m.avgCost, f: (r) => r.measured > 0 ? formatAggregateCost(r.avg_cost, r.measured, r.cost_unknown_count) : <NA />, num: true },
        ]} />
      </div>
      <div className="grid3">
        <div className="card"><Head title={m.ttft} /><Bars mono fmt={fmtMs} data={ttft.map((r) => ({ label: r.key, value: r.avg_ttft_ms! }))} /></div>
        <div className="card"><Head title={m.speed} /><Bars mono data={speed.map((r) => ({ label: r.key, value: r.output_tokens_per_s, display: t.stats.tokPerS(fmtNum(Math.round(r.output_tokens_per_s))) }))} /></div>
        <div className="card"><Head title={m.costPerRequest} /><Bars mono fmt={fmtUsd} data={perReq.map(({ r, v }) => ({ label: r.key, value: v }))} /></div>
      </div>
    </>
  );
}

// ---------- providers and limits ----------
/** Provider health counters and the `error_kind` each counts. */
const ERROR_KINDS = [
  { key: "http_429", kind: "http_429", color: SHADES[0] },
  { key: "http_5xx", kind: "http_5xx", color: SHADES[1] },
  { key: "auth_errors", kind: "auth", color: SHADES[2] },
  { key: "network_errors", kind: "network", color: SHADES[3] },
  { key: "other_errors", kind: "other", color: SHADES[4] },
] as const;

function Providers({ filter, fkey }: P) {
  const h = useAsync(() => api.statsProviderHealth(filter), [fkey]);
  const s = t.stats;
  const rows = h.data ?? [];
  const errs = (r: (typeof rows)[number]) => ERROR_KINDS.reduce((a, k) => a + r[k.key], 0);
  return (
    <>
      <Err e={h.error} />
      <div className="grid2">
        <div className="card">
          <Head title={s.failuresByKind}>
            <div className="spacer" />
            <div className="legend">{ERROR_KINDS.map((k) => <span key={k.key}><i style={{ background: k.color }} />{s.errorKind[k.kind]}</span>)}</div>
          </Head>
          <Bars fmt={fmtInt} data={rows.map((r) => ({
            label: providerLabel(r.provider),
            value: errs(r),
            display: `${fmtInt(errs(r))} (${fmtPct(r.requests > 0 ? errs(r) / r.requests : 0)})`,
            parts: ERROR_KINDS.map((k) => ({ name: s.errorKind[k.kind], value: r[k.key], color: k.color })),
          }))} />
        </div>
        <div className="card">
          <Head title={s.latency}>
            <div className="spacer" />
            <div className="legend"><span><i style={{ background: SHADES[0] }} />p50</span><span><i style={{ background: SHADES[2] }} />p95</span></div>
          </Head>
          <Bars fmt={fmtMs} data={rows.filter((r) => r.p95_duration_ms != null).map((r) => ({
            label: providerLabel(r.provider),
            value: r.p95_duration_ms!,
            display: `${fmtMs(r.p50_duration_ms)} / ${fmtMs(r.p95_duration_ms)}`,
            parts: [
              { name: "p50", value: r.p50_duration_ms ?? 0, color: SHADES[0] },
              { name: "p95", value: r.p95_duration_ms! - (r.p50_duration_ms ?? 0), color: SHADES[2] },
            ],
          }))} />
        </div>
      </div>
      <div className="card">
        <Table rows={rows} cols={[
          { h: s.colProvider, f: (r) => providerLabel(r.provider) },
          { h: s.colRequests, f: (r) => fmtInt(r.requests), num: true },
          ...ERROR_KINDS.map((k) => ({ h: s.errorKind[k.kind], f: (r: (typeof rows)[number]) => fmtInt(r[k.key]), num: true })),
          { h: s.colRetries, f: (r) => fmtInt(r.retries), num: true },
          { h: "TTFT", f: (r) => opt(r.avg_ttft_ms, fmtMs), num: true },
          { h: "p50", f: (r) => opt(r.p50_duration_ms, fmtMs), num: true },
          { h: "p95", f: (r) => opt(r.p95_duration_ms, fmtMs), num: true },
        ]} />
      </div>
      <Limits />
    </>
  );
}

function Limits() {
  const u = useUsageLimits();
  const b = useAsync(api.statsBudgets, []);
  const now = useNow(1000);
  const ui = useUi();
  const [busy, setBusy] = useState(false);
  const s = t.stats;
  const quotaProviders = [...new Set(u.data?.quota.map((q) => q.provider))];
  return (
    <>
      <Err e={u.error ?? b.error} />
      <div className="card">
        <Head title={s.subscriptionQuota} hint={s.quotaHint}>
          <div className="spacer" />
          <button className="primary" disabled={busy} onClick={() => { setBusy(true); attempt(async () => { await api.quotaFetch(); u.reload(); }, ui.error).finally(() => setBusy(false)); }}>
            <Icon name="refresh" /> {busy ? s.fetching : s.refreshNow}
          </button>
        </Head>
        {quotaProviders.map((p) => (
          <div key={p} className="limit-group">
            <b className="ellipsis" title={p}>{providerLabel(p)}</b>
            {u.data!.quota.filter((q) => q.provider === p).map((q) => <QuotaRow key={q.window} q={q} now={now} />)}
          </div>
        ))}
        {quotaProviders.length === 0 && <div className="muted">{s.noQuota}</div>}
      </div>
      <div className="card">
        <Head title={s.rateLimits} hint={s.rateLimitsHint} />
        {u.data?.rate_limits.map((r) => (
          <div key={`${r.provider}/${r.model}`} className="limit-group">
            <div className="row">
              <b className="ellipsis" title={`${r.provider}/${r.model}`}>{r.provider}/{r.model}</b>
              <span className="spacer" />
              <span className="muted small">{t.limits.asOf(fmtTime(Math.max(...r.windows.map((w) => w.ts))))}</span>
            </div>
            {r.windows.map((w) => <LimitRow key={w.dimension} w={w} now={now} />)}
          </div>
        ))}
        {u.data?.rate_limits.length === 0 && <div className="muted">{s.noRateLimits}</div>}
      </div>
      <div className="card">
        <Head title={s.budgets} hint={s.budgetsHint} />
        {(["daily", "monthly"] as const).map((scope) => {
          const r = b.data?.find((x) => x.scope === scope);
          return (
            <div key={scope} className="budget-row">
              <span>{s.scope[scope]}</span>
              {r ? (
                <>
                  {r.spent_usd == null ? <span /> : <Meter fraction={r.limit_usd > 0 ? r.spent_usd / r.limit_usd : 1} />}
                  <span className="num">{s.spentOf(formatAggregateCost(r.spent_usd, (r.cost_known_count ?? 0) + (r.cost_unknown_count ?? 0), r.cost_unknown_count), fmtUsd(r.limit_usd))}</span>
                  <span className="muted small">{s.since(fmtDate(r.period_start))}</span>
                  {r.exceeded ? <span className="tag bad"><Icon name="exclamation" /> {s.exceeded}</span> : <span />}
                </>
              ) : (
                <span className="muted">{s.notSet}</span>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

// ---------- cache and context ----------
function CacheContext({ filter, fkey, from, bucket, bots }: P) {
  const d = useAsync(() => api.statsCache(filter), [fkey]);
  const totals = useAsync(() => api.statsOverview(filter), [fkey]);
  const series = useAsync(() => api.statsTimeSeries(filter, bucket), [fkey, bucket]);
  const ax = useBuckets(series.data ?? [], from, bucket);
  const c = d.data;
  const x = totals.data;
  const s = t.stats;
  const botName = (id: number | null) => (id == null ? s.unattributed.bot : bots.find((b) => b.id === id)?.name ?? s.botN(String(id)));
  const warm = c?.compactions.filter((r) => r.warm).length ?? 0;
  const epochs = [...(c?.by_epoch ?? [])].sort((a, b) => (b.miss_cost ?? 0) - (a.miss_cost ?? 0));
  return (
    <>
      <Err e={d.error ?? totals.error ?? series.error} />
      {c && x && (
        <div className="stat-grid">
          <Stat label={s.cacheReadRate} v={fmtPct(x.cache_read_rate)} sub={s.cacheRW(fmtNum(x.cache_read_tokens), fmtNum(x.cache_write_tokens))} spark={ax.rate((p) => p.cache_read_rate).map((v) => v ?? 0)} />
          <Stat label={s.cacheSavings} v={aggregateCost(x, x.cache_savings)} sub={s.noCache(aggregateCost(x, x.cost_no_cache))} spark={ax.of((p) => p.cache_savings ?? 0)} />
          <Stat label={s.lostToMisses} v={formatAggregateCost(c.miss_cost_total, x.requests, c.miss_cost_unknown_count)} sub={s.breaksN(fmtInt(c.breaks.reduce((a, b) => a + b.count, 0)))} />
          <Stat label={s.warmCompactions} v={c.compactions.length ? fmtPct(warm / c.compactions.length) : <NA />} sub={s.ofN(fmtInt(warm), fmtInt(c.compactions.length))} />
        </div>
      )}
      <div className="card">
        <Head title={s.cacheReadRate} />
        <TimeChart buckets={ax.buckets} bucketMs={bucket} fmt={fmtPct} yMax={1} total={false} height={160}
          series={[{ key: "rate", name: s.cacheReadRate, color: SHADES[0], values: ax.rate((p) => p.cache_read_rate), kind: "line" }]} />
      </div>
      {c && (
        <div className="grid2">
          <div className="card">
            <Head title={s.whichSection} />
            <Bars fmt={fmtUsd} data={c.breaks.map((b) => ({ label: b.section, value: b.miss_cost ?? 0, display: s.breaks(fmtInt(b.count), formatAggregateCost(b.miss_cost, b.count, b.cost_unknown_count)) }))} />
          </div>
          <div className="card">
            <Head title={s.compactionWarm} />
            <ShareBar fmt={fmtInt} segments={[
              { key: "warm", label: s.warm, value: warm, color: SHADES[0] },
              { key: "cold", label: s.cold, value: c.compactions.length - warm, color: SHADES[3] },
            ]} />
            <Table rows={[...c.compactions].reverse().slice(0, 20)} cols={[
              { h: s.colWhen, mono: true, f: (r) => fmtTime(r.ts) },
              { h: s.colThread, f: (r) => r.thread_id },
              { h: s.colGap, f: (r) => opt(r.gap_ms, fmtMs), num: true },
              { h: s.colWarm, f: (r) => (r.warm ? <b><Icon name="check" /> {s.warm}</b> : <span className="muted"><Icon name="cross-small" /> {s.cold}</span>) },
            ]} />
          </div>
        </div>
      )}
      {c && (
        <div className="card">
          <Head title={s.hitRateEpoch} />
          <Table rows={epochs} cols={[
            { h: s.colBot, f: (r) => botName(r.bot_id) },
            { h: s.colThread, f: (r) => opt(r.thread_id, String) },
            { h: s.colEpoch, f: (r) => opt(r.epoch, String) },
            { h: s.colRequests, f: (r) => fmtInt(r.requests), num: true },
            { h: s.colCacheRead, f: (r) => <CellBar fraction={r.cache_read_rate}>{fmtPct(r.cache_read_rate)}</CellBar>, num: true },
            { h: s.colMissCost, f: (r) => formatAggregateCost(r.miss_cost, r.requests, r.cost_unknown_count), num: true },
          ]} />
        </div>
      )}
      <Context filter={filter} bots={bots} />
    </>
  );
}

function Context({ filter, bots }: { filter: StatsFilter; bots: Bot[] }) {
  const [threadId, setThreadId] = useState<number | null>(bots[0]?.thread_id ?? null);
  const pts = useAsync(() => (threadId ? api.statsContext(threadId, filter) : Promise.resolve([])), [JSON.stringify(filter), threadId]);
  const data = pts.data ?? [];
  const sections = [...new Set(data.flatMap((p) => Object.keys(p.sections)))];
  const markers = data.flatMap((p, i) => (p.compacted ? [{ index: i, label: t.stats.compacted }] : []));
  const title = (i: number) => fmtTime(data[i].ts);
  const short = data.length > 1 && data[data.length - 1].ts - data[0].ts <= 2 * DAY;
  const tick = (i: number) => new Date(data[i].ts)[short ? "toLocaleTimeString" : "toLocaleDateString"](locale, short ? { hour: "2-digit", minute: "2-digit" } : { month: "numeric", day: "numeric" });
  const s = t.stats;
  return (
    <div className="card">
      <Head title={s.context}>
        <select value={threadId ?? ""} onChange={(e) => setThreadId(e.target.value ? +e.target.value : null)}>
          {bots.map((b) => <option key={b.id} value={b.thread_id}>{s.botThread(b.name)}</option>)}
          {threadId != null && !bots.some((b) => b.thread_id === threadId) && <option value={threadId}>{s.threadN(threadId)}</option>}
        </select>
        <input className="narrow-ish" type="number" placeholder={s.threadId} onChange={(e) => e.target.value && setThreadId(+e.target.value)} />
      </Head>
      <Err e={pts.error} />
      <div className="muted small">{s.utilization}</div>
      <Chart slots={data.length} tick={tick} title={title}
        fmt={fmtPct} yMax={1} total={false} height={120} markers={markers}
        series={[{ key: "u", name: s.utilization, color: SHADES[0], values: data.map((p) => p.utilization), kind: "line" }]} />
      <div className="muted small">{s.tokensBySection}</div>
      <Chart slots={data.length} tick={tick} title={title}
        height={200} markers={markers} total={false}
        series={sections.map((sec, i) => ({ key: sec, name: sec, color: PALETTE[i % PALETTE.length], values: data.map((p) => p.sections[sec] ?? 0) }))} />
    </div>
  );
}

// ---------- tools ----------
function Tools({ filter, fkey }: P) {
  const tools = useAsync(() => api.statsTools(filter), [fkey]);
  const ui = useUi();
  const rows = tools.data ?? [];
  const s = t.stats;
  const calls = rows.reduce((a, r) => a + r.calls, 0);
  const errors = rows.reduce((a, r) => a + r.errors, 0);
  const truncated = rows.reduce((a, r) => a + r.truncation_rate * r.calls, 0);
  const bySize = [...rows].sort((a, b) => b.avg_result_chars - a.avg_result_chars);
  const bySlow = rows.filter((r) => r.p95_ms != null).sort((a, b) => b.p95_ms! - a.p95_ms!);
  return (
    <>
      <Err e={tools.error} />
      <div className="stat-grid">
        <Stat label={s.colCalls} v={fmtInt(calls)} sub={s.toolsN(fmtInt(rows.length))} />
        <Stat label={s.errorRate} v={calls ? fmtPct(errors / calls) : <NA />} sub={s.failed(fmtInt(errors))} strong={calls > 0 && errors / calls > 0.05} />
        <Stat label={s.colTruncated} v={calls ? fmtPct(truncated / calls) : <NA />} sub={s.truncatedN(fmtInt(Math.round(truncated)))} />
      </div>
      <div className="grid3">
        <div className="card">
          <Head title={s.callsByTool}>
            <div className="spacer" />
            <div className="legend"><span><i style={{ background: SHADES[1] }} />{s.succeeded}</span><span><i style={{ background: SHADES[0] }} />{s.failedSeries}</span></div>
          </Head>
          <Bars mono fmt={fmtInt} data={rows.map((r) => ({
            label: r.tool, value: r.calls,
            display: r.errors ? `${fmtInt(r.calls)} (${fmtPct(r.error_rate)})` : fmtInt(r.calls),
            parts: [{ name: s.succeeded, value: r.calls - r.errors, color: SHADES[1] }, { name: s.failedSeries, value: r.errors, color: SHADES[0] }],
          }))} />
        </div>
        <div className="card">
          <Head title={s.latency}>
            <div className="spacer" />
            <div className="legend"><span><i style={{ background: SHADES[0] }} />p50</span><span><i style={{ background: SHADES[2] }} />p95</span></div>
          </Head>
          <Bars mono fmt={fmtMs} data={bySlow.map((r) => ({
            label: r.tool, value: r.p95_ms!, display: `${fmtMs(r.p50_ms)} / ${fmtMs(r.p95_ms)}`,
            parts: [{ name: "p50", value: r.p50_ms ?? 0, color: SHADES[0] }, { name: "p95", value: r.p95_ms! - (r.p50_ms ?? 0), color: SHADES[2] }],
          }))} />
        </div>
        <div className="card">
          <Head title={s.resultSize} />
          <Bars mono fmt={fmtChars} data={bySize.map((r) => ({ label: r.tool, value: r.avg_result_chars }))} />
        </div>
      </div>
      <div className="card">
        <Head title={s.allTools}>
          <div className="spacer" />
          <ExportButton table="tool_calls" filter={filter} ui={ui} />
        </Head>
        <Table rows={rows} cols={[
          { h: s.colTool, mono: true, f: (r) => r.tool },
          { h: s.colCalls, f: (r) => fmtInt(r.calls), num: true },
          { h: s.colErrors, f: (r) => `${fmtInt(r.errors)} (${fmtPct(r.error_rate)})`, num: true },
          { h: "p50", f: (r) => opt(r.p50_ms, fmtMs), num: true },
          { h: "p95", f: (r) => opt(r.p95_ms, fmtMs), num: true },
          { h: s.colAvgArgs, f: (r) => fmtChars(r.avg_args_chars), num: true },
          { h: s.colAvgResult, f: (r) => fmtChars(r.avg_result_chars), num: true },
          { h: s.colMaxResult, f: (r) => fmtChars(r.max_result_chars), num: true },
          { h: s.colTruncated, f: (r) => fmtPct(r.truncation_rate), num: true },
        ]} />
      </div>
    </>
  );
}

function ExportButton({ table, filter, ui }: { table: "requests" | "tool_calls"; filter: StatsFilter; ui: ReturnType<typeof useUi> }) {
  const [saved, setSaved] = useState("");
  const run = () => attempt(async () => setSaved(await api.statsExportCsv(table, filter)), ui.error);
  return (
    <>
      <button className="ghost" onClick={run}><Icon name="download" /> {table === "requests" ? t.stats.exportRequests : t.stats.exportTools}</button>
      {saved && <span className="muted small">{t.stats.csvExported}: <code>{saved}</code></span>}
    </>
  );
}

// ---------- memory ----------
function MemoryStatsView({ filter, fkey }: P) {
  const m = useAsync(() => api.statsMemory(filter), [fkey]);
  const d = m.data;
  const s = t.stats;
  const searches = d ? d.ops.filter((o) => o.op === "search_hit" || o.op === "search_miss").reduce((a, o) => a + o.n, 0) : 0;
  return (
    <>
      <Err e={m.error} />
      {d && (
        <>
          <div className="stat-grid">
            <Stat label={s.memories} v={fmtInt(d.layers.reduce((a, [, n]) => a + n, 0))} />
            <Stat label={s.searchHitRate} v={searches ? fmtPct(d.search_hit_rate) : <NA />} sub={s.searchesN(fmtInt(searches))} />
            <Stat label={s.forgetRuns} v={fmtInt(d.forget_runs)} />
          </div>
          <div className="grid2">
            <div className="card"><Head title={s.perLayer} /><Bars fmt={fmtInt} data={d.layers.map(([l, n]) => ({ label: l, value: n }))} /></div>
            <div className="card"><Head title={s.operations} /><Bars fmt={fmtInt} data={[...d.ops].sort((a, b) => b.n - a.n).map((o) => ({ label: `${o.op}${o.layer ? `${t.common.sep}${o.layer}` : ""}`, value: o.n }))} /></div>
          </div>
        </>
      )}
    </>
  );
}

// ---------- requests ----------
const PAGE = 100;
function Requests({ filter, fkey, bots, projects }: P) {
  const [offset, setOffset] = useState(0);
  const rows = useAsync(() => api.statsRequests(filter, PAGE, offset), [fkey, offset]);
  const [open, setOpen] = useState<RequestRow | null>(null);
  const detail = useAsync(() => (open ? api.statsRequestDetail(open.id) : Promise.resolve(null)), [open?.id]);
  const ui = useUi();
  const s = t.stats;
  return (
    <>
      <Err e={rows.error} />
      <div className="card">
        <Head title={s.tabs.requests}>
          <div className="spacer" />
          <ExportButton table="requests" filter={filter} ui={ui} />
          <button className="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}><Icon name="arrow-left" /> {s.newer}</button>
          <button className="ghost" disabled={(rows.data?.length ?? 0) < PAGE} onClick={() => setOffset(offset + PAGE)}>{s.older} <Icon name="arrow-right" /></button>
        </Head>
        <Table rows={rows.data ?? []} onRow={setOpen} cols={[
          { h: s.colWhen, mono: true, f: (r) => fmtTime(r.ts) },
          { h: s.colKind, f: (r) => s.threadKind[r.thread_kind] ?? r.thread_kind },
          { h: s.colModel, mono: true, f: (r) => `${r.provider}/${r.model}` },
          { h: s.colStop, f: (r) => (r.error_kind ? <span className="tag bad"><Icon name="exclamation" /> {s.errorKind[r.error_kind] ?? r.error_kind}</span> : r.stop_reason) },
          { h: s.colIn, f: (r) => fmtNum(r.input_tokens), num: true },
          { h: s.colOut, f: (r) => fmtNum(r.output_tokens), num: true },
          { h: s.colCacheR, f: (r) => fmtNum(r.cache_read_tokens), num: true },
          { h: s.colCost, f: (r) => formatCostSum([r.cost_total]), num: true },
          { h: "TTFT", f: (r) => opt(r.ttft_ms, fmtMs), num: true },
          { h: s.colDur, f: (r) => fmtMs(r.duration_ms), num: true },
          { h: s.colBreak, f: (r) => r.cache_break ?? "" },
        ]} />
      </div>
      {open && createPortal(
        <div className="drawer">
          <div className="row"><h3>{s.requestN(open.id)}</h3><div className="spacer" /><button className="ghost" aria-label={t.common.close} title={t.common.close} onClick={() => setOpen(null)}><Icon name="cross" /></button></div>
          <Err e={detail.error} />
          <dl className="kv">
            {([
              [s.colWhen, fmtTime(open.ts)],
              [s.colModel, `${open.provider}/${open.model}`],
              ["API", open.api],
              [s.colKind, s.threadKind[open.thread_kind] ?? open.thread_kind],
              [s.colBot, open.bot_id == null ? <NA /> : bots.find((b) => b.id === open.bot_id)?.name ?? s.botN(String(open.bot_id))],
              [s.colProject, open.project_id == null ? <NA /> : projects.find((x) => x.id === open.project_id)?.name ?? s.projectN(String(open.project_id))],
              [s.colThread, opt(open.thread_id, String)],
              [s.colEpoch, opt(open.epoch, String)],
              [s.colStop, open.stop_reason],
              [s.colError, open.error_kind ? `${s.errorKind[open.error_kind] ?? open.error_kind}${open.http_status ? ` (HTTP ${open.http_status})` : ""}` : t.common.none],
              [s.colRetries, fmtInt(open.retries)],
              ["TTFT", opt(open.ttft_ms, fmtMs)],
              [s.colDur, fmtMs(open.duration_ms)],
              [s.colWindow, fmtNum(open.context_window)],
              [s.colCost, formatCostSum([open.cost_total])],
              [s.withoutCache, open.cost_total == null ? t.common.unknownCost : formatCostSum([open.cost_no_cache])],
              [s.colMissCost, open.cost_total == null ? t.common.unknownCost : formatCostSum([open.cache_miss_cost])],
              [s.colBreak, open.cache_break ?? t.common.none],
            ] as [string, ReactNode][]).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
          </dl>
          <h4>{s.tokens}</h4>
          <ShareBar segments={[
            { key: "input", label: s.part.input, value: open.input_tokens, color: SHADES[0] },
            { key: "output", label: s.part.output, value: open.output_tokens, color: SHADES[1] },
            { key: "cacheRead", label: s.part.cacheRead, value: open.cache_read_tokens, color: SHADES[2] },
            { key: "cacheWrite", label: s.part.cacheWrite, value: open.cache_write_tokens, color: SHADES[3] },
          ]} />
          <h4>{s.cost}</h4>
          {open.cost_total == null || [open.cost_input, open.cost_output, open.cost_cache_read, open.cost_cache_write].some((v) => v == null) ? formatCostSum([open.cost_total]) : <ShareBar fmt={fmtUsd} segments={[
            { key: "input", label: s.part.input, value: open.cost_input!, color: SHADES[0] },
            { key: "output", label: s.part.output, value: open.cost_output!, color: SHADES[1] },
            { key: "cacheRead", label: s.part.cacheRead, value: open.cost_cache_read!, color: SHADES[2] },
            { key: "cacheWrite", label: s.part.cacheWrite, value: open.cost_cache_write!, color: SHADES[3] },
          ]} />}
          <h4>{s.contextSections}</h4>
          <Bars data={Object.entries(open.sections).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ label: k, value: v }))} />
          <h4>{s.toolCalls}</h4>
          <Table rows={detail.data?.[1] ?? []} cols={[
            { h: s.colTool, mono: true, f: (r) => r.tool },
            { h: s.colDur, f: (r) => fmtMs(r.duration_ms), num: true },
            { h: s.colArgs, f: (r) => fmtChars(r.args_chars), num: true },
            { h: s.colResult, f: (r) => fmtChars(r.result_chars), num: true },
            { h: "", f: (r) => <>{r.is_error && <span className="tag bad"><Icon name="exclamation" /> {s.error}</span>}{r.truncated && <span className="tag">{s.truncated}</span>}</> },
          ]} />
          <h4>{s.prefixHashes}</h4>
          <dl className="kv">{Object.entries(open.prefix_hashes).map(([k, v]) => <div key={k}><dt>{k}</dt><dd><code>{v.slice(0, 16)}</code></dd></div>)}</dl>
        </div>,
        document.body,
      )}
    </>
  );
}

// ---------- load ----------
/** What holds many agents back: the app's memory and the agents running (samples every 30 s), the tool calls
 *  running at once and their memory, and the waits of the commands held to so many runs. All of the app. */
function LoadView({ from, bucket }: { from: number | null; bucket: number }) {
  const r = useAsync(() => api.statsLoad(from, bucket), [from, bucket]);
  const s = t.stats.load;
  const d: Load = r.data ?? { points: [], rss_latest: null, agents_avg: null, tools: [], waits: [] };
  const pts = d.points;
  const buckets = useMemo(() => bucketAxis(from, bucket, pts.map((p) => p.ts)), [from, bucket, pts]);
  const at = useMemo(() => new Map(pts.map((p) => [p.ts, p])), [pts]);
  const every = s.every(bucket / 60_000);
  const none = <span className="muted">{s.noData}</span>;
  const noChart = (height: number) => <div className="muted chart-empty" style={{ height }}>{s.noData}</div>;
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, v) => a + v, 0);
  const keysBySum = (f: (p: (typeof pts)[number]) => Record<string, number>) => {
    const total = new Map<string, number>();
    for (const p of pts) for (const [k, v] of Object.entries(f(p))) total.set(k, (total.get(k) ?? 0) + v);
    return [...total.keys()].sort((a, b) => total.get(b)! - total.get(a)! || a.localeCompare(b));
  };
  const series = (f: (p: (typeof pts)[number]) => number | null) => buckets.map((b) => { const p = at.get(b); return p ? f(p) : null; });
  const sampled = pts.some((p) => p.rss_bytes != null);
  const kinds = keysBySum((p) => p.agents);
  const commands = keysBySum((p) => p.waits);
  const rssMax = sampled ? Math.max(...pts.map((p) => p.rss_bytes ?? 0)) : null;
  const agentsMax = sampled ? Math.max(...pts.map((p) => sum(p.agents))) : null;
  const toolsMax = pts.some((p) => p.tools > 0) ? Math.max(...pts.map((p) => p.tools)) : null;
  const heaviest = d.tools.filter((x) => x.max_peak_rss_bytes != null).sort((a, b) => b.max_peak_rss_bytes! - a.max_peak_rss_bytes!)[0];
  const runs = d.waits.reduce((a, w) => a + w.runs, 0);
  const waited = d.waits.reduce((a, w) => a + w.waited, 0);
  const waitMs = d.waits.reduce((a, w) => a + w.total_ms, 0);
  const waitMax = Math.max(0, ...d.waits.map((w) => w.max_ms));
  const toolMs = d.tools.reduce((a, x) => a + x.total_ms, 0);
  const kindName = (k: string) => s.kinds[k] ?? t.stats.threadKind[k] ?? k;
  return (
    <>
      <Err e={r.error} />
      <div className="stat-grid">
        <Stat label={s.rssMax} v={rssMax == null ? none : fmtBytes(rssMax)} sub={d.rss_latest == null ? undefined : s.latest(fmtBytes(d.rss_latest))} />
        <Stat label={s.agentsMax} v={agentsMax == null ? none : fmtInt(agentsMax)} sub={d.agents_avg == null ? undefined : s.avg(fmtNum(Math.round(d.agents_avg * 10) / 10))} />
        <Stat label={s.toolsMax} v={toolsMax == null ? none : fmtInt(toolsMax)} />
        <Stat label={s.toolPeakMax} v={heaviest ? fmtBytes(heaviest.max_peak_rss_bytes) : none} sub={heaviest ? <span className="mono">{heaviest.tool}</span> : undefined} />
        <Stat label={d.waits.length === 1 ? s.waitTotal(d.waits[0].command) : s.waitTotalAll} v={runs ? fmtMs(waitMs) : none}
          sub={runs === 0 ? undefined : s.waitedOf(fmtInt(runs), fmtInt(waited), fmtMs(waitMax))} />
      </div>
      <div className="card">
        <Head title={s.memory(every)} />
        {sampled ? (
          <TimeChart buckets={buckets} bucketMs={bucket} fmt={fmtBytes} total={false} height={180} series={[
            { key: "history", name: s.history, color: SHADES[2], values: series((p) => p.history_bytes ?? 0) },
            { key: "rss", name: s.rss, color: SHADES[0], values: series((p) => p.rss_bytes), kind: "line" },
          ]} />
        ) : noChart(180)}
      </div>
      <div className="card">
        <Head title={s.running(every)} />
        {sampled || toolsMax != null ? (
          <TimeChart buckets={buckets} bucketMs={bucket} fmt={fmtInt} total={false} height={160} series={[
            ...kinds.map((k, i) => ({ key: `kind:${k}`, name: kindName(k), color: PALETTE[i % PALETTE.length], values: series((p) => p.agents[k] ?? 0) })),
            { key: "tools", name: s.toolCalls, color: SHADES[0], values: series((p) => p.tools), kind: "line" as const },
          ]} />
        ) : noChart(160)}
      </div>
      <div className="card">
        <Head title={s.waits(every)} />
        {runs > 0 ? (
          <TimeChart buckets={buckets} bucketMs={bucket} fmt={fmtMs} height={130} series={
            commands.map((c, i) => ({ key: c, name: c, color: SHADES[i % SHADES.length], values: series((p) => p.waits[c] ?? 0) }))
          } />
        ) : noChart(130)}
      </div>
      <div className="card">
        <Head title={s.toolsTitle} />
        <Table rows={d.tools} empty={none} cols={[
          { h: s.colTool, mono: true, f: (x) => x.tool },
          { h: s.colCalls, f: (x) => fmtInt(x.calls), num: true },
          { h: s.colTotal, f: (x) => <CellBar fraction={toolMs ? x.total_ms / toolMs : 0}>{fmtMs(x.total_ms)}</CellBar>, num: true },
          { h: s.colMax, f: (x) => fmtMs(x.max_ms), num: true },
          { h: s.colPeakMax, f: (x) => (x.max_peak_rss_bytes == null ? none : fmtBytes(x.max_peak_rss_bytes)), num: true },
          { h: s.colPeakAvg, f: (x) => (x.avg_peak_rss_bytes == null ? none : fmtBytes(x.avg_peak_rss_bytes)), num: true },
          { h: s.colMeasured, f: (x) => fmtInt(x.measured), num: true },
        ]} />
      </div>
      <div className="card">
        <Head title={s.waitsTitle} />
        <Table rows={d.waits} empty={none} cols={[
          { h: s.colCommand, mono: true, f: (w) => w.command },
          { h: s.colRuns, f: (w) => fmtInt(w.runs), num: true },
          { h: s.colWaited, f: (w) => fmtInt(w.waited), num: true },
          { h: s.colWaitTotal, f: (w) => fmtMs(w.total_ms), num: true },
          { h: s.colWaitAvg, f: (w) => fmtMs(w.total_ms / w.runs), num: true },
          { h: s.colWaitMax, f: (w) => fmtMs(w.max_ms), num: true },
        ]} />
      </div>
    </>
  );
}
