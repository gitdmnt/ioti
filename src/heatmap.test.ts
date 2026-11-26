import { describe, expect, test } from "bun:test";
import { layout, levelOf } from "./heatmap";

const MIN = 60_000;
const fmt = { day: (ms: number) => String(new Date(ms).getDate()), month: (ms: number) => String(new Date(ms).getMonth() + 1), weekdays: ["M", "", "W", "", "F", "", ""] };
// A Wednesday, local time.
const wed = new Date(2026, 10, 25).getTime();

/** Every cell's start placed in the grid, with no two cells in one place. */
function placed(l: ReturnType<typeof layout>) {
  const at = l.edges.slice(0, -1).map((s) => l.pos(s));
  expect(new Set(at.map(([r, c]) => `${r},${c}`)).size).toBe(at.length);
  for (const [r, c] of at) {
    expect(r >= 0 && r < l.rows && c >= 0 && c < l.cols).toBe(true);
  }
  return at;
}

describe("layout", () => {
  test("24 hours: 5-minute cells, a column per hour, a row per 5 minutes", () => {
    const l = layout("day", wed, fmt);
    expect(l.edges.length - 1).toBe(288);
    expect(l.edges[1] - l.edges[0]).toBe(5 * MIN);
    expect([l.from, l.to]).toEqual([wed, new Date(2026, 10, 26).getTime()]);
    expect([l.rows, l.cols]).toEqual([12, 24]);
    const at = placed(l);
    expect(at[0]).toEqual([0, 0]);
    // 14:25 is column 14, row 5.
    expect(l.pos(wed + (14 * 60 + 25) * MIN)).toEqual([5, 14]);
    expect(at[287]).toEqual([11, 23]);
  });

  test("1 week: Monday to Sunday in 30-minute cells, a row per day", () => {
    const l = layout("week", wed, fmt);
    expect(l.from).toBe(new Date(2026, 10, 23).getTime());
    expect(l.edges.length - 1).toBe(7 * 48);
    expect(l.edges[1] - l.edges[0]).toBe(30 * MIN);
    expect([l.rows, l.cols]).toEqual([7, 48]);
    placed(l);
    expect(l.side[2].text).toBe("25");
    // Wednesday 10:30 is row 2, column 21.
    expect(l.pos(wed + 10.5 * 60 * MIN)).toEqual([2, 21]);
  });

  test("30 days: a cell per day ending on the anchor, weekdays down and weeks across", () => {
    const l = layout("month", wed, fmt);
    expect(l.edges.length - 1).toBe(30);
    expect(l.edges[0]).toBe(new Date(2026, 9, 27).getTime());
    expect(l.to).toBe(new Date(2026, 10, 26).getTime());
    const at = placed(l);
    // 27 Oct 2026 is a Tuesday in the first column; the anchor, a Wednesday, in the last.
    expect(at[0]).toEqual([1, 0]);
    expect(at[29]).toEqual([2, l.cols - 1]);
    expect(l.cols).toBe(5);
    // October in the first column gives way to November, which starts in it; then no other month.
    expect(l.top).toEqual([{ at: 0, text: "11" }]);
    expect(l.side.map((x) => [x.at, x.text])).toEqual([[0, "M"], [2, "W"], [4, "F"]]);
  });
});

describe("levelOf", () => {
  test("zero is level 0; non-zero values take their quarter, the largest is 4", () => {
    const nz = [1, 2, 3, 4, 5, 6, 7, 8];
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8].map((v) => levelOf(v, nz))).toEqual([0, 1, 1, 2, 2, 3, 3, 4, 4]);
    expect(levelOf(5, [5])).toBe(4);
    expect([levelOf(1, [1, 9]), levelOf(9, [1, 9])]).toEqual([2, 4]);
    // Ties share a level.
    expect(levelOf(2, [2, 2, 2, 7])).toBe(3);
  });
});
