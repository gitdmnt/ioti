import { describe, expect, test } from "bun:test";
import type { SlashEntry } from "./api";
import { acceptSlash, rankSlash, slashQuery, splitSkillInvocation, subsequenceScore } from "./slash";

const builtin = (name: string, b: SlashEntry["builtin"], takes = false): SlashEntry => ({ name, builtin: b, description: "", takes_args: takes });
const skill = (name: string, description = ""): SlashEntry => ({ name: `skill:${name}`, builtin: null, description, takes_args: true });

const ENTRIES = [
  builtin("compact", "compact", true),
  builtin("memory sync", "memory_sync"),
  builtin("settings", "settings"),
  builtin("stats", "stats"),
  builtin("usage", "usage"),
  skill("code-review", "Review a diff before merging"),
  skill("commit-message"),
  skill("tauri-command-add", "Add a Tauri command"),
];
const names = (q: string) => rankSlash(ENTRIES, q).map((e) => e.name);

describe("slashQuery", () => {
  test("only a leading slash on the first line, up to the caret", () => {
    expect(slashQuery("/", 1)).toBe("");
    expect(slashQuery("/comp", 5)).toBe("comp");
    expect(slashQuery("/comp", 3)).toBe("co");
    expect(slashQuery("/memory s", 9)).toBe("memory s");
    expect(slashQuery(" /comp", 6)).toBeNull();
    expect(slashQuery("hi /comp", 8)).toBeNull();
    expect(slashQuery("/comp\nmore", 10)).toBeNull();
    expect(slashQuery("/comp", 0)).toBeNull();
    expect(slashQuery("", 0)).toBeNull();
  });
});

describe("rankSlash", () => {
  test("an empty query lists everything in the core's order", () => {
    expect(names("")).toEqual(ENTRIES.map((e) => e.name));
  });
  test("prefixes first, in order; skills match by their bare name and its parts", () => {
    expect(names("s")[0]).toBe("settings");
    expect(names("s").slice(0, 3)).toEqual(["settings", "stats", "skill:code-review"]);
    expect(names("co")[0]).toBe("compact");
    expect(names("co").slice(1, 3)).toEqual(["skill:code-review", "skill:commit-message"]);
    expect(names("review")[0]).toBe("skill:code-review");
    expect(names("command")[0]).toBe("skill:tauri-command-add");
    expect(names("skill:t")[0]).toBe("skill:tauri-command-add");
    expect(names("memory s")).toEqual(["memory sync"]);
  });
  test("a description matches by substring, below every name", () => {
    expect(names("merging")).toEqual(["skill:code-review"]);
    expect(names("diff")).toEqual(["skill:code-review"]);
  });
  test("text after a command matches nothing, so the list closes", () => {
    expect(names("compact keep the plan")).toEqual([]);
    expect(names("skill:code-review the diff")).toEqual([]);
    expect(names("zzz")).toEqual([]);
  });
  test("case does not matter", () => {
    expect(names("COMP")[0]).toBe("compact");
  });
});

test("subsequenceScore follows omp", () => {
  expect(subsequenceScore("abc", "abc")).toBe(100);
  expect(subsequenceScore("ab", "abc")).toBe(80);
  expect(subsequenceScore("bc", "abc")).toBe(60);
  expect(subsequenceScore("ac", "abc")).toBe(35);
  expect(subsequenceScore("ace", "abcde")).toBe(30);
  expect(subsequenceScore("x", "abc")).toBe(0);
});

describe("acceptSlash", () => {
  test("replaces the typed name; a command that takes text gets a space", () => {
    expect(acceptSlash("/co", 3, ENTRIES[0])).toEqual({ text: "/compact ", caret: 9 });
    expect(acceptSlash("/se", 3, ENTRIES[2])).toEqual({ text: "/settings", caret: 9 });
    expect(acceptSlash("/rev", 4, ENTRIES[5])).toEqual({ text: "/skill:code-review ", caret: 19 });
  });
  test("keeps what follows the name", () => {
    expect(acceptSlash("/re the diff", 3, ENTRIES[5])).toEqual({ text: "/skill:code-review the diff", caret: 19 });
    expect(acceptSlash("/review\nmore", 3, ENTRIES[5])).toEqual({ text: "/skill:code-review \nmore", caret: 19 });
  });
});

describe("splitSkillInvocation", () => {
  test("the loaded skill and the message as typed", () => {
    const text = '<skill-invocation name="greet">\n[IMPORTANT: …]\n\n# Skill `greet`\nBody\n</skill-invocation>\n\n/skill:greet Taro';
    expect(splitSkillInvocation(text)).toEqual({ name: "greet", skill: "[IMPORTANT: …]\n\n# Skill `greet`\nBody", typed: "/skill:greet Taro" });
  });
  test("other messages are not", () => {
    expect(splitSkillInvocation("hello")).toBeNull();
    expect(splitSkillInvocation('<skill-invocation name="x">\nno end')).toBeNull();
  });
});
