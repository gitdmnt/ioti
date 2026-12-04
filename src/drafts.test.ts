import { describe, expect, test } from "bun:test";
import type { Chat } from "./api";
import { draftStore } from "./drafts";

const later = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** A backend like the app's database whose writes take `ms` to land. */
function slowDb(ms = 5) {
  const rows = new Map<string, string>();
  return {
    rows,
    get: async (chat: Chat) => rows.get(JSON.stringify(chat)) ?? "",
    set: async (chat: Chat, text: string) => {
      await later(ms);
      rows.set(JSON.stringify(chat), text);
    },
  };
}

describe("draftStore", () => {
  test("a box opened again gets the draft the closed one was still writing", async () => {
    const db = slowDb();
    const d = draftStore(db, 300);
    const bot: Chat = { bot: 3 };
    expect(await d.open(bot)).toBe("");
    d.type(bot, "half a thought");
    d.close(bot);
    expect(await d.open(bot)).toBe("half a thought");
  });

  test("a sent draft stays gone, even when typing before the send was still being written", async () => {
    const db = slowDb();
    const d = draftStore(db, 0);
    const task: Chat = { task: 718 };
    await d.open(task);
    d.type(task, "do it");
    await later(1); // the write of "do it" is running
    d.sent(task);
    d.close(task);
    expect(await d.open(task)).toBe("");
    await later(20);
    expect(db.rows.get(JSON.stringify(task))).toBe("");
  });

  test("each conversation keeps its own draft; a bot and a task with the same id do not mix", async () => {
    const db = slowDb();
    const d = draftStore(db, 300);
    const bot: Chat = { bot: 1 };
    const task: Chat = { task: 1 };
    await d.open(bot);
    d.type(bot, "to the bot");
    d.close(bot);
    await d.open(task);
    d.type(task, "to the task");
    d.close(task);
    expect(await d.open(bot)).toBe("to the bot");
    expect(await d.open(task)).toBe("to the task");
  });
});
