import { describe, expect, test } from "bun:test";
import { aggregateCosts, formatCosts, sumCosts } from "./cost";

describe("sumCosts", () => {
  test("keeps free and paid amounts known", () => {
    expect(sumCosts([0, 1.5])).toEqual({ known: 1.5, knownCount: 2, unknown: 0 });
    expect(sumCosts([0])).toEqual({ known: 0, knownCount: 1, unknown: 0 });
  });
  test("distinguishes unknown from zero and preserves the known part", () => {
    expect(sumCosts([null, undefined])).toEqual({ known: 0, knownCount: 0, unknown: 2 });
    expect(sumCosts([0, null])).toEqual({ known: 0, knownCount: 1, unknown: 1 });
    expect(sumCosts([2, null, 3])).toEqual({ known: 5, knownCount: 2, unknown: 1 });
  });
  test("an empty sum has no unknown amount", () => {
    expect(sumCosts([])).toEqual({ known: 0, knownCount: 0, unknown: 0 });
  });
});

test("formats free, unknown and partially unknown amounts distinctly", () => {
  const format = (values: (number | null)[]) => formatCosts(values, (v) => `$${v.toFixed(2)}`, "不明", (v, n) => `${v} 不明${n}件を除く`);
  expect(format([0])).toBe("$0.00");
  expect(format([null])).toBe("不明");
  expect(format([0, null])).toBe("$0.00 不明1件を除く");
  expect(format([2, null])).toBe("$2.00 不明1件を除く");
});

test("aggregate counts distinguish a free known amount from an entirely unknown sum", () => {
  expect(aggregateCosts(0, 2, 2)).toEqual([null]);
  expect(aggregateCosts(0, 2, 1)).toEqual([0, null]);
  expect(aggregateCosts(4, 5, 3)).toEqual([4, null, null, null]);
  expect(aggregateCosts(4, 2, 1)).toEqual([4, null]);
  expect(aggregateCosts(0, 1, 0)).toEqual([0]);
  expect(aggregateCosts(0, 0, undefined)).toEqual([0]);
  expect(aggregateCosts(null, 2, undefined)).toEqual([null]);
});

test("formats aggregate responses with and without known amounts", () => {
  const show = (known: number | null, requests: number, unknown?: number) =>
    formatCosts(aggregateCosts(known, requests, unknown), (v) => `$${v.toFixed(2)}`, "不明", (v, n) => `${v} 不明${n}件を除く`);
  expect(show(0, 3, 0)).toBe("$0.00");
  expect(show(0, 3, 3)).toBe("不明");
  expect(show(0, 3, 2)).toBe("$0.00 不明2件を除く");
  expect(show(4.5, 3, 1)).toBe("$4.50 不明1件を除く");
  expect(show(4.5, 400, 300)).toBe("$4.50 不明300件を除く");
  expect(show(null, 3)).toBe("不明");
});
