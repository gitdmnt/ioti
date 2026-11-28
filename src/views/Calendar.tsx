import { useEffect, useRef, useState } from "react";
import { api, type CalendarInterval, type StatsFilter } from "../api";
import { Icon, Table } from "../components";
import { dayStart, weekStart } from "../dates";
import { t } from "../i18n";
import { fmtDay, fmtHM, fmtNum, formatAggregateCost, useAsync, useNow } from "../util";
import { Heatmap } from "./Heatmap";

export type OpenTarget = (kind: "task" | "bot", id: number) => void;

const PALETTE = 6;
const ROW_H = 24;

const fmtDur = (ms: number) => {
  const m = Math.round(ms / 60_000);
  if (m < 1) return t.time.seconds(Math.max(0, Math.round(ms / 1000)));
  return m < 60 ? t.time.minutesOnly(m) : t.time.hours(Math.floor(m / 60), m % 60);
};
/** Task states come as their wire names; unknown ones are shown as is. */
const statusLabel = (s: string) => (t.taskStatus as Record<string, string>)[s] ?? s;
const kindIcon = { task: "list-check", main: "comment-alt" } as Record<string, string>;
const laneKey = (iv: CalendarInterval) => iv.bot_id ?? -1;
const laneName = (iv: CalendarInterval) => iv.bot_name ?? (iv.bot_id != null ? t.calendar.botN(iv.bot_id) : t.calendar.noBot);

type ColorBy = "project" | "bot";
function colorOf(iv: CalendarInterval, by: ColorBy) {
  if (iv.kind === "main" && by === "project") return null;
  const id = by === "project" ? (iv.project_id ?? iv.bot_id) : iv.bot_id;
  return id == null ? null : `var(--c${(Math.abs(id) % PALETTE) + 1})`;
}

const H = 3_600_000;
/** Visible hours [h0, h1) of a day: all activity in `ivs` (any day, by local time of day) padded by an hour,
 *  at least 6 hours wide. Shared by the days of a week so their axes line up. */
function fitHours(ivs: { start: number; end: number }[]): [number, number] {
  if (ivs.length === 0) return [0, 24];
  let lo = 24, hi = 0;
  for (const iv of ivs) {
    const d0 = dayStart(iv.start);
    lo = Math.min(lo, Math.floor((iv.start - d0) / H));
    // An interval reaching the next midnight (or beyond) fills the rest of the day.
    hi = Math.max(hi, iv.end >= dayStart(iv.start, 1) ? 24 : Math.ceil((iv.end - d0) / H));
  }
  lo = Math.max(0, lo - 1);
  hi = Math.min(24, Math.max(hi + 1, lo + 6));
  return [Math.max(0, Math.min(lo, hi - 6)), hi];
}

/** Greedy row packing so overlapping blocks of one lane stack instead of covering each other. */
function pack(ivs: CalendarInterval[]): [CalendarInterval, number][] {
  const ends: number[] = [];
  return [...ivs].sort((a, b) => a.start - b.start || b.end - a.end).map((iv) => {
    let row = ends.findIndex((e) => e <= iv.start);
    if (row < 0) row = ends.length;
    ends[row] = Math.max(iv.end, iv.start + 1);
    return [iv, row];
  });
}

export function Calendar({ f, onOpen }: { f: StatsFilter; onOpen?: OpenTarget }) {
  const [mode, setMode] = useState<"day" | "week">("day");
  const [anchor, setAnchor] = useState(() => dayStart(Date.now()));
  const [colorBy, setColorBy] = useState<ColorBy>("project");
  const [fit, setFit] = useState(true);
  const [sel, setSel] = useState<CalendarInterval | null>(null);
  /** The span of the heatmap cell that brought the day view here; marked until the view moves. */
  const [focus, setFocus] = useState<[number, number] | null>(null);
  const head = useRef<HTMLDivElement>(null);
  const now = useNow(60_000);
  const from = mode === "day" ? anchor : weekStart(anchor);
  const to = mode === "day" ? dayStart(from, 1) : dayStart(from, 7);
  const live = now >= from && now < to;
  const data = useAsync(() => api.statsCalendar(from, to), [from, to, live ? now : 0]);
  useEffect(() => setSel(null), [from, to]);

  const ivs = (data.data ?? []).filter(
    (iv) => (f.bot_id == null || iv.bot_id === f.bot_id) && (f.project_id == null || iv.project_id === f.project_id),
  );
  const go = (a: number, m = mode) => { setAnchor(a); setMode(m); setFocus(null); };
  const step = (n: number) => go(dayStart(anchor, n * (mode === "day" ? 1 : 7)));
  const pick = (day: number, span: [number, number] | null) => {
    go(dayStart(day), "day");
    setFocus(span);
    head.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  const shown = mode === "day" && focus && focus[0] >= from && focus[0] < to ? focus : null;
  const days = mode === "day" ? [from] : Array.from({ length: 7 }, (_, i) => dayStart(from, i));
  const hours = fit ? fitHours(shown ? [...ivs, { start: shown[0], end: shown[1] }] : ivs) : ([0, 24] as [number, number]);
  const projects = new Map<number, string>();
  ivs.forEach((iv) => iv.project_id != null && projects.set(iv.project_id, iv.project_name ?? `#${iv.project_id}`));

  return (
    <>
      <Heatmap f={f} onPick={pick} />
      <div className="row wrap" ref={head}>
        <div className="tabs" role="tablist">
          {(["day", "week"] as const).map((m) => <button key={m} role="tab" aria-selected={mode === m} onClick={() => go(anchor, m)}>{t.calendar.modes[m]}</button>)}
        </div>
        <button className="ghost" aria-label={t.calendar.previous} title={t.calendar.previous} onClick={() => step(-1)}><Icon name="angle-left" /></button>
        <button className="ghost" onClick={() => go(dayStart(Date.now()))}>{t.calendar.today}</button>
        <button className="ghost" aria-label={t.calendar.next} title={t.calendar.next} onClick={() => step(1)}><Icon name="angle-right" /></button>
        <h4 className="cal-title">{mode === "day" ? fmtDay(from) : t.calendar.weekRange(fmtDay(from), fmtDay(dayStart(to, -1)))}</h4>
        <div className="spacer" />
        <div className="tabs" role="tablist" aria-label={t.calendar.hours}>
          <button role="tab" aria-selected={fit} title={t.calendar.fitTitle} onClick={() => setFit(true)}>{t.calendar.fit}</button>
          <button role="tab" aria-selected={!fit} onClick={() => setFit(false)}>{t.calendar.allDay}</button>
        </div>
        <span className="muted small">{t.calendar.colourBy}</span>
        <div className="tabs" role="tablist">
          {(["project", "bot"] as const).map((c) => <button key={c} role="tab" aria-selected={colorBy === c} onClick={() => setColorBy(c)}>{t.calendar.colorBy[c]}</button>)}
        </div>
      </div>
      {data.error && <div className="error">{data.error}</div>}
      <div className="card cal">
        {days.map((d) => (
          <DayLanes key={d} day={d} hours={hours} ivs={ivs} now={now} colorBy={colorBy} sel={sel} onSel={setSel} heading={mode === "week"} focus={shown} />
        ))}
        <div className="legend">
          {colorBy === "project" && [...projects].map(([id, name]) => <span key={id}><i style={{ background: `var(--c${(id % PALETTE) + 1})` }} /> {name}</span>)}
          <span><Icon name="list-check" /> {t.calendar.task}</span>
          <span><Icon name="comment-alt" /> {t.calendar.mainThread}</span>
          <span className="muted">{t.calendar.localTime}</span>
        </div>
      </div>
      {sel && <Detail iv={sel} onOpen={onOpen} onClose={() => setSel(null)} />}
      <Table rows={ivs} onRow={setSel} cols={[
        { h: t.calendar.colDate, f: (r) => fmtDay(r.start) },
        { h: t.calendar.colTime, f: (r) => t.calendar.span(fmtHM(r.start), r.running && r.end >= now - 60_000 ? t.calendar.now : fmtHM(r.end)) },
        { h: t.calendar.colBot, f: laneName },
        { h: t.calendar.colProject, f: (r) => r.project_name ?? "" },
        { h: t.calendar.colKind, f: (r) => <span title={r.kind}><Icon name={kindIcon[r.kind] ?? "clock"} /> {t.calendar.kind[r.kind] ?? r.kind}</span> },
        { h: t.calendar.colTitle, f: (r) => r.title },
        { h: t.calendar.colDuration, f: (r) => fmtDur(r.end - r.start), num: true },
        { h: t.calendar.colStatus, f: (r) => (r.running ? <span className="tag state-running">{t.calendar.running}</span> : r.status === "failed" ? <span className="tag bad">{statusLabel(r.status)}</span> : statusLabel(r.status)) },
        { h: t.calendar.colCost, f: (r) => formatAggregateCost(r.cost, r.requests, r.cost_unknown_count), num: true },
      ]} />
    </>
  );
}

function DayLanes({ day: d0, hours, ivs, now, colorBy, sel, onSel, heading, focus }: {
  day: number; hours: [number, number]; ivs: CalendarInterval[]; now: number; colorBy: ColorBy;
  sel: CalendarInterval | null; onSel: (iv: CalendarInterval) => void; heading: boolean; focus: [number, number] | null;
}) {
  const at = (h: number) => new Date(new Date(d0).setHours(h)).getTime();
  const from = at(hours[0]);
  const to = hours[1] === 24 ? dayStart(d0, 1) : at(hours[1]);
  const span = to - from;
  const pct = (ms: number) => `${((ms - from) / span) * 100}%`;
  const day = ivs
    .filter((iv) => iv.end > from && iv.start < to || (iv.start === iv.end && iv.start >= from && iv.start < to))
    .map((iv) => ({ ...iv, start: Math.max(iv.start, from), end: Math.min(iv.end, to) }));
  const lanes = new Map<number, CalendarInterval[]>();
  day.forEach((iv) => lanes.set(laneKey(iv), [...(lanes.get(laneKey(iv)) ?? []), iv]));
  const width = hours[1] - hours[0];
  const every = width <= 8 ? 1 : width <= 16 ? 2 : 3;
  const ticks = Array.from({ length: Math.ceil(width / every) }, (_, i) => at(hours[0] + i * every));
  const band = focus && <span className="cal-focus" style={{ left: pct(focus[0]), width: `${((Math.min(focus[1], to) - focus[0]) / span) * 100}%` }} />;
  const isSel = (iv: CalendarInterval) => sel != null && sel.kind === iv.kind && sel.span_start === iv.span_start && sel.task_id === iv.task_id && sel.bot_id === iv.bot_id;

  return (
    <section className="cal-day">
      {heading && <div className="cal-day-head">{fmtDay(d0)}</div>}
      <div className="cal-row cal-axis">
        <div className="cal-lane-name" />
        <div className="cal-track">
          {band}
          {ticks.map((ms) => <span key={ms} className="cal-tick" style={{ left: pct(ms) }}>{fmtHM(ms)}</span>)}
        </div>
      </div>
      {lanes.size === 0 && <div className="muted small cal-empty">{t.calendar.noActivity}</div>}
      {[...lanes].map(([key, list]) => {
        const packed = pack(list);
        const rows = Math.max(1, ...packed.map(([, r]) => r + 1));
        return (
          <div key={key} className="cal-row">
            <div className="cal-lane-name" title={laneName(list[0])}>{laneName(list[0])}</div>
            <div className="cal-track lane" style={{ height: rows * ROW_H + 4 }}>
              {ticks.map((ms) => <span key={ms} className="cal-grid" style={{ left: pct(ms) }} />)}
              {band}
              {now >= from && now < to && <span className="cal-now" style={{ left: pct(now) }} />}
              {packed.map(([iv, row], i) => {
                const c = colorOf(iv, colorBy);
                const label = [iv.title, iv.kind !== "main" ? iv.project_name : null].filter(Boolean).join("  ");
                return (
                  <button
                    key={i}
                    className={`cal-block kind-${iv.kind} ${iv.running ? "running" : ""} ${isSel(iv) ? "selected" : ""}`}
                    style={{ left: pct(iv.start), width: `${((iv.end - iv.start) / span) * 100}%`, top: row * ROW_H + 2, ...(c ? { "--cal-c": c } : {}) } as React.CSSProperties}
                    title={`${label}\n${t.calendar.span(fmtHM(iv.span_start), iv.running ? t.calendar.now : fmtHM(iv.span_end))} (${fmtDur(iv.span_end - iv.span_start)})`}
                    onClick={() => onSel(iv)}
                  >
                    <Icon name={kindIcon[iv.kind] ?? "clock"} /> {iv.title}
                    {iv.kind !== "main" && iv.project_name && <span className="muted"> {iv.project_name}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </section>
  );
}

function Detail({ iv, onOpen, onClose }: { iv: CalendarInterval; onOpen?: OpenTarget; onClose: () => void }) {
  const sameDay = dayStart(iv.span_start) === dayStart(iv.span_end);
  const range = t.calendar.spanLong(`${fmtDay(iv.span_start)} ${fmtHM(iv.span_start)}`, iv.running ? t.calendar.now : `${sameDay ? "" : `${fmtDay(iv.span_end)} `}${fmtHM(iv.span_end)}`);
  const link: [string, "task" | "bot", number] | null =
    iv.task_id != null ? [t.calendar.openTask, "task", iv.task_id]
    : iv.bot_id != null && iv.bot_name != null ? [t.calendar.openBot, "bot", iv.bot_id] : null;
  const rows: [string, string][] = [
    [t.calendar.rowKind, iv.kind === "main" ? t.calendar.mainSession : t.calendar.task],
    [t.calendar.rowTime, range],
    [t.calendar.rowDuration, fmtDur(iv.span_end - iv.span_start)],
    [t.calendar.rowBot, laneName(iv)],
    [t.calendar.rowProject, iv.project_name ?? "—"],
    [t.calendar.rowStatus, iv.running ? t.calendar.runningStatus(iv.status ? statusLabel(iv.status) : t.calendar.active) : iv.status ? statusLabel(iv.status) : "—"],
    [t.calendar.rowModel, [iv.model, iv.role && t.calendar.role(iv.role)].filter(Boolean).join(", ") || "—"],
    [t.calendar.rowRequests, fmtNum(iv.requests)],
    [t.calendar.rowTokens, `${fmtNum(iv.input_tokens)} / ${fmtNum(iv.output_tokens)}`],
    [t.calendar.rowCost, formatAggregateCost(iv.cost, iv.requests, iv.cost_unknown_count)],
  ];
  return (
    <div className="card cal-detail">
      <div className="row">
        <Icon name={kindIcon[iv.kind] ?? "clock"} />
        <h4>{iv.title}</h4>
        <div className="spacer" />
        {link && onOpen && <button onClick={() => onOpen(link[1], link[2])}><Icon name="arrow-right" /> {link[0]}</button>}
        <button className="ghost" aria-label={t.common.close} title={t.common.close} onClick={onClose}><Icon name="cross" /></button>
      </div>
      <dl className="kv">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
      {iv.kind === "task" && <div className="muted small">{t.calendar.taskNote}</div>}
    </div>
  );
}
