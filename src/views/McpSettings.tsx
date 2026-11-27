import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { api, type Bot, type ProjectRow } from "../api";
import { useUi } from "../components";
import { lang } from "../i18n";
import { attempt } from "../util";

type Connection = { transport: "http"; url: string; token: string | null } | { transport: "discovery"; path: string } | { transport: "stdio"; command: string; args: string[]; env: Record<string, string> };
type Server = { name: string; bot_ids: number[]; connection: Connection };
type Link = { project_id: number; server: string; vault_root: string; folder: string; brief: string[] };
type Config = { servers: Server[]; projects: Link[] };

export function McpSettings() {
  const [config, setConfig] = useState<Config | null>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [status, setStatus] = useState<Record<number, string>>({});
  const [discoveryPath, setDiscoveryPath] = useState("");
  const ui = useUi();
  const ja = lang === "ja";
  useEffect(() => {
    attempt(async () => {
      const [c, b, p, path] = await Promise.all([invoke<Config>("mcp_config_get"), api.botsList(), api.projectsList(), invoke<string>("mcp_default_discovery_path")]);
      setConfig(c); setBots(b); setProjects(p); setDiscoveryPath(path);
    }, ui.error);
  }, []);
  if (!config) return null;
  const server = (i: number, s: Server) => setConfig({ ...config, servers: config.servers.map((old, j) => i === j ? s : old) });
  const link = (i: number, p: Link) => setConfig({ ...config, projects: config.projects.map((old, j) => i === j ? p : old) });
  return <section className="form">
    <h3>MCP</h3>
    <p className="muted small">{ja ? "stdio は指定したコマンドを IOTI の権限で実行します。信頼するサーバーだけを登録してください。接続情報は認証情報ストアに保存されます。" : "stdio runs the configured command with IOTI's permissions. Register only trusted servers. Secrets are saved in the credential store."}</p>
    <p className="muted small">{ja ? "Vault の紐付けは MCP や bash のアクセス範囲を制限しません。アクセス権は各サーバーと OS の設定に従います。" : "A vault link does not restrict MCP or bash access. Access is governed by each server and the operating system."}</p>
    {config.servers.map((s, i) => <div key={i} className="form">
      <div className="row wrap">
        <label>{ja ? "サーバー名" : "Server name"}<input value={s.name} onChange={e => server(i, { ...s, name: e.target.value })} /></label>
        <label>{ja ? "接続方法" : "Transport"}<select value={s.connection.transport} onChange={e => {
          const kind = e.target.value;
          server(i, { ...s, connection: kind === "http" ? { transport: "http", url: "", token: null } : kind === "stdio" ? { transport: "stdio", command: "", args: [], env: {} } : { transport: "discovery", path: discoveryPath } });
        }}><option value="discovery">{ja ? "接続先ファイル" : "Discovery file"}</option><option value="http">HTTP</option><option value="stdio">stdio</option></select></label>
        <button type="button" onClick={() => setConfig({ ...config, servers: config.servers.filter((_, j) => i !== j) })}>{ja ? "削除" : "Remove"}</button>
      </div>
      {s.connection.transport === "discovery" && <label>{ja ? "接続先ファイルの絶対パス" : "Absolute discovery file path"}<input value={s.connection.path} onChange={e => server(i, { ...s, connection: { transport: "discovery", path: e.target.value } })} /></label>}
      {s.connection.transport === "http" && <div className="row wrap">
        <label className="grow">URL<input value={s.connection.url} onChange={e => server(i, { ...s, connection: { ...s.connection as Extract<Connection, { transport: "http" }>, url: e.target.value } })} /></label>
        <label className="grow">Bearer token<input type="password" autoComplete="off" placeholder={ja ? "変更する場合に入力" : "Enter to change"} value={s.connection.token ?? ""} onChange={e => server(i, { ...s, connection: { ...s.connection as Extract<Connection, { transport: "http" }>, token: e.target.value } })} /></label>
      </div>}
      {s.connection.transport === "stdio" && <>
        <label>{ja ? "実行ファイル" : "Executable"}<input value={s.connection.command} onChange={e => server(i, { ...s, connection: { ...s.connection as Extract<Connection, { transport: "stdio" }>, command: e.target.value } })} /></label>
        <label>{ja ? "引数（１行に１つ）" : "Arguments (one per line)"}<textarea value={s.connection.args.join("\n")} onChange={e => server(i, { ...s, connection: { ...s.connection as Extract<Connection, { transport: "stdio" }>, args: e.target.value.split("\n") } })} /></label>
      </>}
      <span>{ja ? "利用するボット" : "Bots with access"}</span>
      <div className="row wrap">{bots.map(b => <label key={b.id}><input type="checkbox" checked={s.bot_ids.includes(b.id)} onChange={e => server(i, { ...s, bot_ids: e.target.checked ? [...s.bot_ids, b.id] : s.bot_ids.filter(id => id !== b.id) })} /> {b.name}</label>)}</div>
      <div className="row"><button type="button" onClick={() => { setStatus({ ...status, [i]: ja ? "接続中" : "Connecting" }); invoke<string[]>("mcp_test", { server: s }).then(names => setStatus(current => ({ ...current, [i]: names.join(", ") || (ja ? "道具なし" : "No tools") })), error => setStatus(current => ({ ...current, [i]: String(error) }))); }}>{ja ? "接続を試す" : "Test connection"}</button><span>{status[i]}</span></div>
    </div>)}
    <div><button type="button" onClick={() => setConfig({ ...config, servers: [...config.servers, { name: "", bot_ids: [], connection: { transport: "discovery", path: discoveryPath } }] })}>{ja ? "サーバーを追加" : "Add server"}</button></div>
    <h4>{ja ? "プロジェクトと Vault" : "Projects and vaults"}</h4>
    {config.projects.map((p, i) => <div key={i} className="form">
      <div className="row wrap">
        <label>{ja ? "プロジェクト" : "Project"}<select value={p.project_id} onChange={e => link(i, { ...p, project_id: Number(e.target.value) })}><option value={0}>—</option>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
        <label>{ja ? "サーバー" : "Server"}<select value={p.server} onChange={e => link(i, { ...p, server: e.target.value })}><option value="">—</option>{config.servers.map((s, j) => <option key={j} value={s.name}>{s.name}</option>)}</select></label>
        <button type="button" onClick={() => setConfig({ ...config, projects: config.projects.filter((_, j) => i !== j) })}>{ja ? "削除" : "Remove"}</button>
      </div>
      <label>{ja ? "Vault の絶対パス" : "Absolute vault path"}<input value={p.vault_root} onChange={e => link(i, { ...p, vault_root: e.target.value })} /></label>
      <label>{ja ? "Vault 内のフォルダー（空欄は全体）" : "Folder inside vault (empty for all)"}<input value={p.folder} onChange={e => link(i, { ...p, folder: e.target.value })} /></label>
      <label>{ja ? "最初に読むノート（フォルダーからの相対パス、１行に１つ）" : "Notes to read first (relative to folder, one per line)"}<textarea value={p.brief.join("\n")} onChange={e => link(i, { ...p, brief: e.target.value.split("\n") })} /></label>
    </div>)}
    <div className="row"><button type="button" onClick={() => setConfig({ ...config, projects: [...config.projects, { project_id: 0, server: "", vault_root: "", folder: "", brief: [] }] })}>{ja ? "紐付けを追加" : "Add link"}</button><button type="button" onClick={() => attempt(async () => { const clean = { servers: config.servers.map(s => s.connection.transport === "stdio" ? { ...s, connection: { ...s.connection, args: s.connection.args.filter(Boolean) } } : s), projects: config.projects.map(p => ({ ...p, brief: p.brief.filter(Boolean) })) }; await invoke("mcp_config_set", { config: clean }); setConfig(await invoke<Config>("mcp_config_get")); }, ui.error)}>{ja ? "保存" : "Save"}</button></div>
  </section>;
}
