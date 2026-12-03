import { describe, expect, test } from "bun:test";
import { parseSay, postOf } from "./arena";

describe("arena posts", () => {
  test("an arena_say result splits into posts and notes", () => {
    const out = '<post from="Alice">\nI say yes.\n\n@Bob\n</post>\n\n<post from="Bob">\nNo.\n</post>\n\n[arena_say] `Bob` gave the floor to `Alice`.';
    expect(parseSay(out)).toEqual({
      posts: [{ from: "Alice", text: "I say yes.\n\n@Bob" }, { from: "Bob", text: "No." }],
      notes: ["[arena_say] `Bob` gave the floor to `Alice`."],
    });
  });
  test("a member's thread row is a post only when it is one", () => {
    expect(postOf('<post from="lead">\nGo.\n</post>')).toEqual({ from: "lead", text: "Go." });
    expect(postOf("# Goal\nDo it")).toBeNull();
  });
});
