// What of the MCP form is saved (Settings › MCP saves without a button). A new server or vault link is a draft
// until its required fields are valid, then it joins the saved config when a field is left; the config is
// written only when every saved row is valid (`mcp_config::set` rejects the whole of it otherwise).

/** The OAuth client an HTTP server signs in with. `client_secret` is write-only (it goes to the Keychain). */
export type OAuth = { client_id: string; scopes: string[]; client_secret?: string };
export type Connection = { transport: "http"; url: string; token: string | null; oauth?: OAuth | null } | { transport: "discovery"; path: string } | { transport: "stdio"; command: string; args: string[]; env: Record<string, string> };
export type Server = { name: string; bot_ids: number[]; connection: Connection };
export type Link = { project_id: number; server: string; vault_root: string; folder: string; brief: string[] };
export type Config = { servers: Server[]; projects: Link[] };

/** A row of the form: `uid` keys it; `saved` is the server's name as saved (none while it is a draft). */
export type ServerRow = Server & { uid: number; draft: boolean; saved?: string };
export type LinkRow = Link & { uid: number; draft: boolean };
export type Form = { servers: ServerRow[]; projects: LinkRow[] };
export type Rename = { old: string; new: string };

let uids = 0;
export const uid = () => ++uids;

export function toForm(c: Config): Form {
  return {
    servers: c.servers.map((s) => ({ ...s, uid: uid(), draft: false, saved: s.name })),
    projects: c.projects.map((p) => ({ ...p, uid: uid(), draft: false })),
  };
}

const relative = (p: string) => !p.startsWith("/") && !p.split("/").includes("..");

export function validServer(s: Server): boolean {
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(s.name)) return false;
  switch (s.connection.transport) {
    case "discovery": return s.connection.path.startsWith("/");
    case "stdio": return !!s.connection.command.trim();
    case "http":
      try {
        return ["http:", "https:"].includes(new URL(s.connection.url).protocol);
      } catch {
        return false;
      }
  }
}

export const validLink = (p: Link, servers: Set<string>) =>
  p.project_id > 0 && servers.has(p.server) && p.vault_root.startsWith("/") && relative(p.folder) && p.brief.filter(Boolean).every(relative);

/** Drafts whose required fields are now valid stop being drafts (when a field is left, a choice is made). */
export function promote(f: Form): Form {
  const servers = f.servers.map((s) => (s.draft && validServer(s) && !f.servers.some((o) => o !== s && !o.draft && o.name === s.name) ? { ...s, draft: false } : s));
  const names = new Set(servers.filter((s) => !s.draft).map((s) => s.name));
  const projects = f.projects.map((p) => (p.draft && validLink(p, names) ? { ...p, draft: false } : p));
  return { servers, projects };
}

/** The rows that keep the config from being saved (saved ones that are not valid, or names and projects twice). */
export function invalid(f: Form): Set<number> {
  const bad = new Set<number>();
  const servers = f.servers.filter((s) => !s.draft);
  const names = new Set(servers.map((s) => s.name));
  for (const s of servers) if (!validServer(s) || servers.some((o) => o !== s && o.name === s.name)) bad.add(s.uid);
  const links = f.projects.filter((p) => !p.draft);
  for (const p of links) if (!validLink(p, names) || links.some((o) => o !== p && o.project_id === p.project_id)) bad.add(p.uid);
  return bad;
}

/** The config to write and the saved servers it renames; null while a saved row is not valid. Tokens are never
 *  in it (they are saved with their own button, `withToken`). */
export type Save = { config: Config; renames: Rename[]; names: Map<number, string> };

export function toSave(f: Form): Save | null {
  if (invalid(f).size) return null;
  const servers = f.servers.filter((s) => !s.draft);
  return {
    config: {
      servers: servers.map(({ name, bot_ids, connection }) => ({
        name,
        bot_ids,
        connection: connection.transport === "stdio" ? { ...connection, args: connection.args.filter(Boolean) }
          : connection.transport === "http" ? { ...connection, token: null, oauth: savedOAuth(connection.oauth) }
          : connection,
      })),
      projects: f.projects.filter((p) => !p.draft).map(({ project_id, server, vault_root, folder, brief }) => ({ project_id, server, vault_root, folder, brief: brief.filter(Boolean) })),
    },
    renames: servers.flatMap((s) => (s.saved != null && s.saved !== s.name ? [{ old: s.saved, new: s.name }] : [])),
    names: new Map(servers.map((s) => [s.uid, s.name])),
  };
}

/** `save` with the token typed for one server. */
export function withToken(save: Save, name: string, token: string): Save {
  return {
    ...save,
    config: { ...save.config, servers: save.config.servers.map((s) => (s.name === name && s.connection.transport === "http" ? { ...s, connection: { ...s.connection, token } } : s)) },
  };
}

/** The client as saved: none while the client ID is empty; blank scope lines dropped. */
export const savedOAuth = (o: OAuth | null | undefined): OAuth | null =>
  o?.client_id.trim() ? { client_id: o.client_id.trim(), scopes: o.scopes.map((s) => s.trim()).filter(Boolean) } : null;

/** `save` with the client secret typed for one server. */
export function withClientSecret(save: Save, name: string, secret: string): Save {
  return {
    ...save,
    config: { ...save.config, servers: save.config.servers.map((s) => (s.name === name && s.connection.transport === "http" && s.connection.oauth ? { ...s, connection: { ...s.connection, oauth: { ...s.connection.oauth, client_secret: secret } } } : s)) },
  };
}

/** The scopes the settings start an HTTP server with (Google's Gmail and Calendar MCP servers: read, Calendar
 *  events, Gmail drafts); none for other servers. */
export function defaultScopes(url: string): string[] {
  const google = (names: string[]) => names.map((n) => `https://www.googleapis.com/auth/${n}`);
  try {
    switch (new URL(url).host) {
      case "gmailmcp.googleapis.com": return google(["gmail.readonly", "gmail.compose"]);
      case "calendarmcp.googleapis.com": return google(["calendar.events", "calendar.calendarlist.readonly"]);
    }
  } catch {
    // Not a URL yet.
  }
  return [];
}

/** A server renamed in the form: the links to it follow. */
export function renameServer(f: Form, uid: number, name: string): Form {
  const old = f.servers.find((s) => s.uid === uid)?.name;
  return {
    servers: f.servers.map((s) => (s.uid === uid ? { ...s, name } : s)),
    projects: f.projects.map((p) => (old && p.server === old ? { ...p, server: name } : p)),
  };
}

/** After a write: the servers in it are saved under the names it gave them. */
export function markSaved(f: Form, names: Map<number, string>): Form {
  return { ...f, servers: f.servers.map((s) => (names.has(s.uid) ? { ...s, saved: names.get(s.uid) } : s)) };
}

/** `o` after its server's URL changed: scopes still empty or at the old URL's defaults take the new URL's. */
export function rescoped(o: OAuth, from: string, to: string): OAuth {
  const old = defaultScopes(from);
  const untouched = o.scopes.filter(Boolean).length === 0 || (o.scopes.length === old.length && o.scopes.every((s, i) => s === old[i]));
  return untouched ? { ...o, scopes: defaultScopes(to) } : o;
}
