import { useEffect, useState } from "react";
import { api, type DiscordConfig, type DiscordStatus } from "../api";
import { Icon, useUi } from "../components";
import { t } from "../i18n";
import { attempt, useAsync, useCoreEvent } from "../util";

/** Settings key of the per-bot Discord config (src-tauri KEYS, core_lib::discord::CONFIG_KEY). */
const KEY = "discord_bots";
type Configs = Record<string, DiscordConfig>;
const EMPTY: DiscordConfig = { allowed_users: [], server_mentions: true };

const STATE_ICON: Record<DiscordStatus["state"], string> = { off: "plug", connecting: "plug-connection", online: "plug-circle-check", error: "plug-circle-exclamation" };

/** The bot's own Discord bot: token (credential store), who may talk to it, and the connection state. */
export function DiscordSettings({ botId, botName }: { botId: number; botName: string }) {
  const ui = useUi();
  const status = useAsync(() => api.discordStatus(botId), [botId]);
  const configs = useAsync(() => api.settingsGet<Configs>(KEY), [botId]);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [allowed, setAllowed] = useState("");
  useCoreEvent((e) => {
    if (e.type === "discord_changed" && e.bot_id === botId) status.reload();
  });
  const cfg = configs.data?.[String(botId)] ?? EMPTY;
  const savedAllowed = cfg.allowed_users.join(", ");
  useEffect(() => setAllowed(savedAllowed), [savedAllowed]);

  const saveConfig = (patch: Partial<DiscordConfig>) =>
    attempt(async () => {
      const all = (await api.settingsGet<Configs>(KEY)) ?? {};
      const next = { ...all, [String(botId)]: { ...EMPTY, ...all[String(botId)], ...patch } };
      await api.settingsSet(KEY, next);
      configs.setData(next);
    }, ui.error);
  const connect = () => {
    setBusy(true);
    attempt(async () => {
      status.setData(await api.discordTokenSet(botId, token));
      setToken("");
      configs.reload();
    }, ui.error).finally(() => setBusy(false));
  };
  const remove = () =>
    ui.ask(t.discord.confirmRemove(botName)).then((ok) => ok && attempt(async () => { await api.discordTokenRemove(botId); status.reload(); }, ui.error));

  const s = status.data;
  const on = s != null && s.state !== "off";
  return (
    <div className="card form">
      <h4><Icon name="comment-alt" /> {t.discord.title}</h4>
      <p className="muted small">{t.discord.hint}</p>
      {status.error && <div className="error">{status.error}</div>}
      {s && (
        <div className="row wrap">
          <span className={s.state === "online" ? "small" : "muted small"}>
            <Icon name={STATE_ICON[s.state]} /> {s.state === "online" ? t.discord.state.online(s.user) : t.discord.state[s.state]}
            {s.state === "online" && `${t.common.sep}${t.discord.servers(s.guilds)}`}
          </span>
          <div className="spacer" />
          {s.invite_url && <button className="ghost" onClick={() => attempt(() => api.openLink(s.invite_url!), ui.error)}><Icon name="link" /> {t.discord.invite}</button>}
          {on && <button className="ghost" onClick={() => attempt(async () => status.setData(await api.discordReconnect(botId)), ui.error)}><Icon name="refresh" /> {t.discord.reconnect}</button>}
          {on && <button className="ghost" onClick={remove}><Icon name="trash" /> {t.discord.removeToken}</button>}
        </div>
      )}
      {s?.state === "online" && <p className="small">{s.guilds === 0 ? t.discord.noServer : t.discord.ready}</p>}
      {s?.error && <p className="muted small pre">{s.error}</p>}
      <form className="row" onSubmit={(e) => { e.preventDefault(); connect(); }}>
        <label className="grow">{t.discord.token}
          <input type="password" autoComplete="off" placeholder={t.discord.tokenPlaceholder} value={token} onChange={(e) => setToken(e.target.value)} />
        </label>
        <button type="submit" disabled={busy || !token.trim()}><Icon name="plug-connection" /> {busy ? t.discord.checking : t.discord.saveToken}</button>
      </form>
      <p className="muted small">{t.discord.tokenStored}</p>
      <form className="row" onSubmit={(e) => { e.preventDefault(); saveConfig({ allowed_users: allowed.split(/[\s,]+/).filter(Boolean) }); }}>
        <label className="grow">{t.discord.allowed}
          <input placeholder={t.discord.allowedPlaceholder} value={allowed} onChange={(e) => setAllowed(e.target.value)} />
        </label>
        <button type="submit" disabled={allowed === savedAllowed}><Icon name="disk" /> {t.common.save}</button>
      </form>
      <p className="muted small">{t.discord.allowedHint}</p>
      <label className="row">
        <input type="checkbox" checked={cfg.server_mentions} onChange={(e) => saveConfig({ server_mentions: e.target.checked })} />
        {t.discord.serverMentions}
      </label>
      <details className="block">
        <summary className="small">{t.discord.stepsTitle}</summary>
        <ol className="small">{t.discord.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
      </details>
    </div>
  );
}
