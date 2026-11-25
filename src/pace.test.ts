import { describe, expect, test } from "bun:test";
import { paceDelta, quotaPace, unreported, windowSpan } from "./pace";

const H = 3_600_000;
const D = 24 * H;
const reset = Date.UTC(2026, 11, 2, 9, 0, 0);

describe("windowSpan", () => {
  test("known lengths", () => {
    expect(windowSpan("5h", reset)).toEqual({ start: reset - 5 * H, length: 5 * H, tickEvery: H });
    expect(windowSpan("weekly", reset)).toEqual({ start: reset - 7 * D, length: 7 * D, tickEvery: D });
    expect(windowSpan("weekly-fable", reset)?.tickEvery).toBe(D);
    expect(windowSpan("gpt-5-5-codex-spark-5h", reset)?.length).toBe(5 * H);
    expect(windowSpan("gpt-5-5-codex-spark-weekly", reset)?.length).toBe(7 * D);
    expect(windowSpan("3d", reset)).toEqual({ start: reset - 3 * D, length: 3 * D, tickEvery: D });
    expect(windowSpan("30d", reset)?.tickEvery).toBe(0);
  });

  test("monthly runs from the same day of the previous month", () => {
    expect(windowSpan("monthly-premium", Date.UTC(2026, 11, 1))).toEqual({ start: Date.UTC(2026, 10, 1), length: 30 * D, tickEvery: 7 * D });
    expect(windowSpan("monthly", Date.UTC(2027, 0, 1))?.length).toBe(31 * D);
    // A Mar 31 reset: the month before is clamped to Feb 28.
    expect(windowSpan("monthly", Date.UTC(2027, 2, 31))?.start).toBe(Date.UTC(2027, 1, 28));
  });

  test("names without a length", () => {
    expect(windowSpan("gemini-2.5-pro", reset)).toBeNull();
    expect(windowSpan("primary", reset)).toBeNull();
  });
});

describe("quotaPace", () => {
  test("5h: four hourly ticks and the even-use position", () => {
    const p = quotaPace("5h", 0.5, reset, reset - 3 * H)!;
    expect(p.ticks).toEqual([0.2, 0.4, 0.6, 0.8]);
    expect(p.elapsed).toBeCloseTo(0.4);
    expect(p.elapsedMs).toBe(2 * H);
    expect(p.leftMs).toBe(3 * H);
    expect(p.delta).toBeCloseTo(0.1);
  });

  test("weekly: six daily ticks", () => {
    const p = quotaPace("weekly", 0.15, reset, reset - 5.25 * D)!;
    expect(p.ticks).toHaveLength(6);
    expect(p.ticks[0]).toBeCloseTo(1 / 7);
    expect(p.elapsed).toBeCloseTo(0.25);
    expect(p.delta).toBeCloseTo(-0.1);
  });

  test("moves with the clock", () => {
    const a = quotaPace("5h", 0.2, reset, reset - 4 * H)!;
    const b = quotaPace("5h", 0.2, reset, reset - 4 * H + 60_000)!;
    expect(b.elapsed).toBeGreaterThan(a.elapsed);
    expect(b.leftMs).toBe(a.leftMs - 60_000);
  });

  test("no pace without a reset, past the reset, or for an unknown window", () => {
    expect(quotaPace("5h", 0, null, reset)).toBeNull();
    expect(quotaPace("5h", 0.3, reset, reset)).toBeNull();
    expect(quotaPace("gemini-2.5-pro", 0.3, reset, reset - H)).toBeNull();
  });

  test("a reset further away than the window clamps to its start", () => {
    expect(quotaPace("5h", 0, reset, reset - 6 * H)!.elapsed).toBe(0);
  });

  test("monthly: a tick every week from the start", () => {
    const p = quotaPace("monthly-premium", 0.5, Date.UTC(2026, 11, 1), Date.UTC(2026, 10, 16))!;
    expect(p.ticks).toEqual([7 / 30, 14 / 30, 21 / 30, 28 / 30]);
    expect(p.elapsed).toBeCloseTo(0.5);
    // February 2027 is exactly four weeks: no tick on the bar's end.
    expect(quotaPace("monthly", 0, Date.UTC(2027, 2, 1), Date.UTC(2027, 1, 10))!.ticks).toEqual([0.25, 0.5, 0.75]);
  });
});

test("paceDelta: points between the rounded percentages", () => {
  expect(paceDelta(0.54, 0.43)).toEqual({ side: "ahead", points: 11, usedPct: 54, evenPct: 43 });
  expect(paceDelta(0.1, 0.3)).toEqual({ side: "behind", points: 20, usedPct: 10, evenPct: 30 });
  expect(paceDelta(0.304, 0.296)).toEqual({ side: "even", points: 0, usedPct: 30, evenPct: 30 });
  // 17% used one day into a week (even 14%) is 3 points ahead, not "17 / 14 = 21% more".
  expect(paceDelta(0.17, 1 / 7)).toMatchObject({ side: "ahead", points: 3 });
});

test("unreported: nothing used, no reset, not limited", () => {
  expect(unreported({ used_fraction: 0, resets_at: null })).toBe(true);
  expect(unreported({ used_fraction: 0, resets_at: reset })).toBe(false);
  expect(unreported({ used_fraction: 0.1, resets_at: null })).toBe(false);
  expect(unreported({ used_fraction: 0, resets_at: null, stale: true })).toBe(false);
  expect(unreported({ used_fraction: 0, resets_at: null, limited: true })).toBe(false);
});
