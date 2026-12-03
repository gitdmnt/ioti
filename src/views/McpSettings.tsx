import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { api, type Bot, type ProjectRow } from "../api";
import { Icon, useUi } from "../components";
import { useAutoSave } from "../fields";
import { lang } from "../i18n";
import { attempt } from "../util";
import { defaultScopes, invalid, markSaved, promote, renameServer, rescoped, savedOAuth, toForm, toSave, uid, withClientSecret, withToken, type Config, type Connection, type Form, type LinkRow, type Save, type Server, type ServerRow } from "../mcpAutosave";

/** `SignInStatus` of ioti_router: the account from the ID token, the access token's expiry (unix ms). */
type SignIn = { email: string | null; expires_at: number };

/** `s` is saved under its name with an OAuth client (signing in saves the form first). */
const savedClient = (s: ServerRow) => !s.draft && s.saved === s.name && s.connection.transport === "http" && !!s.connection.oauth?.client_id.trim();

/** A write: `key` names the config without tokens, to skip writing it again unchanged. */
type Write = Save & { key: string };
const keyOf = (s: Save) => JSON.stringify(s.config);

/** Saves without a button: a text field when it is left (or the tab closes), a choice at once. Tokens have their own button. */
export function McpSettings() {
  const [form, setFormState] = useState<Form | null>(null);
  const formRef = useRef<Form | null>(null);
  const setForm = (f: Form) => {
    formRef.current = f;
    setFormState(f);
  };
  /** The config as last written (or loaded). */
  const written = useRef("");
  const [tokens, setTokens] = useState<Record<number, string>>({});
  const [secrets, setSecrets] = useState<Record<number, string>>({});
  /** Sign-ins by saved server name; null: not signed in. */
  const [signIns, setSignIns] = useState<Record<string, SignIn | null>>({});
  /** The row whose sign-in waits for the browser. */
  const [busy, setBusy] = useState<number | null>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [status, setStatus] = useState<Record<number, string>>({});
  const [discoveryPath, setDiscoveryPath] = useState("");
  const ui = useUi();
  const ja = lang === "ja";
  const q = useAutoSave<Write>(async (w) => {
    await invoke("mcp_config_set", { config: w.config, renames: w.renames });
    written.current = w.key;
    if (formRef.current) setForm(markSaved(formRef.current, w.names));
    void loadSignIns(w.config);
  }, { keep: false });
  /** The sign-in of each saved server with an OAuth client (a rename leaves the new name signed out). */
  const loadSignIns = (c: Config) => attempt(async () => {
    const names = c.servers.filter((s) => s.connection.transport === "http" && s.connection.oauth).map((s) => s.name);
    const got = await Promise.all(names.map((name) => invoke<SignIn | null>("mcp_sign_in_status", { name })));
    setSignIns(Object.fromEntries(names.map((n, i) => [n, got[i]])));
  }, ui.error);
  /** Writes the form if it changed and every saved row is valid; drafts that became valid join it. */
  const commit = (next = formRef.current) => {
    if (!next) return;
    const promoted = promote(next);
    setForm(promoted);
    const save = toSave(promoted);
    if (!save || keyOf(save) === written.current) return;
    q.stage({ ...save, key: keyOf(save) });
    void q.flush();
  };
  useEffect(() => {
    attempt(async () => {
      const [c, b, p, path] = await Promise.all([invoke<Config>("mcp_config_get"), api.botsList(), api.projectsList(), invoke<string>("mcp_default_discovery_path")]);
      const loaded = toForm(c);
      const save = toSave(loaded);
      written.current = save ? keyOf(save) : "";
      setForm(loaded); setBots(b); setProjects(p); setDiscoveryPath(path);
      void loadSignIns(c);
    }, ui.error);
    return () => commit();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!form) return null;
  const bad = invalid(form);
  /** `now`: a choice, saved at once; otherwise typing, saved when the field is left. */
  const edit = (next: Form, now = false) => (now ? commit(next) : setForm(next));
  const server = (s: ServerRow, now = false) => edit({ ...form, servers: form.servers.map((old) => (old.uid === s.uid ? s : old)) }, now);
  const link = (p: LinkRow, now = false) => edit({ ...form, projects: form.projects.map((old) => (old.uid === p.uid ? p : old)) }, now);
  const removeServer = async (s: ServerRow) => {
    if (!s.draft && !(await ui.ask(ja ? `MCP サーバー「${s.name}」を削除しますか？` : `Remove the MCP server "${s.name}"?`))) return;
    const cur = formRef.current!;
    commit({ ...cur, servers: cur.servers.filter((o) => o.uid !== s.uid) });
  };
  const removeLink = async (p: LinkRow) => {
    if (!p.draft && !(await ui.ask(ja ? "この紐付けを削除しますか？" : "Remove this link?"))) return;
    const cur = formRef.current!;
    commit({ ...cur, projects: cur.projects.filter((o) => o.uid !== p.uid) });
  };
  const saveToken = (s: ServerRow) => {
    const save = toSave(promote(formRef.current!));
    if (!save) return ui.error(ja ? "無効な項目があるため、トークンを保存できません。" : "The token cannot be saved while a field is invalid.");
    q.stage({ ...withToken(save, s.name, tokens[s.uid]), key: keyOf(save) });
    void q.flush().then((ok) => ok && setTokens((cur) => ({ ...cur, [s.uid]: "" })));
  };
  const saveSecret = (s: ServerRow) => {
    const save = toSave(promote(formRef.current!));
    if (!save) return ui.error(ja ? "無効な項目があるため、クライアントの秘密を保存できません。" : "The client secret cannot be saved while a field is invalid.");
    q.stage({ ...withClientSecret(save, s.name, secrets[s.uid]), key: keyOf(save) });
    void q.flush().then((ok) => ok && setSecrets((cur) => ({ ...cur, [s.uid]: "" })));
  };
  /** Saves the form first, so the sign-in uses the client ID and scopes on screen. */
  const signIn = async (s: ServerRow) => {
    commit();
    if (!(await q.flush())) return;
    setBusy(s.uid);
    await attempt(async () => {
      const st = await invoke<SignIn>("mcp_sign_in", { name: s.name });
      setSignIns((cur) => ({ ...cur, [s.name]: st }));
    }, ui.error);
    setBusy(null);
  };
  const signOut = (s: ServerRow) => attempt(async () => {
    await invoke("mcp_sign_out", { name: s.name });
    setSignIns((cur) => ({ ...cur, [s.name]: null }));
  }, ui.error);
  const tested = (s: ServerRow): Server => ({
    name: s.name,
    bot_ids: s.bot_ids,
    connection: s.connection.transport === "http" ? { ...s.connection, token: tokens[s.uid] || null, oauth: savedOAuth(s.connection.oauth) } : s.connection,
  });
  const note = (row: { uid: number; draft: boolean }) =>
    row.draft ? <p className="muted small">{ja ? "必須項目が揃うまで下書きです。下書きは保存しません。" : "A draft until its required fields are filled in; drafts are not saved."}</p>
    : bad.has(row.uid) && <p className="error">{ja ? "この項目が無効なため、MCP の設定を保存していません。" : "This entry is invalid, so the MCP settings are not saved."}</p>;
  return <section className="form" onBlurCapture={(e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) commit();
  }} onKeyDown={(e) => {
    if (e.key === "Enter" && e.target instanceof HTMLInputElement) commit();
  }}>
    <h3>MCP</h3>
    <p className="muted small">{ja ? "stdio は指定したコマンドを IOTI の権限で実行します。信頼するサーバーだけを登録してください。接続情報は認証情報ストアに保存されます。" : "stdio runs the configured command with IOTI's permissions. Register only trusted servers. Secrets are saved in the credential store."}</p>
    <p className="muted small">{ja ? "Vault の紐付けは MCP や bash のアクセス範囲を制限しません。アクセス権は各サーバーと OS の設定に従います。" : "A vault link does not restrict MCP or bash access. Access is governed by each server and the operating system."}</p>
    {form.servers.map((s) => <div key={s.uid} className="form">
      <div className="row wrap">
        <label>{ja ? "サーバー名" : "Server name"}<input value={s.name} onChange={e => edit(renameServer(form, s.uid, e.target.value))} /></label>
        <label>{ja ? "接続方法" : "Transport"}<select value={s.connection.transport} onChange={e => {
          const kind = e.target.value;
          server({ ...s, connection: kind === "http" ? { transport: "http", url: "", token: null } : kind === "stdio" ? { transport: "stdio", command: "", args: [], env: {} } : { transport: "discovery", path: discoveryPath } }, true);
        }}><option value="discovery">{ja ? "接続先ファイル" : "Discovery file"}</option><option value="http">HTTP</option><option value="stdio">stdio</option></select></label>
        <button type="button" onClick={() => void removeServer(s)}>{ja ? "削除" : "Remove"}</button>
      </div>
      {s.connection.transport === "discovery" && <label>{ja ? "接続先ファイルの絶対パス" : "Absolute discovery file path"}<input value={s.connection.path} onChange={e => server({ ...s, connection: { transport: "discovery", path: e.target.value } })} /></label>}
      {s.connection.transport === "http" && (() => {
        const c = s.connection;
        const o = c.oauth;
        const st = signIns[s.name];
        const url = <label className="grow">URL<input value={c.url} onChange={e => server({ ...s, connection: { ...c, url: e.target.value, oauth: o && rescoped(o, c.url, e.target.value) } })} /></label>;
        return <>
          <div className="tabs" role="tablist">
            <button type="button" role="tab" aria-selected={!o} onClick={() => o && server({ ...s, connection: { ...c, oauth: null } }, true)}>{ja ? "トークン" : "Token"}</button>
            <button type="button" role="tab" aria-selected={!!o} onClick={() => o || server({ ...s, connection: { ...c, oauth: { client_id: "", scopes: defaultScopes(c.url) } } }, true)}>{ja ? "サインイン" : "Sign-in"}</button>
          </div>
          {!o ? <div className="row wrap">
            {url}
            <label className="grow">Bearer token<input type="password" autoComplete="off" placeholder={ja ? "変更する場合に入力" : "Enter to change"} value={tokens[s.uid] ?? ""} onChange={e => setTokens({ ...tokens, [s.uid]: e.target.value })} /></label>
            <button type="button" disabled={s.draft || !tokens[s.uid]?.trim()} onClick={() => saveToken(s)}>{ja ? "トークンを保存" : "Save token"}</button>
          </div> : <>
            {url}
            <div className="row wrap">
              <label className="grow">{ja ? "クライアント ID" : "Client ID"}<input value={o.client_id} onChange={e => server({ ...s, connection: { ...c, oauth: { ...o, client_id: e.target.value } } })} /></label>
              <label className="grow">{ja ? "クライアントの秘密" : "Client secret"}<input type="password" autoComplete="off" placeholder={ja ? "変更する場合に入力" : "Enter to change"} value={secrets[s.uid] ?? ""} onChange={e => setSecrets({ ...secrets, [s.uid]: e.target.value })} /></label>
              <button type="button" disabled={!savedClient(s) || !secrets[s.uid]?.trim()} onClick={() => saveSecret(s)}>{ja ? "秘密を保存" : "Save secret"}</button>
            </div>
            <label>{ja ? "スコープ（１行に１つ）" : "Scopes (one per line)"}<textarea value={o.scopes.join("\n")} onChange={e => server({ ...s, connection: { ...c, oauth: { ...o, scopes: e.target.value.split("\n") } } })} /></label>
            {savedClient(s) && <div className="row">
              {st ? <span className="small grow"><Icon name="check" /> {st.email ?? (ja ? "サインイン済み" : "Signed in")}</span> : <span className="muted small grow">{ja ? "未サインイン" : "Not signed in"}</span>}
              <button type="button" className={st ? undefined : "primary"} disabled={busy != null} onClick={() => void signIn(s)}><Icon name="sign-in-alt" /> {busy === s.uid ? (ja ? "ブラウザでの操作を待っています…" : "Waiting for the browser…") : st ? (ja ? "サインインし直す" : "Sign in again") : (ja ? "サインイン" : "Sign in")}</button>
              {st && <button type="button" className="ghost" onClick={() => void signOut(s)}><Icon name="sign-out-alt" /> {ja ? "サインアウト" : "Sign out"}</button>}
            </div>}
          </>}
        </>;
      })()}
      {s.connection.transport === "stdio" && <>
        <label>{ja ? "実行ファイル" : "Executable"}<input value={s.connection.command} onChange={e => server({ ...s, connection: { ...s.connection as Extract<Connection, { transport: "stdio" }>, command: e.target.value } })} /></label>
        <label>{ja ? "引数（１行に１つ）" : "Arguments (one per line)"}<textarea value={s.connection.args.join("\n")} onChange={e => server({ ...s, connection: { ...s.connection as Extract<Connection, { transport: "stdio" }>, args: e.target.value.split("\n") } })} /></label>
      </>}
      <span>{ja ? "利用するボット" : "Bots with access"}</span>
      <div className="row wrap">{bots.map(b => <label key={b.id}><input type="checkbox" checked={s.bot_ids.includes(b.id)} onChange={e => server({ ...s, bot_ids: e.target.checked ? [...s.bot_ids, b.id] : s.bot_ids.filter(id => id !== b.id) }, true)} /> {b.name}</label>)}</div>
      <div className="row"><button type="button" onClick={() => { setStatus({ ...status, [s.uid]: ja ? "接続中" : "Connecting" }); invoke<string[]>("mcp_test", { server: tested(s) }).then(names => setStatus(current => ({ ...current, [s.uid]: names.join(", ") || (ja ? "道具なし" : "No tools") })), error => setStatus(current => ({ ...current, [s.uid]: String(error) }))); }}>{ja ? "接続を試す" : "Test connection"}</button><span>{status[s.uid]}</span></div>
      {note(s)}
    </div>)}
    <div><button type="button" onClick={() => setForm({ ...form, servers: [...form.servers, { uid: uid(), draft: true, name: "", bot_ids: [], connection: { transport: "discovery", path: discoveryPath } }] })}>{ja ? "サーバーを追加" : "Add server"}</button></div>
    <h4>{ja ? "プロジェクトと Vault" : "Projects and vaults"}</h4>
    {form.projects.map((p) => <div key={p.uid} className="form">
      <div className="row wrap">
        <label>{ja ? "プロジェクト" : "Project"}<select value={p.project_id} onChange={e => link({ ...p, project_id: Number(e.target.value) }, true)}><option value={0}>—</option>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
        <label>{ja ? "サーバー" : "Server"}<select value={p.server} onChange={e => link({ ...p, server: e.target.value }, true)}><option value="">—</option>{form.servers.map((s) => <option key={s.uid} value={s.name}>{s.name}</option>)}</select></label>
        <button type="button" onClick={() => void removeLink(p)}>{ja ? "削除" : "Remove"}</button>
      </div>
      <label>{ja ? "Vault の絶対パス" : "Absolute vault path"}<input value={p.vault_root} onChange={e => link({ ...p, vault_root: e.target.value })} /></label>
      <label>{ja ? "Vault 内のフォルダー（空欄は全体）" : "Folder inside vault (empty for all)"}<input value={p.folder} onChange={e => link({ ...p, folder: e.target.value })} /></label>
      <label>{ja ? "最初に読むノート（フォルダーからの相対パス、１行に１つ）" : "Notes to read first (relative to folder, one per line)"}<textarea value={p.brief.join("\n")} onChange={e => link({ ...p, brief: e.target.value.split("\n") })} /></label>
      {note(p)}
    </div>)}
    <div className="row"><button type="button" onClick={() => setForm({ ...form, projects: [...form.projects, { uid: uid(), draft: true, project_id: 0, server: "", vault_root: "", folder: "", brief: [] }] })}>{ja ? "紐付けを追加" : "Add link"}</button></div>
  </section>;
}
