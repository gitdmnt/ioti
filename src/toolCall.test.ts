import { describe, expect, test } from "bun:test";
import { toolCall } from "./toolCall";

describe("toolCall", () => {
  test("a group call reads as its action with the action's arguments", () => {
    expect(toolCall("task", { action: "create", args: { title: "T" } })).toEqual({ label: "task create", args: { title: "T" } });
    expect(toolCall("dev_server", { action: "list" })).toEqual({ label: "dev_server list", args: {} });
    expect(toolCall("schedule", { action: "create", args: { after: "10m", prompt: "p" } })).toEqual({ label: "schedule create", args: { after: "10m", prompt: "p" } });
  });
  test("a group call without an action, and any other tool, stay as they are", () => {
    expect(toolCall("memory", {})).toEqual({ label: "memory", args: {} });
    expect(toolCall("report", { action: "list" })).toEqual({ label: "report", args: { action: "list" } });
    expect(toolCall("bot_message", { to: 1, text: "hi" })).toEqual({ label: "bot_message", args: { to: 1, text: "hi" } });
    expect(toolCall("task", undefined)).toEqual({ label: "task", args: undefined });
  });
});
