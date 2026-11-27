import { describe, expect, test } from "bun:test";
import { AutoSave } from "./autosave";

type Patch = Record<string, number>;
const merge = (a: Patch, b: Patch) => ({ ...a, ...b });
const later = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("AutoSave", () => {
  test("edits made during a write merge into the next one", async () => {
    const writes: Patch[] = [];
    let finish!: () => void;
    const first = new Promise<void>((resolve) => (finish = resolve));
    const q = new AutoSave<Patch>(async (v) => {
      writes.push(v);
      if (writes.length === 1) await first;
    }, { merge });
    q.stage({ a: 1 });
    const one = q.flush();
    await later();
    q.stage({ b: 2 });
    q.stage({ a: 3 });
    const two = q.flush();
    await later();
    expect(writes).toEqual([{ a: 1 }]);
    finish();
    expect(await one).toBe(true);
    expect(await two).toBe(true);
    expect(writes).toEqual([{ a: 1 }, { b: 2, a: 3 }]);
  });

  test("schedule waits for the pause, flush writes at once", async () => {
    const writes: Patch[] = [];
    const q = new AutoSave<Patch>(async (v) => void writes.push(v), { merge, delay: 20 });
    q.schedule({ a: 1 });
    q.schedule({ b: 2 });
    await later();
    expect(writes).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(writes).toEqual([{ a: 1, b: 2 }]);
    q.schedule({ c: 3 });
    await q.flush();
    expect(writes).toEqual([{ a: 1, b: 2 }, { c: 3 }]);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(writes).toHaveLength(2);
  });

  test("a failed edit goes again with the next write", async () => {
    const writes: Patch[] = [];
    const errors: unknown[] = [];
    const q = new AutoSave<Patch>(async (v) => {
      writes.push(v);
      if (writes.length === 1) throw new Error("failed");
    }, { merge });
    q.error = (e) => errors.push(e);
    q.stage({ a: 1 });
    expect(await q.flush()).toBe(false);
    expect(q.dirty).toBe(true);
    q.stage({ b: 2 });
    expect(await q.flush()).toBe(true);
    expect(errors).toHaveLength(1);
    expect(writes).toEqual([{ a: 1 }, { a: 1, b: 2 }]);
  });

  test("keep: false drops a rejected value", async () => {
    const writes: number[] = [];
    const q = new AutoSave<number>(async (v) => {
      writes.push(v);
      if (v < 0) throw new Error("negative");
    }, { keep: false });
    q.stage(-1);
    expect(await q.flush()).toBe(false);
    expect(q.dirty).toBe(false);
    expect(await q.flush()).toBe(true);
    expect(writes).toEqual([-1]);
  });

  test("discard drops what was not written", async () => {
    const writes: number[] = [];
    const q = new AutoSave<number>(async (v) => void writes.push(v), { delay: 10 });
    q.schedule(1);
    q.discard();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await q.flush();
    expect(writes).toEqual([]);
  });
});
