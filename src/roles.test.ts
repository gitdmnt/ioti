import { describe, expect, test } from "bun:test";
import { BUILTIN_ROLES, roleModelKind, roleTakesEffort } from "./api";

describe("role rows and model kinds", () => {
  test("only the judge row's picker lists judge-only models", () => {
    // "judge": chat and judge-only models; "image": image models only; unset: chat models only.
    expect(BUILTIN_ROLES.map((r) => [r, roleModelKind(r)])).toEqual([
      ["default", undefined],
      ["slow", undefined],
      ["smol", undefined],
      ["image", "image"],
      ["judge", "judge"],
    ]);
    expect(roleModelKind("scribe")).toBeUndefined();
  });

  test("a judge-only model shows no effort; a chat model in the judge row does", () => {
    expect(roleTakesEffort("judge", { kind: "judge" })).toBe(false);
    expect(roleTakesEffort("judge", { kind: null })).toBe(true);
    expect(roleTakesEffort("judge", {})).toBe(true);
    // Unknown while the catalog answers: shown, as for any chat row.
    expect(roleTakesEffort("judge", null)).toBe(true);
    expect(roleTakesEffort("smol", {})).toBe(true);
    expect(roleTakesEffort("image", {})).toBe(false);
  });
});
