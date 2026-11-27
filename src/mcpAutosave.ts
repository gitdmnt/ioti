export type Connection = { transport: "http"; url: string; token: string | null } | { transport: "discovery"; path: string } | { transport: "stdio"; command: string; args: string[]; env: Record<string, string> };
export type Server = { name: string; bot_ids: number[]; connection: Connection; draft?: boolean; originalName?: string };
export type Link = { project_id: number; server: string; vault_root: string; folder: string; brief: string[]; draft?: boolean };
export type Config = { servers: Server[]; projects: Link[] };

const relative = (value: string) => !value.startsWith("/") && !value.split("/").includes("..");
const validServer = (s: Server) => {
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(s.name)) return false;
  switch (s.connection.transport) {
    case "discovery": return s.connection.path.startsWith("/");
    case "stdio": return !!s.connection.command.trim();
    case "http":
      try { return ["http:", "https:"].includes(new URL(s.connection.url).protocol); } catch { return false; }
  }
};
const validLink = (p: Link, names: Set<string>) => p.project_id > 0 && names.has(p.server) && p.vault_root.startsWith("/") && relative(p.folder) && p.brief.filter(Boolean).every(relative);

export function cleanMcp(config: Config): Config {
  return {
    servers: config.servers.map(({ draft: _draft, originalName: _originalName, ...s }) => ({
      ...s, connection: s.connection.transport === "stdio" ? { ...s.connection, args: s.connection.args.filter(Boolean) } : s.connection,
    })),
    projects: config.projects.map(({ draft: _draft, ...p }) => ({ ...p, brief: p.brief.filter(Boolean) })),
  };
}

export function prepareMcp(config: Config, promote = false): { config: Config; save: Config | null; manual: boolean } {
  const servers = config.servers.map(s => promote && s.draft && validServer(s) ? { ...s, draft: false, originalName: s.name } : s);
  const names = new Set(servers.filter(s => !s.draft).map(s => s.name));
  const projects = config.projects.map(p => promote && p.draft && validLink(p, names) ? { ...p, draft: false } : p);
  const current = { servers, projects };
  const included = { servers: servers.filter(s => !s.draft), projects: projects.filter(p => !p.draft) };
  const manual = included.servers.some(s => (s.originalName != null && s.name !== s.originalName) || (s.connection.transport === "http" && s.connection.token !== null));
  const valid = included.servers.every(validServer) && names.size === included.servers.length && included.projects.every(p => validLink(p, names)) && new Set(included.projects.map(p => p.project_id)).size === included.projects.length;
  return { config: current, save: !manual && valid ? cleanMcp(included) : null, manual };
}
