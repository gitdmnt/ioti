import { describe, expect, test } from "bun:test";
import { composerKey, type KeyLike } from "./sendKey";

const k = (key: string, mods: Partial<Omit<KeyLike, "key">> = {}): KeyLike => ({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });

describe("composerKey without the slash list", () => {
  test("Cmd/Ctrl+Enter queues, with Shift it interrupts", () => {
    expect(composerKey(k("Enter", { metaKey: true }), false)).toEqual({ do: "send", mode: "queue" });
    expect(composerKey(k("Enter", { ctrlKey: true }), false)).toEqual({ do: "send", mode: "queue" });
    expect(composerKey(k("Enter", { metaKey: true, shiftKey: true }), false)).toEqual({ do: "send", mode: "interrupt" });
    expect(composerKey(k("Enter", { ctrlKey: true, shiftKey: true }), false)).toEqual({ do: "send", mode: "interrupt" });
  });
  test("plain and Shift+Enter stay newlines; other keys are the textarea's", () => {
    expect(composerKey(k("Enter"), false)).toBeNull();
    expect(composerKey(k("Enter", { shiftKey: true }), false)).toBeNull();
    for (const key of ["ArrowDown", "ArrowUp", "Tab", "Escape", "a"]) expect(composerKey(k(key), false)).toBeNull();
  });
});

describe("composerKey with the slash list open", () => {
  test("Enter and Tab take the command; with Cmd/Ctrl, Enter also sends, queued or (Shift) interrupting", () => {
    expect(composerKey(k("Enter"), true)).toEqual({ do: "take", send: null });
    expect(composerKey(k("Tab"), true)).toEqual({ do: "take", send: null });
    expect(composerKey(k("Enter", { metaKey: true }), true)).toEqual({ do: "take", send: "queue" });
    expect(composerKey(k("Enter", { ctrlKey: true }), true)).toEqual({ do: "take", send: "queue" });
    expect(composerKey(k("Enter", { metaKey: true, shiftKey: true }), true)).toEqual({ do: "take", send: "interrupt" });
  });
  test("arrows move, Esc closes, Shift+Enter, Alt+Enter and modified Tab are left alone", () => {
    expect(composerKey(k("ArrowDown"), true)).toEqual({ do: "move", by: 1 });
    expect(composerKey(k("ArrowUp"), true)).toEqual({ do: "move", by: -1 });
    expect(composerKey(k("Escape"), true)).toEqual({ do: "close" });
    expect(composerKey(k("Enter", { shiftKey: true }), true)).toBeNull();
    expect(composerKey(k("Enter", { altKey: true }), true)).toBeNull();
    expect(composerKey(k("Tab", { shiftKey: true }), true)).toBeNull();
    expect(composerKey(k("Tab", { metaKey: true }), true)).toBeNull();
  });
});
