import { describe, expect, test } from "bun:test";
import { headEdge, tailEdge, toolGroups, type Kind } from "./toolGroups";

describe("toolGroups", () => {
  test("a run of tool and thinking rows with a tool is one group, ended by anything else", () => {
    expect(toolGroups(["tool", "thinking", "thinking", "tool", null, "tool", "tool"])).toEqual(
      ["first", "middle", "middle", "last", undefined, "first", "last"],
    );
  });
  test("a single row and a run of thinking alone are no group", () => {
    expect(toolGroups(["tool", null, "thinking", "thinking", null, "thinking"])).toEqual(Array(6).fill(undefined));
    expect(toolGroups([])).toEqual([]);
  });
  test("the stored rows and the live turn, joined by their edges, group as the whole sequence", () => {
    const cases: [Kind[], Kind[]][] = [
      [["tool"], ["thinking", "thinking"]],
      [["thinking"], ["thinking", "tool", null, "tool"]],
      [["thinking", "thinking"], ["thinking"]],
      [[null, "tool"], [null, "tool"]],
      [["tool", null], ["tool"]],
      [[], ["thinking", "tool"]],
    ];
    for (const [stored, live] of cases) {
      const whole = toolGroups([...stored, ...live]);
      expect(toolGroups([...stored, headEdge(live)]).slice(0, stored.length)).toEqual(whole.slice(0, stored.length));
      expect(toolGroups([tailEdge(stored), ...live]).slice(1)).toEqual(whole.slice(stored.length));
    }
  });
});
