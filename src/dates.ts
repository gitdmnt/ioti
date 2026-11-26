// Local calendar days. Pure (no i18n) so `bun test` can load it.
/** Local midnight of `ms` plus `days` (Date arithmetic keeps DST days at 23 or 25 hours). */
export const dayStart = (ms: number, days = 0) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime();
};
/** Monday of the local week. */
export const weekStart = (ms: number) => dayStart(ms, -((new Date(ms).getDay() + 6) % 7));
