import { describe, expect, test } from "bun:test";
import { prepareMcp, type Config } from "./mcpAutosave";

const base = (): Config => ({ servers: [{ name: "existing", originalName: "existing", bot_ids: [], connection: { transport: "discovery", path: "/endpoint" } }], projects: [] });

describe("MCP autosave preparation", () => {
  test("keeps incomplete new servers out of saved config", () => {
    const config = base();
    config.servers.push({ name: "", draft: true, bot_ids: [], connection: { transport: "stdio", command: "", args: [], env: {} } });
    const result = prepareMcp(config, true);
    expect(result.config.servers[1].draft).toBe(true);
    expect(result.save?.servers.map(s => s.name)).toEqual(["existing"]);
  });
  test("only promotes a complete draft on confirmation", () => {
    const config = base();
    config.servers.push({ name: "new", draft: true, bot_ids: [], connection: { transport: "stdio", command: "node", args: ["", "a"], env: {} } });
    expect(prepareMcp(config).save?.servers).toHaveLength(1);
    const result = prepareMcp(config, true);
    expect(result.config.servers[1].draft).toBe(false);
    expect(result.save?.servers).toHaveLength(2);
    expect(result.save?.servers[1].connection).toEqual({ transport: "stdio", command: "node", args: ["a"], env: {} });
  });
  test("keeps incomplete links as drafts without removing saved links", () => {
    const config = base();
    config.projects.push({ draft: true, project_id: 0, server: "", vault_root: "", folder: "", brief: [] });
    const result = prepareMcp(config, true);
    expect(result.config.projects[0].draft).toBe(true);
    expect(result.save?.projects).toEqual([]);
  });
  test("never saves invalid existing entries or duplicate names", () => {
    const config = base();
    config.servers[0].connection = { transport: "discovery", path: "relative" };
    expect(prepareMcp(config).save).toBeNull();
    config.servers[0].connection = { transport: "discovery", path: "/endpoint" };
    config.servers.push({ ...config.servers[0] });
    expect(prepareMcp(config).save).toBeNull();
  });
  test("requires explicit action for existing names and tokens", () => {
    const config = base();
    config.servers[0].name = "renamed";
    expect(prepareMcp(config)).toMatchObject({ save: null, manual: true });
    config.servers[0].name = "existing";
    config.servers[0].connection = { transport: "http", url: "https://example.com", token: "secret" };
    expect(prepareMcp(config)).toMatchObject({ save: null, manual: true });
  });
});
