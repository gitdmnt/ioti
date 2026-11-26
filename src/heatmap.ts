// Heatmap grid above the calendar: cell edges, grid placement and colour levels (the view is views/Heatmap.tsx).
// Pure (no window, no i18n) so `bun test` can load it.
import { dayStart, weekStart } from "./dates";

export type Range = "day" | "week" | "month";
export const RANGES: Range[] = ["day", "week", "month"];
const MIN = 60_000;
/** Days to step and to show per range. */
export const SPAN: Record<Range, number> = { day: 1, week: 7, month: 30 };

/** One header label at grid column (or row) `at`, 0-based. */
interface Label { at: number; text: string }
export interface Layout { from: number; to: number; edges: number[]; rows: number; cols: number; pos: (start: number) => [number, number]; top: Label[]; side: Label[] }

/** Cell edges and grid placement. 24 hours: a column per hour, a row per 5 minutes, so time runs down then
 *  across as in GitHub's graph and the hours line up with the week below them. 1 week: a row per day, a column
 *  per 30 minutes. 30 days: GitHub's graph, a row per weekday (Monday first, as the calendar) and a column per week. */
/** Label texts: a day of the week view, the month of a 30-day column, the weekday rows (Monday first; "" for none). */
export interface LabelFmt { day: (ms: number) => string; month: (ms: number) => string; weekdays: string[] }

export function layout(range: Range, anchor: number, fmt: LabelFmt): Layout {
  const hourLabels = (per: number) => Array.from({ length: 8 }, (_, i) => ({ at: i * 3 * per, text: String(i * 3) }));
  if (range === "day") {
    const from = anchor, to = dayStart(from, 1);
    const edges: number[] = [];
    for (let e = from; e < to; e += 5 * MIN) edges.push(e);
    edges.push(to);
    return {
      from, to, edges, rows: 12, cols: 24,
      pos: (s) => { const d = new Date(s); return [d.getMinutes() / 5, d.getHours()]; },
      top: hourLabels(1),
      side: [0, 15, 30, 45].map((m) => ({ at: m / 5, text: `:${String(m).padStart(2, "0")}` })),
    };
  }
  if (range === "week") {
    const from = weekStart(anchor), to = dayStart(from, 7);
    const days = Array.from({ length: 7 }, (_, i) => dayStart(from, i));
    const edges: number[] = [];
    for (let e = from; e < to; e += 30 * MIN) edges.push(e);
    edges.push(to);
    return {
      from, to, edges, rows: 7, cols: 48,
      pos: (s) => { const d = new Date(s); return [days.filter((x) => x <= s).length - 1, d.getHours() * 2 + Math.floor(d.getMinutes() / 30)]; },
      top: hourLabels(2),
      side: days.map((d, i) => ({ at: i, text: fmt.day(d) })),
    };
  }
  const to = dayStart(anchor, 1), from = dayStart(anchor, -(SPAN.month - 1));
  const edges = Array.from({ length: SPAN.month + 1 }, (_, i) => dayStart(from, i));
  const w0 = weekStart(from);
  const col = (s: number) => Math.round((weekStart(s) - w0) / (7 * 24 * 60 * MIN));
  const top: Label[] = [];
  edges.slice(0, -1).forEach((s, i) => {
    if (i === 0 || new Date(s).getDate() === 1) top.push({ at: col(s), text: fmt.month(s) });
  });
  return {
    from, to, edges, rows: 7, cols: col(to - 1) + 1,
    pos: (s) => [(new Date(s).getDay() + 6) % 7, col(s)],
    // The first column's month gives way to a month starting within the next two columns.
    top: top.filter((_, i) => i > 0 || top.length < 2 || top[1].at > 2),
    side: fmt.weekdays.map((text, at) => ({ at, text })).filter((l) => l.text),
  };
}

/** Level 0 to 4: 0 is nothing; a non-zero value takes the quarter of the range's non-zero values (sorted in `nz`)
 *  it reaches (GitHub's way), so a quiet day still shows its shape and the largest value is always level 4. */
export function levelOf(v: number, nz: number[]) {
  if (v <= 0) return 0;
  let below = 0;
  while (below < nz.length && nz[below] <= v) below++;
  return Math.max(1, Math.ceil((4 * below) / nz.length));
}

