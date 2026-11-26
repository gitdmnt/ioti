import { describe, expect, test } from "bun:test";
import type { FormQuestion } from "./api";
import { cardClosed, enterAction, focusRequests, noteOf, unanswered } from "./forms";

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

describe("report cards in the chat", () => {
  test("a harness note names its kind and report", () => {
    expect(noteOf('<harness-note kind="report" entry="12" form="7">\nReport card #12')).toEqual({ kind: "report", entry: 12 });
    expect(noteOf('<harness-note kind="answer" entry="3" form="4">\n...')).toEqual({ kind: "answer", entry: 3 });
    expect(noteOf('<harness-note kind="recall">\nMemories found for the message above')).toEqual({ kind: "recall", entry: null });
    expect(noteOf("<system-input>\nTask #1\n</system-input>")).toBeNull();
    expect(noteOf('hello <harness-note kind="report" entry="1">')).toBeNull();
  });
  test("a closed card says why it closed", () => {
    expect(cardClosed("queued", "", null)).toBeNull();
    expect(cardClosed("resolved", "db: pg", null)).toBe("answered");
    expect(cardClosed("resolved", "db: pg", "discord")).toBe("discord");
    expect(cardClosed("resolved", "superseded by #9", null)).toBe("superseded");
    expect(cardClosed("dismissed", "", null)).toBe("dismissed");
  });
});

describe("focusRequests", () => {
  test("a card already on screen takes the request at once", () => {
    const f = focusRequests();
    const shown: number[] = [];
    f.subscribe((id) => id === 3 && (shown.push(id), true));
    f.request(3);
    expect(shown).toEqual([3]);
    expect(f.take(3)).toBe(false);
  });
  test("a request waits for its card to mount, once", () => {
    const f = focusRequests();
    f.subscribe(() => false);
    f.request(5);
    expect(f.take(4)).toBe(false);
    expect(f.take(5)).toBe(true);
    expect(f.take(5)).toBe(false);
  });
  test("an unsubscribed card no longer takes requests", () => {
    const f = focusRequests();
    let n = 0;
    const off = f.subscribe(() => (n++, true));
    off();
    f.request(1);
    expect(n).toBe(0);
    expect(f.take(1)).toBe(true);
  });
});

describe("returning to the awaiting panel", () => {
  test("only when the form the user finished was the last open one", async () => {
    // The view module reads browser globals when imported; bun has none.
    const media = { matches: false, addEventListener: () => {}, removeEventListener: () => {} };
    Object.assign(globalThis, { localStorage: { getItem: () => null, setItem: () => {} }, window: { matchMedia: () => media, addEventListener: () => {} } });
    const { lastFormDone } = await import("./views/Forms");
    expect(lastFormDone([3], 3)).toBe(true);
    expect(lastFormDone([3, 4], 3)).toBe(false);
    const { formOfReport } = await import("./views/Forms");
    const forms = [{ form: { id: 7, entry_id: 2 } }, { form: { id: 8, entry_id: null } }];
    expect(formOfReport(forms, 2)).toBe(7);
    expect(formOfReport(forms, 3)).toBeUndefined();
  });
});
