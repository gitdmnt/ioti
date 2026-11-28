import { useMemo, useState } from "react";
import { api, type HeatCell, type StatsFilter } from "../api";
import { Icon } from "../components";
import { dayStart } from "../dates";
import { layout, levelOf, RANGES, SPAN, type Range } from "../heatmap";
import { locale, t } from "../i18n";
import { fmtDay, fmtHM, fmtInt, fmtNum, fmtUsd, formatAggregateCost, useAsync, useNow } from "../util";

type Metric = "agents" | "tokens" | "cost" | "requests";
const METRICS: Metric[] = ["agents", "tokens", "cost", "requests"];
const valueOf: Record<Metric, (c: HeatCell) => number> = { agents: (c) => c.agents, tokens: (c) => c.tokens, cost: (c) => c.cost ?? 0, requests: (c) => c.requests };
const fmtOf: Record<Metric, (v: number) => string> = {
  agents: (v) => new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(v),
  tokens: fmtNum,
  cost: fmtUsd,
  requests: fmtInt,
};
/** Every request of the cell has an unknown cost: nothing to color by. */
const allUnknown = (c: HeatCell) => c.requests > 0 && (c.cost_unknown_count ?? 0) >= c.requests;
/** Largest cell side (px): the 7 rows of the week and of 30 days grow toward the height of the 12 rows of 24 hours,
 *  so the calendar below moves little between ranges (the week's 48 columns are narrowed by the width first). */
const MAX_CELL: Record<Range, number> = { day: 14, week: 24, month: 24 };
const fmtShort = (ms: number) => new Date(ms).toLocaleDateString(locale, { month: "numeric", day: "numeric" });

/** Always-on activity heatmap above the calendar. `onPick`: the day of a cell, and its span in the 24-hour and week views. */
export function Heatmap({ f, onPick }: { f: StatsFilter; onPick: (day: number, span: [number, number] | null) => void }) {
  const [range, setRange] = useState<Range>("day");
  const [metric, setMetric] = useState<Metric>("agents");
  const [anchor, setAnchor] = useState(() => dayStart(Date.now()));
  const [hover, setHover] = useState<HeatCell | null>(null);
  const now = useNow(60_000);
  const lay = useMemo(() => layout(range, anchor, {
    day: (ms) => new Date(ms).toLocaleDateString(locale, { day: "numeric", weekday: "short" }),
    month: (ms) => new Date(ms).toLocaleDateString(locale, { month: "short" }),
    weekdays: t.heatmap.weekdays,
  }), [range, anchor, t]);
  const live = now >= lay.from && now < lay.to;
  const filter: StatsFilter = { bot_id: f.bot_id ?? null, project_id: f.project_id ?? null };
  const data = useAsync(() => api.statsHeatmap(filter, lay.edges), [lay, filter.bot_id, filter.project_id, live ? now : 0]);
  // Cells of the range on screen only (the previous range's stay in `data` while the next one loads).
  const cells = data.data?.[0]?.start === lay.from && data.data.length === lay.edges.length - 1 ? data.data : [];
  const value = valueOf[metric];
  const fmt = fmtOf[metric];
  const reported = cells.filter((c) => c.reported);
  const nz = reported.filter((c) => metric !== "cost" || !allUnknown(c)).map(value).filter((v) => v > 0).sort((a, b) => a - b);
  const max = nz[nz.length - 1] ?? 0;
  const step = (n: number) => setAnchor(dayStart(anchor, n * SPAN[range]));
  const when = (c: HeatCell) => (range === "month" ? fmtDay(c.start) : `${fmtDay(c.start)} ${t.calendar.span(fmtHM(c.start), fmtHM(c.end))}`);
  const read = (c: HeatCell) => `${when(c)}  ${c.reported ? `${t.heatmap.metrics[metric]} ${metric === "cost" ? formatAggregateCost(c.cost, c.requests, c.cost_unknown_count) : fmt(value(c))}` : t.heatmap.notReported}`;

  return (
    <>
      <div className="row wrap">
        <div className="tabs" role="tablist">
          {RANGES.map((r) => <button key={r} role="tab" aria-selected={range === r} onClick={() => setRange(r)}>{t.heatmap.ranges[r]}</button>)}
        </div>
        <button className="ghost" aria-label={t.calendar.previous} title={t.calendar.previous} onClick={() => step(-1)}><Icon name="angle-left" /></button>
        <button className="ghost" onClick={() => setAnchor(dayStart(Date.now()))}>{t.calendar.today}</button>
        <button className="ghost" aria-label={t.calendar.next} title={t.calendar.next} onClick={() => step(1)}><Icon name="angle-right" /></button>
        <h4 className="cal-title">{range === "day" ? fmtDay(lay.from) : t.calendar.weekRange(fmtShort(lay.from), fmtShort(dayStart(lay.to, -1)))}</h4>
        <div className="spacer" />
        <div className="tabs" role="tablist">
          {METRICS.map((m) => (
            <button key={m} role="tab" aria-selected={metric === m} title={(t.heatmap.metricsTitle as Partial<Record<Metric, string>>)[m]} onClick={() => setMetric(m)}>{t.heatmap.metrics[m]}</button>
          ))}
        </div>
      </div>
      {data.error && <div className="error">{data.error}</div>}
      <div className="card hm">
        <div className="hm-grid" style={{ "--hm-cols": lay.cols, "--hm-max": `${MAX_CELL[range]}px`, gridTemplateColumns: `max-content repeat(${lay.cols}, var(--hm-cell))`, gridTemplateRows: `auto repeat(${lay.rows}, var(--hm-cell))` } as React.CSSProperties} onPointerLeave={() => setHover(null)}>
          {lay.top.map((l) => <span key={`t${l.at}`} className="hm-label" style={{ gridRow: 1, gridColumn: l.at + 2 }}>{l.text}</span>)}
          {lay.side.map((l) => <span key={`s${l.at}`} className="hm-label hm-side" style={{ gridRow: l.at + 2, gridColumn: 1 }}>{l.text}</span>)}
          {cells.map((c) => {
            const [r, col] = lay.pos(c.start);
            return (
              <button
                key={c.start}
                className={`hm-cell ${!c.reported ? "none" : metric === "cost" && allUnknown(c) ? "unknown" : `l${levelOf(value(c), nz)}`} ${hover?.start === c.start ? "hover" : ""}`}
                style={{ gridRow: r + 2, gridColumn: col + 2 }}
                aria-label={read(c)}
                onPointerEnter={() => setHover(c)}
                onFocus={() => setHover(c)}
                onClick={() => onPick(c.start, range === "month" ? null : [c.start, c.end])}
              />
            );
          })}
        </div>
        <div className="legend">
          <span className="hm-read">{hover && read(hover)}</span>
          <div className="spacer" />
          {cells.some((c) => !c.reported) && <span className="hm-key-row"><i className="hm-key none" /> {t.heatmap.notReported}</span>}
          {metric === "cost" && cells.some((c) => c.reported && allUnknown(c)) && <span className="hm-key-row"><i className="hm-key unknown" /> {t.common.unknownCost}</span>}
          <span className="hm-key-row">
            {fmt(0)} {[0, 1, 2, 3, 4].map((l) => <i key={l} className={`hm-key l${l}`} />)} {fmt(max)}
          </span>
        </div>
      </div>
    </>
  );
}
