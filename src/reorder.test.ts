import { describe, expect, test } from "bun:test";
import { moveBefore, moveStep } from "./reorder";

describe("moveBefore", () => {
  test("before and after a target", () => {
    expect(moveBefore([1, 2, 3, 4], 4, 2)).toEqual([1, 4, 2, 3]);
    expect(moveBefore([1, 2, 3, 4], 1, 3, true)).toEqual([2, 3, 1, 4]);
    expect(moveBefore([1, 2, 3], 1, 3, true)).toEqual([2, 3, 1]);
  });
  test("no-ops", () => {
    expect(moveBefore([1, 2, 3], 2, 2)).toEqual([1, 2, 3]);
    expect(moveBefore([1, 2, 3], 9, 2)).toEqual([1, 2, 3]);
  });
});

describe("moveStep", () => {
  test("moves and clamps", () => {
    expect(moveStep([1, 2, 3], 2, -1)).toEqual([2, 1, 3]);
    expect(moveStep([1, 2, 3], 1, -1)).toEqual([1, 2, 3]);
    expect(moveStep([1, 2, 3], 3, 1)).toEqual([1, 2, 3]);
  });
  test("steps past the shown neighbour; hidden ids keep their place", () => {
    // 2 is hidden: 3 moving up lands before 1, 2 stays second to last of the others.
    expect(moveStep([1, 2, 3, 4], 3, -1, [1, 3, 4])).toEqual([3, 1, 2, 4]);
    expect(moveStep([1, 2, 3, 4], 1, 1, [1, 3, 4])).toEqual([2, 3, 1, 4]);
    expect(moveStep([1, 2, 3], 3, 1, [1, 3])).toEqual([1, 2, 3]);
    expect(moveStep([1, 2, 3], 2, 1, [1, 3])).toEqual([1, 2, 3]);
  });
});
