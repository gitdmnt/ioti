import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { api, type Bot, type Model, type NotificationKind } from "../api";
import { Avatar, FontPicker, Icon, ModelPicker, Table, useUi } from "../components";
import { LANG_KEY, LANGS, langPref, setLangPref, t, type LangPref } from "../i18n";
import { clearFocusLog, focusLogEnabled, focusLogText, onFocusLog, readFocusLog } from "../focuslog";
import { appearance, attempt, fmtTime, fmtUsd, setAppearance, setThemePref, setWallpaperFile, themePref, useAsync, type ThemePref } from "../util";
import { DEFAULT_APPEARANCE, TEXT_MAX, TEXT_MIN, textSize, type Appearance as Look } from "../appearance";
import { CommitInput, decimal, formatOptional, optionalDecimal, optionalUrl, required, trimmed, useAutoSave, whole } from "../fields";
import { UserMdEditor } from "./Persona";
import { ProjectsSettings } from "./Projects";
import { SkillsSettings } from "./Skills";
import { McpSettings } from "./McpSettings";
import { DEFAULT_BOT_MODEL_KEY, EffortSelect, RolesEditor, type BotModelDefault } from "./BotView";

const TABS = ["providers", "custom models", "user", "notifications", "projects", "mcp", "skills", "budgets & tasks", "telemetry", "appearance", "about"] as const;
const TAB_ICON: Record<(typeof TABS)[number], string> = {
  providers: "key",
  user: "user",
  "custom models": "cube",
  notifications: "bell",
  projects: "folder",
  mcp: "link",
  skills: "bulb",
  "budgets & tasks": "coins",
  telemetry: "chart-line-up",
  appearance: "palette",
  about: "info",
};
type Tab = (typeof TABS)[number];

/** `onProjectsChanged`: a project was added, edited or deleted here (the shell's project list reloads).
 *  `hiddenBots`: the ids left out of the sidebar, which `onUnhideBot` puts back. */
export function SettingsView({ onProjectsChanged, bots, hiddenBots, onUnhideBot }: { onProjectsChanged?: () => void; bots: Bot[]; hiddenBots: number[]; onUnhideBot: (id: number) => void }) {
  const [tab, setTab] = useState<Tab>("providers");
  return (
    <div className="settings-view">
      <header className="view-head">
        <h2>{t.settings.title}</h2>
        <div className="tabs" role="tablist">{TABS.map((k) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}><Icon name={TAB_ICON[k]} /> {t.settings.tabs[k]}</button>)}</div>
      </header>
      <div className="page">
        {tab === "providers" && <Providers />}
        {tab === "custom models" && <><DefaultBotModel /><CustomModels /></>}
        {tab === "user" && <UserProfile />}
        {tab === "notifications" && <Notifications />}
        {tab === "projects" && <ProjectsSettings onChanged={onProjectsChanged} />}
        {tab === "mcp" && <McpSettings />}
        {tab === "skills" && <SkillsSettings />}
        {tab === "budgets & tasks" && <BudgetsTasks />}
        {tab === "telemetry" && <Telemetry />}
        {tab === "appearance" && <Appearance hiddenBots={bots.filter((b) => hiddenBots.includes(b.id))} onUnhideBot={onUnhideBot} />}
        {tab === "about" && <About />}
      </div>
    </div>
  );
}

/** A JSON setting, saved as soon as it is set; a value the backend rejects puts the saved one back. */
function useSetting<T>(key: string, fallback: T) {
  const [value, setValue] = useState<T>(fallback);
  const saved = useRef(fallback);
  const touched = useRef(false);
  const ui = useUi();
  useEffect(() => {
    api.settingsGet<T>(key).then((v) => {
      if (v == null) return;
      saved.current = v;
      if (!touched.current) setValue(v);
    }, (e) => ui.error(String(e)));
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const q = useAutoSave<T>(async (v) => {
    try {
      await api.settingsSet(key, v);
      saved.current = v;
    } catch (e) {
      if (!q.dirty) setValue(saved.current);
      throw e;
    }
  }, { keep: false });
  const save = (v: T) => {
    touched.current = true;
    setValue(v);
    q.stage(v);
    void q.flush();
  };
  return [value, save] as const;
}

// ---------- providers ----------
function Providers() {
  const status = useAsync(api.authStatus, []);
  const storeError = useAsync(api.authStoreError, []);
  const oauth = useAsync(api.authOauthProviders, []);
  // Every kind: a judge-only provider (TypeSafe) takes a key too.
  const providers = useAsync(() => api.catalogProviders(false, "any"), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [keyProvider, setKeyProvider] = useState("");
  const [key, setKey] = useState("");
  const ui = useUi();
  const st = status.data ?? [];

  const login = async (id: string, name: string, warning: string | null) => {
    if (warning && !(await ui.ask(t.settings.loginWarning(name, warning)))) return;
    setBusy(id);
    attempt(async () => { await api.authLogin(id); }, ui.error).finally(() => {
      setBusy(null);
      status.reload();
    });
  };

  return (
    <>
      {storeError.data && (
        <div className="card banner-error">
          {t.settings.credentialStoreFailed(storeError.data)}
        </div>
      )}
      <div className="card">
        <h4>{t.settings.subscriptions}</h4>
        {oauth.error && <div className="error">{oauth.error}</div>}
        {oauth.data?.map((p) => {
          const s = st.find((x) => x.provider === p.id && x.source === "oauth");
          return (
            <div key={p.id} className="row provider-row">
              <b className="grow">{p.name}</b>
              {s ? (
                <span className="small"><Icon name="check" /> {s.email ?? t.settings.loggedIn}{s.expires_at && `${t.common.sep}${t.settings.tokenUntil(fmtTime(s.expires_at))}`}</span>
              ) : (
                <span className="muted small">{t.settings.notLoggedIn}</span>
              )}
              <button disabled={busy != null} onClick={() => login(p.id, p.name, p.warning)}><Icon name="sign-in-alt" /> {busy === p.id ? t.settings.waitingBrowser : s ? t.settings.relogin : t.settings.login}</button>
              {s && <button className="ghost" onClick={() => attempt(async () => { await api.authRemove(p.id); status.reload(); }, ui.error)}><Icon name="sign-out-alt" /> {t.settings.logout}</button>}
            </div>
          );
        })}
      </div>
      <div className="card">
        <h4>{t.settings.apiKeys}</h4>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            attempt(async () => { await api.authSetApiKey(keyProvider, key); setKey(""); status.reload(); }, ui.error);
          }}
        >
          <input list="providers" placeholder={t.settings.providerPlaceholder} value={keyProvider} onChange={(e) => setKeyProvider(e.target.value)} />
          <datalist id="providers">{providers.data?.map((p) => <option key={p} value={p} />)}</datalist>
          <input className="grow" type="password" placeholder={t.settings.apiKey} value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" />
          <button type="submit" disabled={!keyProvider || !key}><Icon name="key" /> {t.settings.saveKey}</button>
        </form>
        <p className="muted small">{t.settings.keysStored}</p>
      </div>
      <div className="card">
        <h4>{t.settings.configuredCredentials}</h4>
        {status.error && <div className="error">{status.error}</div>}
        <Table rows={st} cols={[
          { h: t.settings.colProvider, f: (r) => r.provider },
          { h: t.settings.colSource, f: (r) => (r.source === "env" ? `env ${r.env_var ?? ""}` : r.source) },
          { h: t.settings.colAccount, f: (r) => r.email ?? "" },
          { h: t.settings.colExpires, f: (r) => (r.expires_at ? fmtTime(r.expires_at) : "") },
          { h: "", f: (r) => r.source !== "env" && <button className="ghost small" aria-label={t.settings.removeCredential(r.provider)} title={t.common.delete} onClick={() => attempt(async () => { await api.authRemove(r.provider); status.reload(); }, ui.error)}><Icon name="trash" /></button> },
        ]} />
      </div>
    </>
  );
}

// ---------- custom models ----------
const APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", "ollama-chat"];
const emptyModel = (): Model => ({
  provider: "local", id: "", name: "", api: "openai-completions", base_url: "http://localhost:8080/v1", reasoning: false,
  input: ["text"], cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, context_window: 32768, max_tokens: 8192, headers: {},
});

const modelRef = (m: Model) => `${m.provider}/${m.id}`;

/** The model fields a new bot's form starts with; unset = an empty form. */
function DefaultBotModel() {
  const [d, save] = useSetting<BotModelDefault | null>(DEFAULT_BOT_MODEL_KEY, null);
  const v: BotModelDefault = d ?? { model: "", effort: null, model_roles: {} };
  const set = (patch: Partial<BotModelDefault>) => save({ ...v, ...patch });
  return (
    <div className="card form">
      <h4>{t.settings.defaultBotModel}</h4>
      <div className="row role-row">
        <div className="role-name"><b>{t.bot.botModel}</b></div>
        <ModelPicker value={v.model || null} placeholder={t.bot.pickBotModel} onChange={(model) => set({ model })} />
        <EffortSelect role="default" modelRef={v.model} value={v.effort} label={t.bot.botEffort} unset={t.bot.effortUnset} onChange={(effort) => set({ effort })} />
        {d && <button type="button" className="ghost small" onClick={() => save(null)}><Icon name="undo" /> {t.settings.resetLook}</button>}
      </div>
      <RolesEditor model={v.model} roles={v.model_roles} onRoles={(model_roles) => set({ model_roles })} />
    </div>
  );
}

/** The form adds a model with its button; a model opened from the list saves each change (its provider and id
 *  are what bots refer to it by, so they stay as they are: remove it and add it again to change them). */
function CustomModels() {
  const list = useAsync(api.customModels, []);
  const [m, setM] = useState<Model>(emptyModel);
  /** The ref of the saved model in the form; null = a new one. */
  const [editing, setEditing] = useState<string | null>(null);
  const latest = useRef(m);
  const ui = useUi();
  const q = useAutoSave<Model>(async (model) => {
    await api.customModelSave(model);
    list.reload();
  });
  const set = (patch: Partial<Model>) => {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setM(next);
    if (editing) {
      q.stage({ ...next, name: next.name || next.id });
      void q.flush();
    }
  };
  const open = (model: Model | null) => {
    void q.flush();
    latest.current = model ?? emptyModel();
    setM(latest.current);
    setEditing(model && modelRef(model));
  };
  const cost = (k: keyof Model["cost"], v: number) => set({ cost: { ...latest.current.cost, [k]: v } });
  // "text" always, then the checked ones of "image" and "audio".
  const takes = (kind: "image" | "audio", on: boolean) =>
    set({ input: ["text", "image", "audio"].filter((k) => k === "text" || (k === kind ? on : latest.current.input.includes(k))) });
  return (
    <>
      <div className="card">
        <h4>{t.settings.customModels}</h4>
        {list.error && <div className="error">{list.error}</div>}
        <Table rows={list.data ?? []} cols={[
          { h: t.settings.colRef, f: (r) => modelRef(r) },
          { h: t.settings.colName, f: (r) => r.name },
          { h: t.settings.colApi, f: (r) => r.api },
          { h: t.settings.colBaseUrl, f: (r) => r.base_url },
          { h: t.settings.colCtx, f: (r) => r.context_window, num: true },
          { h: "", f: (r) => (
            <span className="row">
              <button className="ghost small" aria-label={t.settings.editModel} title={t.common.edit} onClick={() => open(r)}><Icon name="pencil" /></button>
              <button className="ghost small" aria-label={t.settings.removeModel} title={t.common.delete} onClick={() => attempt(async () => {
                if (editing === modelRef(r)) { q.discard(); open(null); }
                await api.customModelRemove(modelRef(r));
                list.reload();
              }, ui.error)}><Icon name="trash" /></button>
            </span>
          ) },
        ]} />
      </div>
      <form
        className="card form"
        onSubmit={(e) => {
          e.preventDefault();
          if (editing) return;
          const model = latest.current;
          attempt(async () => { await api.customModelSave({ ...model, name: model.name || model.id }); open(null); list.reload(); }, ui.error);
        }}
      >
        <h4>{t.settings.addUpdate}</h4>
        <div className="row">
          <label>{t.settings.provider}<CommitInput required readOnly={editing != null} value={m.provider} parse={required} onCommit={(provider) => set({ provider })} /></label>
          <label className="grow">{t.settings.modelId}<CommitInput required readOnly={editing != null} value={m.id} parse={required} onCommit={(id) => set({ id })} /></label>
          <label className="grow">{t.settings.displayName}<CommitInput value={m.name} parse={trimmed} onCommit={(name) => set({ name })} /></label>
        </div>
        <div className="row">
          <label>{t.settings.wireApi}<select value={m.api} onChange={(e) => set({ api: e.target.value })}>{APIS.map((a) => <option key={a}>{a}</option>)}</select></label>
          <label className="grow">{t.settings.baseUrl}<CommitInput required value={m.base_url} parse={(s) => optionalUrl(s) || undefined} onCommit={(base_url) => set({ base_url })} /></label>
        </div>
        <div className="row">
          <label>{t.settings.contextWindow}<CommitInput type="number" min={1} value={m.context_window} parse={whole(1)} onCommit={(context_window) => set({ context_window })} /></label>
          <label>{t.settings.maxOutput}<CommitInput type="number" min={1} value={m.max_tokens} parse={whole(1)} onCommit={(max_tokens) => set({ max_tokens })} /></label>
          <label className="check"><input type="checkbox" checked={m.reasoning} onChange={(e) => set({ reasoning: e.target.checked })} /> {t.picker.reasoning}</label>
          <label className="check"><input type="checkbox" checked={m.input.includes("image")} onChange={(e) => takes("image", e.target.checked)} /> {t.picker.imageInput}</label>
          <label className="check"><input type="checkbox" checked={m.input.includes("audio")} onChange={(e) => takes("audio", e.target.checked)} /> {t.picker.audioInput}</label>
        </div>
        <div className="row">
          {(["input", "output", "cache_read", "cache_write"] as const).map((k) => (
            <label key={k}>{t.settings.costLabel[k]}<CommitInput type="number" min={0} step="0.01" value={m.cost[k]} parse={decimal(0)} onCommit={(v) => cost(k, v)} /></label>
          ))}
        </div>
        <div className="row end">
          <button type="button" className="ghost" onClick={() => open(null)}><Icon name="cross-small" /> {editing ? t.common.close : t.settings.clear}</button>
          {!editing && <button type="submit"><Icon name="plus" /> {t.settings.saveModel}</button>}
        </div>
      </form>
    </>
  );
}

// ---------- notifications ----------
const KINDS: NotificationKind[] = ["needs_input", "budget_exceeded", "quota_low", "quota_exhausted", "routine_result", "bot_reply", "disk_low", "project_registered"];
const DISCORD_BY_DEFAULT = new Set<NotificationKind>(["needs_input", "budget_exceeded", "quota_low", "quota_exhausted", "disk_low"]);
type Channel = "os" | "discord";
type Routes = Partial<Record<NotificationKind, Channel[]>>;

function Notifications() {
  const [webhook, saveWebhook] = useSetting<string>("discord_webhook_url", "");
  const [routes, saveRoutes] = useSetting<Routes>("notify_routes", {});
  const [quotaLow, saveQuotaLow] = useSetting<number>("quota_low_threshold", 0.9);
  const [quotaPoll, saveQuotaPoll] = useSetting<number>("quota_poll_min", 10);
  const [targetWarn, saveTargetWarn] = useSetting<number>("target_size_warn_gb", 20);
  const over = useAsync(api.targetSizeOver, []);
  const [testing, setTesting] = useState<string | null>(null);
  const [testResult, setTestResult] = useState("");
  const ui = useUi();

  // Missing kinds fall back to: OS, plus Discord for actionable kinds when a webhook is set (notify::routes).
  const effective = (kind: NotificationKind): Channel[] => routes[kind] ?? (webhook && DISCORD_BY_DEFAULT.has(kind) ? ["os", "discord"] : ["os"]);
  const toggle = (kind: NotificationKind, ch: Channel) => {
    const cur = effective(kind);
    saveRoutes({ ...routes, [kind]: cur.includes(ch) ? cur.filter((c) => c !== ch) : [...cur, ch] });
  };
  const test = (ch: Channel) => {
    setTesting(ch);
    setTestResult("");
    attempt(async () => {
      await api.notifyTest(ch);
      setTestResult(t.settings.testSent(ch));
    }, ui.error).finally(() => setTesting(null));
  };

  return (
    <>
      <div className="card form">
        <h4>{t.settings.discordWebhook}</h4>
        <div className="row">
          <CommitInput className="grow" type="password" placeholder="https://discord.com/api/webhooks/…" value={webhook} parse={optionalUrl} onCommit={saveWebhook} autoComplete="off" />
          <button disabled={!webhook || testing != null} onClick={() => test("discord")}><Icon name="paper-plane" /> {testing === "discord" ? t.settings.sending : t.settings.testSend}</button>
        </div>
      </div>
      <div className="card">
        <div className="row">
          <h4>{t.settings.routing}</h4>
          <div className="spacer" />
          <button disabled={testing != null} onClick={() => test("os")}><Icon name="bell" /> {t.settings.testOs}</button>
          <button className="ghost" onClick={() => api.badgeTest(3)}><Icon name="bell-ring" /> {t.settings.testBadge}</button>
          <button className="ghost" onClick={() => api.badgeTest(0)}><Icon name="cross-small" /> {t.settings.clearBadge}</button>
        </div>
        <table>
          <thead><tr><th>{t.settings.colEvent}</th><th>{t.settings.colOs}</th><th>{t.settings.colDiscord}</th></tr></thead>
          <tbody>
            {KINDS.map((kind) => {
              const ch = effective(kind);
              return (
                <tr key={kind}>
                  <td>{t.settings.kinds[kind] ?? kind}{!routes[kind] && <span className="muted small">{t.settings.defaultRoute}</span>}</td>
                  <td><input type="checkbox" checked={ch.includes("os")} onChange={() => toggle(kind, "os")} /></td>
                  <td><input type="checkbox" checked={ch.includes("discord")} onChange={() => toggle(kind, "discord")} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="muted small">{t.settings.routingHint}</p>
        {testResult && <p className="muted small">{testResult}</p>}
      </div>
      <div className="card form">
        <div className="row">
          <label>{t.settings.quotaLow}<CommitInput type="number" min={0} max={1} step={0.05} value={quotaLow} parse={decimal(0, 1)} onCommit={saveQuotaLow} /></label>
          <label>{t.settings.quotaPoll}<CommitInput type="number" min={0} value={quotaPoll} parse={whole(0)} onCommit={saveQuotaPoll} /></label>
          <label>{t.settings.targetWarn}<CommitInput type="number" min={0} value={targetWarn} parse={decimal(0)} onCommit={saveTargetWarn} /></label>
        </div>
        <div className="muted small">
          {(over.data ?? []).length === 0
            ? t.app.nothingToReport
            : (over.data ?? []).map((d) => <div key={d.path}>{t.settings.targetOver(d.name, d.gb.toFixed(1), String(d.limit_gb))}</div>)}
        </div>
      </div>
    </>
  );
}

// ---------- budgets & tasks ----------
type SandboxCfg = { backend: "host" | "podman"; podman: string; image: string; network: boolean; memory: string; cpus: string; pids: number };
const SANDBOX_DEFAULT: SandboxCfg = { backend: "host", podman: "podman", image: "localhost/ioti-sandbox:latest", network: false, memory: "512m", cpus: "1", pids: 256 };

/** Execution backend of the bash tool. Text fields save when left; the backend validates and rejects bad values. */
function Sandbox() {
  const [cfg, save] = useSetting<Partial<SandboxCfg>>("sandbox", {});
  const c = { ...SANDBOX_DEFAULT, ...cfg };
  const text = (k: "podman" | "image" | "memory" | "cpus") => (
    <CommitInput value={c[k]} parse={required} onCommit={(v) => save({ ...cfg, [k]: v })} />
  );
  return (
    <div className="card form">
      <h4>{t.settings.sandbox}</h4>
      <div className="row">
        <label>{t.settings.sandboxBackend}
          <select value={c.backend} onChange={(e) => save({ ...cfg, backend: e.target.value as SandboxCfg["backend"] })}>
            <option value="host">host</option>
            <option value="podman">podman</option>
          </select>
        </label>
        <label>{t.settings.sandboxPodman}{text("podman")}</label>
        <label>{t.settings.sandboxImage}{text("image")}</label>
      </div>
      <div className="row">
        <label>{t.settings.sandboxMemory}{text("memory")}</label>
        <label>{t.settings.sandboxCpus}{text("cpus")}</label>
        <label>{t.settings.sandboxPids}<CommitInput type="number" min={1} step={1} value={c.pids} parse={whole(1)} onCommit={(n) => save({ ...cfg, pids: n })} /></label>
      </div>
      <label className="check"><input type="checkbox" checked={c.network} onChange={(e) => save({ ...cfg, network: e.target.checked })} /> {t.settings.sandboxNetwork}</label>
      <p className="muted small">{t.settings.sandboxHint}</p>
    </div>
  );
}

type CommandLimit = { name: string; limit: number };

/** The commands agents run at most `limit` at a time (build_env.rs); a name the backend rejects puts the list back. */
function CommandLimits() {
  const [limits, save] = useSetting<CommandLimit[]>("command_limits", [{ name: "cargo", limit: 1 }]);
  const [name, setName] = useState("");
  const [limit, setLimit] = useState(1);
  const put = (i: number, patch: Partial<CommandLimit>) => save(limits.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const index = (l: CommandLimit) => limits.indexOf(l);
  return (
    <div className="card form">
      <h4>{t.settings.commandLimits}</h4>
      <Table rows={limits} empty={t.settings.noCommandLimits} cols={[
        { h: t.settings.commandName, f: (l) => <CommitInput aria-label={t.settings.commandName} value={l.name} parse={required} onCommit={(name) => put(index(l), { name })} /> },
        { h: t.settings.commandLimit, f: (l) => <CommitInput aria-label={t.settings.commandLimit} type="number" min={1} step={1} value={l.limit} parse={whole(1)} onCommit={(limit) => put(index(l), { limit })} /> },
        { h: "", f: (l) => <button className="ghost small" aria-label={t.settings.removeCommandLimit(l.name)} title={t.common.delete} onClick={() => save(limits.filter((x) => x !== l))}><Icon name="trash" /></button> },
      ]} />
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          save([...limits, { name: name.trim(), limit }]);
          setName("");
          setLimit(1);
        }}
      >
        <input className="grow" placeholder={t.settings.commandName} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
        <CommitInput aria-label={t.settings.commandLimit} type="number" min={1} step={1} value={limit} parse={whole(1)} onCommit={setLimit} />
        <button type="submit" disabled={!name.trim()}><Icon name="plus" /> {t.common.add}</button>
      </form>
    </div>
  );
}

function BudgetsTasks() {
  const [daily, saveDaily] = useSetting<number | null>("budget_daily_usd", null);
  const [monthly, saveMonthly] = useSetting<number | null>("budget_monthly_usd", null);
  const [maxTasks, saveMaxTasks] = useSetting<number>("max_concurrent_tasks", 4);
  const [scopeCheck, saveScopeCheck] = useSetting<boolean>("scope_check", false);
  const [letters, saveLetters] = useSetting<number>("letter_chain_max", 10);
  const [forgetModel, saveForgetModel] = useSetting<string | null>("forget_model", null);
  return (
    <>
      <div className="card form">
        <h4>{t.settings.budgets}</h4>
        <div className="row">
          <label>{t.settings.dailyLimit}<CommitInput type="number" step="0.01" value={daily} format={formatOptional} parse={optionalDecimal(0)} onCommit={saveDaily} /></label>
          <label>{t.settings.monthlyLimit}<CommitInput type="number" step="0.01" value={monthly} format={formatOptional} parse={optionalDecimal(0)} onCommit={saveMonthly} /></label>
        </div>
        <p className="muted small">{t.settings.budgetHint} {daily != null && t.settings.daily(fmtUsd(daily))}</p>
      </div>
      <div className="card form">
        <h4>{t.settings.tasks}</h4>
        <div className="row">
          <label>{t.settings.maxTasks}<CommitInput type="number" min={1} step={1} value={maxTasks} parse={whole(1)} onCommit={saveMaxTasks} /></label>
        </div>
        <label className="check"><input type="checkbox" checked={scopeCheck} onChange={(e) => saveScopeCheck(e.target.checked)} /> {t.settings.scopeCheck}</label>
      </div>
      <CommandLimits />
      <div className="card form">
        <h4>{t.settings.letters}</h4>
        <div className="row">
          <label>{t.settings.letterChainMax}<CommitInput type="number" min={1} step={1} value={letters} parse={whole(1)} onCommit={saveLetters} /></label>
        </div>
      </div>
      <Sandbox />
      <div className="card form">
        <h4>{t.settings.forgetAgent}</h4>
        <div className="row">
          <label>{t.settings.model} <ModelPicker value={forgetModel} placeholder={t.settings.botsOwnModel} onChange={(ref) => saveForgetModel(ref)} /></label>
          {forgetModel && <button className="ghost small" onClick={() => saveForgetModel(null)}><Icon name="undo" /> {t.settings.resetLook}</button>}
        </div>
        <p className="muted small">{t.settings.forgetHint}</p>
      </div>
    </>
  );
}

// ---------- user (USER.md) ----------
function UserProfile() {
  const [max, saveMax] = useSetting<number>("user_md_max_chars", 3000);
  return (
    <>
      <UserMdEditor max={max} />
      <div className="card form">
        <h4>{t.settings.userMdLimit}</h4>
        <div className="row">
          <label>{t.settings.maxChars}<CommitInput type="number" min={200} value={max} parse={whole(200)} onCommit={saveMax} /></label>
        </div>
        <p className="muted small">{t.settings.userMdHint}</p>
      </div>
    </>
  );
}

// ---------- telemetry ----------
function Telemetry() {
  const [endpoint, saveEndpoint] = useSetting<string>("otlp_endpoint", "");
  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState("");
  const ui = useUi();
  const exportNow = () => {
    setExporting(true);
    setExported("");
    attempt(async () => {
      const n = await api.exportOtlpNow();
      setExported(t.settings.exportedSpans(n));
    }, ui.error).finally(() => setExporting(false));
  };
  return (
    <div className="card form">
      <h4>{t.settings.otel}</h4>
      <div className="row">
        <CommitInput className="grow" placeholder="http://localhost:4318" value={endpoint} parse={optionalUrl} onCommit={saveEndpoint} autoComplete="off" />
        <button disabled={!endpoint || exporting} onClick={exportNow}><Icon name="file-export" /> {exporting ? t.settings.exporting : t.settings.exportNow}</button>
      </div>
      <p className="muted small">
        OTLP/HTTP JSON (<code>/v1/traces</code>). {t.settings.otelHint1} {t.settings.otelHint2}
      </p>
      {exported && <p className="muted small">{exported}</p>}
    </div>
  );
}

// ---------- appearance ----------
/** The body text size: a slider and a pt field that follow each other. Both take half points (dragging, typing);
 *  the arrow keys step by whole points. The field commits each value in range as it is typed, the rest on Enter or blur. */
function TextSize({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  /** What is typed in the field while it differs from the value; null = the field shows the value. */
  const [draft, setDraft] = useState<string | null>(null);
  const keys = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") return settle();
    const up = e.key === "ArrowUp" || e.key === "ArrowRight";
    if (!up && e.key !== "ArrowDown" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    setDraft(null);
    onChange(textSize(up ? Math.floor(value) + 1 : Math.ceil(value) - 1)!);
  };
  const type = (s: string) => {
    setDraft(s);
    const n = Number(s);
    if (s.trim() && n >= TEXT_MIN && n <= TEXT_MAX) onChange(textSize(n)!);
  };
  /** Out of range or half typed: the nearest size in range, or the current one back. */
  const settle = () => {
    const n = Number(draft);
    if (draft?.trim() && Number.isFinite(n)) onChange(textSize(n)!);
    setDraft(null);
  };
  return (
    <label>{t.settings.textSize}
      <div className="row">
        <input type="range" className="grow" min={TEXT_MIN} max={TEXT_MAX} step={0.5} value={value} onKeyDown={keys} onChange={(e) => onChange(+e.target.value)} />
        <span className="unit-field">
          <input type="number" min={TEXT_MIN} max={TEXT_MAX} step={0.5} value={draft ?? value} aria-label={t.settings.textSize} onKeyDown={keys} onChange={(e) => type(e.target.value)} onBlur={settle} />pt
        </span>
      </div>
    </label>
  );
}

const HUES = [240, 200, 160, 110, 45, 5, 320, 280];
const ACCENTS = [80, 45, 20, 350, 150, 190];
function Appearance({ hiddenBots, onUnhideBot }: { hiddenBots: Bot[]; onUnhideBot: (id: number) => void }) {
  const [theme, setTheme] = useState<ThemePref>(themePref);
  const [language, setLanguage] = useState<LangPref>(langPref);
  const [look, setLook] = useState<Look>(appearance);
  const file = useRef<HTMLInputElement>(null);
  const ui = useUi();
  const change = (patch: Partial<Look>) => { const next = { ...look, ...patch }; setLook(next); setAppearance(next); };
  const pickWall = (f: File) => setWallpaperFile(f).then((sample) => change({ wall: "custom", sample }), () => ui.error(t.settings.wallTooBig));
  const pickLanguage = (p: LangPref) => {
    setLanguage(p);
    setLangPref(p);
    api.settingsSet(LANG_KEY, p).catch((e) => ui.error(String(e)));
  };
  return (
    <>
      <div className="card form">
        <h4>{t.settings.theme}</h4>
        <div className="tabs" role="tablist" aria-label={t.settings.theme}>
          {(["system", "light", "dark"] as const).map((k) => (
            <button key={k} role="tab" aria-selected={theme === k} onClick={() => { setThemePref(k); setTheme(k); }}>
              {t.settings.themes[k]}
            </button>
          ))}
        </div>
        <p className="muted small">{t.settings.themeHint}</p>
      </div>
      <div className="card form">
        <h4>{t.settings.colors}</h4>
        <label>{t.settings.hue}
          <div className="row"><input type="range" className="grow" min={0} max={360} step={5} value={look.hue} onChange={(e) => change({ hue: +e.target.value })} /><span className="num narrow">{look.hue}</span></div>
        </label>
        <div className="swatches">{HUES.map((h) => <button key={h} type="button" aria-label={`${t.settings.hue} ${h}`} aria-pressed={look.hue === h} style={{ "--c": `oklch(0.65 0.15 ${h})` } as CSSProperties} onClick={() => change({ hue: h })} />)}</div>
        <label>{t.settings.accentHue}
          <div className="row"><input type="range" className="grow" min={0} max={360} step={5} value={look.accent} onChange={(e) => change({ accent: +e.target.value })} /><span className="num narrow">{look.accent}</span></div>
        </label>
        <div className="swatches">{ACCENTS.map((h) => <button key={h} type="button" aria-label={`${t.settings.accentHue} ${h}`} aria-pressed={look.accent === h} style={{ "--c": `oklch(0.86 0.165 ${h})` } as CSSProperties} onClick={() => change({ accent: h })} />)}</div>
        <p className="muted small">{t.settings.colorsHint}</p>
      </div>
      <div className="card form">
        <h4>{t.settings.wallpaper}</h4>
        <div className="row wrap">
          <div className="tabs" role="tablist" aria-label={t.settings.wallpaper}>
            {(["bundled", "none", "custom"] as const).map((k) => (
              <button key={k} role="tab" aria-selected={look.wall === k} onClick={() => (k === "custom" && !look.sample ? file.current?.click() : change({ wall: k }))}>{t.settings.walls[k]}</button>
            ))}
          </div>
          {look.wall === "custom" && <button type="button" onClick={() => file.current?.click()}><Icon name="picture" /> {t.settings.wallChoose}</button>}
          <input ref={file} type="file" accept="image/*" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) pickWall(f); }} />
        </div>
        <label>{t.settings.wallDim}
          <div className="row"><input type="range" className="grow" min={0} max={90} step={5} value={look.dim} disabled={look.wall === "none"} onChange={(e) => change({ dim: +e.target.value })} /><span className="num narrow">{look.dim}%</span></div>
        </label>
        <p className="muted small">{t.settings.wallHint}</p>
      </div>
      <div className="card form">
        <h4>{t.settings.fonts}</h4>
        <TextSize value={look.size} onChange={(size) => change({ size })} />
        <div className="grid2">
          <label>{t.settings.fontUi}<FontPicker value={look.ui} label={t.settings.fontUi} onChange={(ui) => change({ ui })} /></label>
          <label>{t.settings.fontMono}<FontPicker mono value={look.mono} label={t.settings.fontMono} onChange={(mono) => change({ mono })} /></label>
        </div>
        <p className="muted small">{t.settings.fontsHint}</p>
      </div>
      <div className="card form">
        <h4>{t.settings.effects}</h4>
        <label className="check"><input type="checkbox" checked={look.blur} onChange={(e) => change({ blur: e.target.checked })} /> {t.settings.blur}</label>
        <p className="muted small">{t.settings.blurHint}</p>
        <div className="row"><button type="button" className="ghost" onClick={() => change(DEFAULT_APPEARANCE)}><Icon name="undo" /> {t.settings.resetLook}</button></div>
      </div>
      <div className="card form">
        <h4>{t.settings.language}</h4>
        {/* Language names stay in their own language so either one can be found from the other. */}
        <div className="tabs" role="tablist" aria-label={t.settings.language}>
          {(["system", ...LANGS] as const).map((k) => (
            <button key={k} role="tab" aria-selected={language === k} onClick={() => pickLanguage(k)}>
              {k === "system" ? t.settings.languageSystem : LANG_NAME[k]}
            </button>
          ))}
        </div>
        <p className="muted small">{t.settings.languageHint}</p>
      </div>
      <div className="card form">
        <h4>{t.settings.hiddenBots}</h4>
        {hiddenBots.length === 0 && <div className="muted small">{t.settings.noHiddenBots}</div>}
        {hiddenBots.map((b) => (
          <div key={b.id} className="row provider-row">
            <Avatar avatar={b.avatar} name={b.name} size={24} />
            <b className="grow">{b.name}</b>
            <button onClick={() => onUnhideBot(b.id)}><Icon name="eye" /> {t.settings.unhideBot}</button>
          </div>
        ))}
        <p className="muted small">{t.settings.hiddenBotsHint}</p>
      </div>
    </>
  );
}

// ---------- about ----------
/** An external link opened in the browser (the webview does not navigate). */
function ExtLink({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} className="link" onClick={(e) => { e.preventDefault(); api.openLink(href); }}>{children}</a>;
}

function About() {
  return (
    <>
      <div className="card form">
        <h4>{t.settings.license}</h4>
        <p>{t.settings.licenseText} <ExtLink href="https://github.com/gitdmnt/ioti">github.com/gitdmnt/ioti</ExtLink></p>
      </div>
      <div className="card form">
        <h4>{t.settings.credits}</h4>
        {/* The Flaticon License requires this attribution with a link; it stays untranslated. */}
        <p>Uicons by <ExtLink href="https://www.flaticon.com/uicons">Flaticon</ExtLink></p>
        <p className="muted small">{t.settings.creditsOmp} <ExtLink href="https://github.com/can1357/oh-my-pi">github.com/can1357/oh-my-pi</ExtLink></p>
      </div>
      {focusLogEnabled && <FocusLog />}
    </>
  );
}

/** Dev builds: the focus record (src/focuslog.ts), newest first. */
function FocusLog() {
  const [entries, setEntries] = useState(readFocusLog);
  useEffect(() => onFocusLog(() => setEntries(readFocusLog())), []);
  const text = focusLogText([...entries].reverse());
  return (
    <div className="card form">
      <h4>{t.settings.focusLog}</h4>
      <p className="muted small">{t.settings.focusLogHint}</p>
      <div className="row">
        <button className="ghost" disabled={!entries.length} onClick={() => navigator.clipboard.writeText(text)}><Icon name="copy" /> {t.settings.focusLogCopy}</button>
        <button className="ghost" disabled={!entries.length} onClick={clearFocusLog}><Icon name="trash" /> {t.settings.focusLogClear}</button>
      </div>
      {entries.length ? <pre className="small" style={{ maxHeight: 360, overflow: "auto", whiteSpace: "pre-wrap" }}>{text}</pre> : <p className="muted small">{t.settings.focusLogEmpty}</p>}
    </div>
  );
}

const LANG_NAME = { ja: "日本語", en: "English" } as const;
