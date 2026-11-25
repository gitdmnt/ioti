// Pace of a subscription quota window: where even use would put the meter now, and the hour or day
// divisions of the bar. Pure (no window, no i18n) so `bun test` can load it.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** More divisions than this crowd a 50px bar; such windows get the pace marker only. */
const MAX_SEGMENTS = 14;

export interface WindowSpan {
  start: number;
  length: number;
  /** Distance between the bar's divisions (an hour of 5h, a day of a week, a week of a month); 0 = none. */
  tickEvery: number;
}

/** The same day and time one calendar month (UTC) before `resetsAt`, clamped to the shorter month. */
function monthBefore(resetsAt: number): number {
  const d = new Date(resetsAt);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Date.UTC(y, m - 1, Math.min(d.getUTCDate(), lastDay), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

/** The window a quota name stands for (`5h`, `weekly`, `weekly-fable`, `gpt-…-5h`, `7d`, `monthly-premium`),
 *  ending at `resetsAt`; null when the name does not say how long it is. */
export function windowSpan(window: string, resetsAt: number): WindowSpan | null {
  const span = (length: number, step: number): WindowSpan => ({ start: resetsAt - length, length, tickEvery: length / step <= MAX_SEGMENTS ? step : 0 });
  if (/(^|-)weekly($|-)/.test(window)) return span(7 * DAY, DAY);
  // A month (28 to 31 days) is cut into weeks from its start; the last part is the remainder.
  if (/(^|-)monthly($|-)/.test(window)) return span(resetsAt - monthBefore(resetsAt), 7 * DAY);
  const n = /(?:^|-)(\d+)([hd])$/.exec(window);
  if (n && Number(n[1]) > 0) {
    const unit = n[2] === "h" ? HOUR : DAY;
    return span(Number(n[1]) * unit, unit);
  }
  return null;
}

export interface Pace {
  /** Fraction of the window that has passed, 0..1: where even use would put the meter. */
  elapsed: number;
  elapsedMs: number;
  leftMs: number;
  length: number;
  /** Division positions as fractions of the bar (4 for 5h, 6 for a week, 4 for most months). */
  ticks: number[];
  /** used minus elapsed: positive = ahead of even use (burning faster), negative = room to spare. */
  delta: number;
}

/** Pace of one window at `now`; null without a reset time, for an unknown length, or once it has reset. */
export function quotaPace(window: string, used: number, resetsAt: number | null | undefined, now: number): Pace | null {
  if (resetsAt == null || resetsAt <= now) return null;
  const span = windowSpan(window, resetsAt);
  if (!span || span.length <= 0) return null;
  const elapsedMs = Math.min(span.length, Math.max(0, now - span.start));
  const elapsed = elapsedMs / span.length;
  const ticks: number[] = [];
  // The 1-minute margin keeps a 28-day month from drawing a tick on its own end.
  for (let at = span.tickEvery; span.tickEvery > 0 && at < span.length - 60_000; at += span.tickEvery) ticks.push(at / span.length);
  return { elapsed, elapsedMs, leftMs: resetsAt - now, length: span.length, ticks, delta: used - elapsed };
}

/** The delta in whole percent points, from the rounded percentages so it matches "even 43%, actual 54%":
 *  `ahead` of even use, `behind` it (room left), or `even`. */
export function paceDelta(used: number, elapsed: number): { side: "ahead" | "behind" | "even"; points: number; usedPct: number; evenPct: number } {
  const usedPct = Math.round(used * 100);
  const evenPct = Math.round(elapsed * 100);
  const d = usedPct - evenPct;
  return { side: d === 0 ? "even" : d > 0 ? "ahead" : "behind", points: Math.abs(d), usedPct, evenPct };
}

/** A window the provider left out of its report, which `parse_claude` keeps as a row with nothing used and
 *  no reset (Claude `five_hour: null`). A running window always has a reset time, so this is not 0% used. */
export function unreported(q: { stale?: boolean; resets_at?: number | null; used_fraction: number; limited?: boolean }): boolean {
  return !q.stale && q.resets_at == null && q.used_fraction === 0 && !q.limited;
}
