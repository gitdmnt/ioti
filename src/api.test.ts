import { describe, expect, test } from "bun:test";
import { formClosedWhy, isMissingCommand, toCheck, toCreated, toProjectRow } from "./api";

describe("project shapes (design-projects 9.1)", () => {
  test("a 9.1 row keeps its columns and counts", () => {
    const r = toProjectRow({
      id: 3, name: "my-harness", path: "/r", default_branch: "main", integrate: "pr", remote: "origin", github_repo: "o/n",
      carry: ["target"], bot_id: 1, archived_at: null, created_at: 5, running_tasks: 2, waiting_tasks: 0, worktrees: 1, branches: 4,
    });
    expect(r).toMatchObject({ integrate: "pr", carry: ["target"], running_tasks: 2, waiting_tasks: 0, branches: 4 });
  });

  test("an older row gets defaults and unreported counts stay null, not 0", () => {
    const r = toProjectRow({ id: 1, name: "a", path: "/a", default_branch: "main", test_cmd: null, budget_usd: 3, github_repo: "", created_at: 1 });
    expect(r.integrate).toBe("local");
    expect(r.github_repo).toBeNull();
    expect(r.carry).toEqual([]);
    expect(r.running_tasks).toBeNull();
    expect(r.worktrees).toBeNull();
  });

  test("project_check reads the status form and the boolean form", () => {
    expect(toCheck({ status: "init", reason: null, path: "/x" }).status).toBe("init");
    expect(toCheck({ ok: true, needs_init: true }).status).toBe("init");
    expect(toCheck({ ok: false, reason: "inside ~/Library" })).toMatchObject({ status: "refused", reason: "inside ~/Library" });
    expect(toCheck({ ok: true }).status).toBe("ok");
    expect(toCheck({ status: "init", files: 3, bytes: 120, create_dir: false })).toMatchObject({ files: 3, bytes: 120, create_dir: false });
    expect(toCheck({ status: "init", create_dir: true })).toMatchObject({ files: null, create_dir: true });
  });

  test("project_create reads { project, initialized } and a flat project", () => {
    expect(toCreated({ project: { id: 2, name: "b" }, initialized: true })).toMatchObject({ project: { id: 2, name: "b" }, initialized: true });
    expect(toCreated({ id: 4, name: "c", initialized: false })).toMatchObject({ project: { id: 4 }, initialized: false, existed: false });
    expect(toCreated({ project: { id: 2, name: "b" }, initialized: false, existed: true }).existed).toBe(true);
  });

  test("a missing command is told apart from other errors", () => {
    expect(isMissingCommand("Command project_check not found")).toBe(true);
    expect(isMissingCommand("invalid args `project` for command `project_create`")).toBe(false);
  });
});

describe("closed answer forms", () => {
  test("an answer wins over everything; a dismissed form was discarded here or withdrawn elsewhere", () => {
    expect(formClosedWhy({ status: "answered" }, true)).toBe("answered");
    expect(formClosedWhy({ status: "answered" }, false)).toBe("answered");
    expect(formClosedWhy({ status: "dismissed" }, true)).toBe("discarded");
    expect(formClosedWhy({ status: "dismissed" }, false)).toBe("withdrawn");
  });
});
