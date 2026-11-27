import { describe, expect, test } from "bun:test";
import { AutoSave } from "./autosave";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("AutoSave", () => {
  test("coalesces edits and serializes writes", async () => {
    const writes: Record<string, number>[] = [];
    let finish!: () => void;
    const first = new Promise<void>((resolve) => { finish = resolve; });
    const queue = new AutoSave<Record<string, number>>(async (value) => {
      writes.push(value);
      if (writes.length === 1) await first;
    }, (a, b) => ({ ...a, ...b }), () => {}, 10000);
    queue.schedule({ a: 1 });
    queue.flush();
    queue.schedule({ b: 2 });
    queue.schedule({ a: 3 });
    queue.flush();
    expect(writes).toEqual([{ a: 1 }]);
    finish();
    await tick();
    expect(writes).toEqual([{ a: 1 }, { b: 2, a: 3 }]);
  });

  test("retains failed edits for the next save", async () => {
    const writes: Record<string, number>[] = [];
    const errors: unknown[] = [];
    const queue = new AutoSave<Record<string, number>>(async (value) => {
      writes.push(value);
      if (writes.length === 1) throw new Error("failed");
    }, (a, b) => ({ ...a, ...b }), (error) => errors.push(error), 10000);
    queue.schedule({ a: 1 });
    queue.flush();
    await tick();
    queue.schedule({ b: 2 });
    queue.flush();
    await tick();
    expect(errors).toHaveLength(1);
    expect(writes).toEqual([{ a: 1 }, { a: 1, b: 2 }]);
  });
});
