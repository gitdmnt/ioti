import { describe, expect, test } from "bun:test";
import type { FormQuestion } from "./api";
import { enterAction, unanswered } from "./forms";

const key = (k: Partial<Parameters<typeof enterAction>[0]>) => ({ key: "Enter", metaKey: false, ctrlKey: false, ...k });

describe("Enter in an answer form (form #34 was sent by an Enter in a free-text field)", () => {
  test("plain Enter never submits", () => {
    expect(enterAction(key({}))).toBe("block");
  });
  test("the Enter that confirms an IME conversion never submits, even with Cmd", () => {
    expect(enterAction(key({ isComposing: true }))).toBe("block");
    expect(enterAction(key({ keyCode: 229 }))).toBe("block");
    expect(enterAction(key({ metaKey: true, isComposing: true }))).toBe("block");
  });
  test("Cmd/Ctrl+Enter submits", () => {
    expect(enterAction(key({ metaKey: true }))).toBe("submit");
    expect(enterAction(key({ ctrlKey: true }))).toBe("submit");
  });
  test("other keys are left alone", () => {
    expect(enterAction(key({ key: "a" }))).toBe("none");
  });
});

describe("unanswered questions", () => {
  const q = (id: string): FormQuestion => ({ id, question: `${id}?`, options: ["a", "b"], recommended: null, reason: "", multi: false });
  test("an option or text in Other answers a question; blank text does not", () => {
    const qs = [q("rebuild_window"), q("merge_state_reset"), q("c")];
    const left = unanswered(qs, { rebuild_window: { selected: [], other: "text only" }, c: { selected: [], other: "  " } });
    expect(left.map((x) => x.id)).toEqual(["merge_state_reset", "c"]);
    expect(unanswered(qs, { rebuild_window: { selected: ["a"], other: "" }, merge_state_reset: { selected: ["b"], other: "" }, c: { selected: [], other: "x" } })).toEqual([]);
  });
});
