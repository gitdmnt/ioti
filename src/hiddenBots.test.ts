import { describe, expect, test } from "bun:test";
import { afterHide } from "./hiddenBots";

describe("afterHide", () => {
  test("the next bot, else the one before, else none", () => {
    expect(afterHide([1, 2, 3], 2)).toBe(3);
    expect(afterHide([1, 2, 3], 1)).toBe(2);
    expect(afterHide([1, 2, 3], 3)).toBe(2);
    expect(afterHide([1], 1)).toBeNull();
  });
});
