import { describe, expect, test } from "bun:test";
import { defaultScopes, invalid, markSaved, promote, renameServer, rescoped, toForm, toSave, uid, withClientSecret, withToken, type Form } from "./mcpAutosave";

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

  test("Windows paths are absolute roots and relative folders too", () => {
    const f = saved();
    f.servers.push({ uid: uid(), draft: true, name: "vault", bot_ids: [], connection: { transport: "discovery", path: "C:\\Users\\a\\vault\\.mcp.json" } });
    f.projects.push({ uid: uid(), draft: true, project_id: 3, server: "notes", vault_root: "C:\\Users\\a\\vault", folder: "work\\notes", brief: ["a\\b.md"] });
    const p = promote(f);
    expect([p.servers[1].draft, p.projects[0].draft]).toEqual([false, false]);
    for (const folder of ["..\\out", "work\\..\\..\\out", "D:\\out", "\\out"]) {
      expect(promote({ ...f, projects: [{ ...f.projects[0], folder }] }).projects[0].draft).toBe(true);
    }
    expect(promote({ ...f, projects: [{ ...f.projects[0], vault_root: "vault" }] }).projects[0].draft).toBe(true);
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
  test("an OAuth client is saved once it has a client ID, its secret only in a secret write", () => {
    const f = saved();
    const url = "https://gmailmcp.googleapis.com/mcp/v1self";
    f.servers[0] = { ...f.servers[0], connection: { transport: "http", url, token: null, oauth: { client_id: " ", scopes: defaultScopes(url) } } };
    expect(toSave(f)!.config.servers[0].connection).toMatchObject({ oauth: null });
    f.servers[0] = { ...f.servers[0], connection: { transport: "http", url, token: null, oauth: { client_id: "id ", scopes: [...defaultScopes(url), ""] } } };
    const save = toSave(f)!;
    expect(save.config.servers[0].connection).toEqual({
      transport: "http",
      url,
      token: null,
      oauth: { client_id: "id", scopes: ["https://www.googleapis.com/auth/gmail.readonly"] },
    });
    expect(withClientSecret(save, "notes", "s").config.servers[0].connection).toMatchObject({ oauth: { client_secret: "s" } });
    expect(defaultScopes("https://calendarmcp.googleapis.com/mcp/v1self")).toEqual(["https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/calendar.calendarlist.readonly"]);
    expect(defaultScopes("https://example.com/mcp")).toEqual([]);
    // Typing the URL after choosing sign-in fills the scopes; scopes the user wrote stay.
    expect(rescoped({ client_id: "", scopes: [] }, "https://gmailmcp", url).scopes).toEqual(defaultScopes(url));
    expect(rescoped({ client_id: "", scopes: ["x"] }, "", url).scopes).toEqual(["x"]);
  });
});
