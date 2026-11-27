import { describe, expect, test } from "bun:test";
import { invalid, markSaved, promote, renameServer, toForm, toSave, uid, withToken, type Form } from "./mcpAutosave";

const saved = (): Form => toForm({ servers: [{ name: "notes", bot_ids: [1], connection: { transport: "http", url: "https://example.com/mcp", token: null } }], projects: [] });
const draftServer = (name: string, command = "") => ({ uid: uid(), draft: true, name, bot_ids: [], connection: { transport: "stdio" as const, command, args: ["", "a"], env: {} } });

describe("MCP form", () => {
  test("a draft stays out of the saved config until its required fields are valid", () => {
    const f = saved();
    f.servers.push(draftServer(""));
    expect(promote(f).servers[1].draft).toBe(true);
    expect(toSave(promote(f))!.config.servers.map((s) => s.name)).toEqual(["notes"]);
    const filled = { ...f, servers: [f.servers[0], { ...f.servers[1], name: "local", connection: { ...f.servers[1].connection, command: "node" } }] };
    const save = toSave(promote(filled))!;
    expect(save.config.servers[1]).toEqual({ name: "local", bot_ids: [], connection: { transport: "stdio", command: "node", args: ["a"], env: {} } });
    expect(save.renames).toEqual([]);
  });

  test("a draft with a saved server's name stays a draft", () => {
    const f = saved();
    f.servers.push(draftServer("notes", "node"));
    expect(promote(f).servers[1].draft).toBe(true);
  });

  test("an invalid saved row keeps the whole config from being written", () => {
    const f = saved();
    f.servers[0] = { ...f.servers[0], connection: { transport: "http", url: "not a url", token: null } };
    expect(invalid(f).has(f.servers[0].uid)).toBe(true);
    expect(toSave(f)).toBeNull();
  });

  test("a vault link is a draft until its project, server and absolute root are set", () => {
    const f = saved();
    f.projects.push({ uid: uid(), draft: true, project_id: 0, server: "", vault_root: "", folder: "", brief: [] });
    expect(promote(f).projects[0].draft).toBe(true);
    f.projects[0] = { ...f.projects[0], project_id: 3, server: "notes", vault_root: "/vault", brief: ["a.md", ""] };
    const save = toSave(promote(f))!;
    expect(save.config.projects).toEqual([{ project_id: 3, server: "notes", vault_root: "/vault", folder: "", brief: ["a.md"] }]);
    f.projects[0] = { ...f.projects[0], draft: false, folder: "../out" };
    expect(toSave(f)).toBeNull();
  });

  test("a rename goes with the write and its links follow it", () => {
    const f = saved();
    f.projects.push({ uid: uid(), draft: false, project_id: 3, server: "notes", vault_root: "/vault", folder: "", brief: [] });
    const renamed = renameServer(f, f.servers[0].uid, "wiki");
    expect(renamed.projects[0].server).toBe("wiki");
    const save = toSave(renamed)!;
    expect(save.renames).toEqual([{ old: "notes", new: "wiki" }]);
    // Renamed again while the write ran: the next write renames from what was written.
    const again = renameServer(renamed, f.servers[0].uid, "wiki2");
    expect(toSave(markSaved(again, save.names))!.renames).toEqual([{ old: "wiki", new: "wiki2" }]);
  });

  test("tokens are only in a token write", () => {
    const f = saved();
    f.servers[0] = { ...f.servers[0], connection: { transport: "http", url: "https://example.com/mcp", token: "typed" } };
    const save = toSave(f)!;
    expect(save.config.servers[0].connection).toMatchObject({ token: null });
    expect(withToken(save, "notes", "secret").config.servers[0].connection).toMatchObject({ token: "secret" });
  });
});
