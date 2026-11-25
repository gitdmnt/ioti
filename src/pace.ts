// Pace of a subscription quota window: where even use would put the meter now, and the hour or day
// divisions of the bar. Pure (no window, no i18n) so `bun test` can load it.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** More divisions than this crowd a 50px bar; such windows get the pace marker only. */
const MAX_SEGMENTS = 14;

export interface WindowSpan {
  start: number;
  length: number;
  /** Equal parts the bar is cut into (hours of a 5h window, days of a week); 0 = no divisions. */
  segments: number;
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
  const fixed = (length: number, segments: number): WindowSpan => ({ start: resetsAt - length, length, segments: segments <= MAX_SEGMENTS ? segments : 0 });
  if (/(^|-)weekly($|-)/.test(window)) return fixed(7 * DAY, 7);
  if (/(^|-)monthly($|-)/.test(window)) {
    const start = monthBefore(resetsAt);
    // ponytail: a month gets no divisions; one per day would be ~30 lines on a narrow bar.
    return { start, length: resetsAt - start, segments: 0 };
  }
  const n = /(?:^|-)(\d+)([hd])$/.exec(window);
  if (n && Number(n[1]) > 0) return fixed(Number(n[1]) * (n[2] === "h" ? HOUR : DAY), Number(n[1]));
  return null;
}

export interface Pace {
  /** Fraction of the window that has passed, 0..1: where even use would put the meter. */
  elapsed: number;
  elapsedMs: number;
  leftMs: number;
  length: number;
  /** Division positions as fractions of the bar (4 for 5h, 6 for a week). */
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
  const ticks = Array.from({ length: Math.max(0, span.segments - 1) }, (_, i) => (i + 1) / span.segments);
  return { elapsed, elapsedMs, leftMs: resetsAt - now, length: span.length, ticks, delta: used - elapsed };
}

/** The delta in whole percent points: `ahead` of even use, `behind` it (room left), or `even`. */
export function paceDelta(delta: number): { side: "ahead" | "behind" | "even"; points: number } {
  const points = Math.round(Math.abs(delta) * 100);
  return { side: points === 0 ? "even" : delta > 0 ? "ahead" : "behind", points };
}
