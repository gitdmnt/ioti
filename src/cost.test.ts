import { describe, expect, test } from "bun:test";
import { formatCosts, sumCosts } from "./cost";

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
  const format = (values: (number | null)[]) => formatCosts(values, (v) => `$${v.toFixed(2)}`, "不明", (v) => `${v} と不明な金額`);
  expect(format([0])).toBe("$0.00");
  expect(format([null])).toBe("不明");
  expect(format([0, null])).toBe("$0.00 と不明な金額");
  expect(format([2, null])).toBe("$2.00 と不明な金額");
});
