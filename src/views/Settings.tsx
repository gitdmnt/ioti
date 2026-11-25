import { useEffect, useState } from "react";
import { api, type Model, type NotificationKind } from "../api";
import { Icon, ModelPicker, Table, useToast } from "../components";
import { LANG_KEY, LANGS, langPref, setLangPref, t, type LangPref } from "../i18n";
import { attempt, fmtTime, fmtUsd, setThemePref, themePref, useAsync, type ThemePref } from "../util";
import { UserMdEditor } from "./Persona";

const TABS = ["providers", "custom models", "user", "notifications", "budgets & workers", "telemetry", "appearance"] as const;
const TAB_ICON: Record<(typeof TABS)[number], string> = {
  providers: "key",
  user: "user",
  "custom models": "cube",
  notifications: "bell",
  "budgets & workers": "coins",
  telemetry: "chart-line-up",
  appearance: "palette",
};
type Tab = (typeof TABS)[number];

export function SettingsView() {
  const [tab, setTab] = useState<Tab>("providers");
  return (
    <div className="settings-view">
      <header className="view-head">
        <h2>{t.settings.title}</h2>
        <div className="tabs" role="tablist">{TABS.map((k) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}><Icon name={TAB_ICON[k]} /> {t.settings.tabs[k]}</button>)}</div>
      </header>
      <div className="page">
        {tab === "providers" && <Providers />}
        {tab === "custom models" && <CustomModels />}
        {tab === "user" && <UserProfile />}
        {tab === "notifications" && <Notifications />}
        {tab === "budgets & workers" && <BudgetsWorkers />}
        {tab === "telemetry" && <Telemetry />}
        {tab === "appearance" && <Appearance />}
      </div>
    </div>
  );
}

/** A JSON setting with local edit state; `save` persists it. */
function useSetting<T>(key: string, fallback: T) {
  const [value, setValue] = useState<T>(fallback);
  const toast = useToast();
  useEffect(() => {
    api.settingsGet<T>(key).then((v) => v != null && setValue(v), (e) => toast.error(String(e)));
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = (v: T = value) => attempt(async () => { await api.settingsSet(key, v); setValue(v); }, toast.error);
  return [value, setValue, save] as const;
}

// ---------- providers ----------
function Providers() {
  const status = useAsync(api.authStatus, []);
  const storeError = useAsync(api.authStoreError, []);
  const oauth = useAsync(api.authOauthProviders, []);
  const providers = useAsync(api.catalogProviders, []);
  const [busy, setBusy] = useState<string | null>(null);
  const [keyProvider, setKeyProvider] = useState("");
  const [key, setKey] = useState("");
  const toast = useToast();
  const st = status.data ?? [];

  const login = async (id: string, name: string, warning: string | null) => {
    if (warning && !(await toast.ask(t.settings.loginWarning(name, warning)))) return;
    setBusy(id);
    attempt(async () => { await api.authLogin(id); toast.push({ title: t.settings.loggedInTo(name), kind: "info" }); }, toast.error).finally(() => {
      setBusy(null);
      status.reload();
    });
  };

  return (
    <>
      {storeError.data && (
        <div className="card banner-error">
          {t.settings.keychainFailed(storeError.data)}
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
                <span className="ok small"><Icon name="check" /> {s.email ?? t.settings.loggedIn}{s.expires_at && `${t.common.sep}${t.settings.tokenUntil(fmtTime(s.expires_at))}`}</span>
              ) : (
                <span className="muted small">{t.settings.notLoggedIn}</span>
              )}
              <button disabled={busy != null} onClick={() => login(p.id, p.name, p.warning)}><Icon name="sign-in-alt" /> {busy === p.id ? t.settings.waitingBrowser : s ? t.settings.relogin : t.settings.login}</button>
              {s && <button className="ghost danger" onClick={() => attempt(async () => { await api.authRemove(p.id); status.reload(); }, toast.error)}><Icon name="sign-out-alt" /> {t.settings.logout}</button>}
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
            attempt(async () => { await api.authSetApiKey(keyProvider, key); setKey(""); status.reload(); }, toast.error);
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
          { h: "", f: (r) => r.source !== "env" && <button className="ghost danger small" aria-label={t.settings.removeCredential(r.provider)} title={t.common.delete} onClick={() => attempt(async () => { await api.authRemove(r.provider); status.reload(); }, toast.error)}><Icon name="trash" /></button> },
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

function CustomModels() {
  const list = useAsync(api.customModels, []);
  const [m, setM] = useState<Model>(emptyModel);
  const toast = useToast();
  const set = (patch: Partial<Model>) => setM({ ...m, ...patch });
  const cost = (k: keyof Model["cost"], v: string) => setM({ ...m, cost: { ...m.cost, [k]: +v || 0 } });
  return (
    <>
      <div className="card">
        <h4>{t.settings.customModels}</h4>
        {list.error && <div className="error">{list.error}</div>}
        <Table rows={list.data ?? []} cols={[
          { h: t.settings.colRef, f: (r) => `${r.provider}/${r.id}` },
          { h: t.settings.colName, f: (r) => r.name },
          { h: t.settings.colApi, f: (r) => r.api },
          { h: t.settings.colBaseUrl, f: (r) => r.base_url },
          { h: t.settings.colCtx, f: (r) => r.context_window, num: true },
          { h: "", f: (r) => (
            <span className="row">
              <button className="ghost small" aria-label={t.settings.editModel} title={t.common.edit} onClick={() => setM(r)}><Icon name="pencil" /></button>
              <button className="ghost danger small" aria-label={t.settings.removeModel} title={t.common.delete} onClick={() => attempt(async () => { await api.customModelRemove(`${r.provider}/${r.id}`); list.reload(); }, toast.error)}><Icon name="trash" /></button>
            </span>
          ) },
        ]} />
      </div>
      <form
        className="card form"
        onSubmit={(e) => {
          e.preventDefault();
          attempt(async () => { await api.customModelSave({ ...m, name: m.name || m.id }); setM(emptyModel()); list.reload(); }, toast.error);
        }}
      >
        <h4>{t.settings.addUpdate}</h4>
        <div className="row">
          <label>{t.settings.provider}<input required value={m.provider} onChange={(e) => set({ provider: e.target.value })} /></label>
          <label className="grow">{t.settings.modelId}<input required value={m.id} onChange={(e) => set({ id: e.target.value })} /></label>
          <label className="grow">{t.settings.displayName}<input value={m.name} onChange={(e) => set({ name: e.target.value })} /></label>
        </div>
        <div className="row">
          <label>{t.settings.wireApi}<select value={m.api} onChange={(e) => set({ api: e.target.value })}>{APIS.map((a) => <option key={a}>{a}</option>)}</select></label>
          <label className="grow">{t.settings.baseUrl}<input required value={m.base_url} onChange={(e) => set({ base_url: e.target.value })} /></label>
        </div>
        <div className="row">
          <label>{t.settings.contextWindow}<input type="number" value={m.context_window} onChange={(e) => set({ context_window: +e.target.value })} /></label>
          <label>{t.settings.maxOutput}<input type="number" value={m.max_tokens} onChange={(e) => set({ max_tokens: +e.target.value })} /></label>
          <label className="check"><input type="checkbox" checked={m.reasoning} onChange={(e) => set({ reasoning: e.target.checked })} /> {t.picker.reasoning}</label>
          <label className="check"><input type="checkbox" checked={m.input.includes("image")} onChange={(e) => set({ input: e.target.checked ? ["text", "image"] : ["text"] })} /> {t.picker.imageInput}</label>
        </div>
        <div className="row">
          {(["input", "output", "cache_read", "cache_write"] as const).map((k) => (
            <label key={k}>{t.settings.costLabel[k]}<input type="number" step="0.01" value={m.cost[k]} onChange={(e) => cost(k, e.target.value)} /></label>
          ))}
        </div>
        <div className="row end">
          <button type="button" className="ghost" onClick={() => setM(emptyModel())}><Icon name="cross-small" /> {t.settings.clear}</button>
          <button type="submit"><Icon name="disk" /> {t.settings.saveModel}</button>
        </div>
      </form>
    </>
  );
}

// ---------- notifications ----------
const KINDS: NotificationKind[] = ["issue_done", "issue_failed", "needs_input", "review_ready", "budget_exceeded", "quota_low", "quota_exhausted", "routine_result", "long_task_done", "disk_low"];
const DISCORD_BY_DEFAULT = new Set<NotificationKind>(["issue_done", "issue_failed", "needs_input", "review_ready", "budget_exceeded", "quota_low", "quota_exhausted", "disk_low"]);
type Channel = "os" | "discord";
type Routes = Partial<Record<NotificationKind, Channel[]>>;

function Notifications() {
  const [webhook, setWebhook, saveWebhook] = useSetting<string>("discord_webhook_url", "");
  const [routes, , saveRoutes] = useSetting<Routes>("notify_routes", {});
  const [escalate, setEscalate, saveEscalate] = useSetting<number>("escalate_after_min", 15);
  const [quotaLow, setQuotaLow, saveQuotaLow] = useSetting<number>("quota_low_threshold", 0.9);
  const [quotaPoll, setQuotaPoll, saveQuotaPoll] = useSetting<number>("quota_poll_min", 10);
  const [targetWarn, setTargetWarn, saveTargetWarn] = useSetting<number>("target_size_warn_gb", 20);
  const [testing, setTesting] = useState<string | null>(null);
  const toast = useToast();

  // Missing kinds fall back to: OS, plus Discord for actionable kinds when a webhook is set (notify::routes).
  const effective = (kind: NotificationKind): Channel[] => routes[kind] ?? (webhook && DISCORD_BY_DEFAULT.has(kind) ? ["os", "discord"] : ["os"]);
  const toggle = (kind: NotificationKind, ch: Channel) => {
    const cur = effective(kind);
    saveRoutes({ ...routes, [kind]: cur.includes(ch) ? cur.filter((c) => c !== ch) : [...cur, ch] });
  };
  const test = (ch: Channel) => {
    setTesting(ch);
    attempt(async () => {
      await api.notifyTest(ch);
      toast.push({ title: t.settings.testSent(ch), body: ch === "os" ? t.settings.testOsHint : undefined, kind: "info" });
    }, toast.error).finally(() => setTesting(null));
  };

  return (
    <>
      <div className="card form">
        <h4>{t.settings.discordWebhook}</h4>
        <div className="row">
          <input className="grow" type="password" placeholder="https://discord.com/api/webhooks/…" value={webhook} onChange={(e) => setWebhook(e.target.value)} autoComplete="off" />
          <button onClick={() => saveWebhook(webhook.trim())}><Icon name="disk" /> {t.common.save}</button>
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
      </div>
      <div className="card form">
        <div className="row">
          <label>{t.settings.escalate}<input type="number" min={1} value={escalate} onChange={(e) => setEscalate(+e.target.value)} onBlur={() => saveEscalate()} /></label>
          <label>{t.settings.quotaLow}<input type="number" min={0} max={1} step={0.05} value={quotaLow} onChange={(e) => setQuotaLow(+e.target.value)} onBlur={() => saveQuotaLow()} /></label>
          <label>{t.settings.quotaPoll}<input type="number" min={0} value={quotaPoll} onChange={(e) => setQuotaPoll(+e.target.value)} onBlur={() => saveQuotaPoll()} /></label>
          <label>{t.settings.targetWarn}<input type="number" min={0} value={targetWarn} onChange={(e) => setTargetWarn(+e.target.value)} onBlur={() => saveTargetWarn()} /></label>
        </div>
      </div>
    </>
  );
}

// ---------- budgets & workers ----------
/** A whole number of 1 or more with no upper bound. The field may be empty or odd while typing; leaving it
 * saves the number, or puts the saved one back when the text is not a whole number of 1 or more. */
function CountInput({ value, save }: { value: number; save: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number(text.trim());
    if (Number.isInteger(n) && n >= 1) {
      if (n !== value) save(n);
    } else setText(String(value));
  };
  return <input type="number" min={1} step={1} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} />;
}

function BudgetsWorkers() {
  const [daily, setDaily, saveDaily] = useSetting<number | null>("budget_daily_usd", null);
  const [monthly, setMonthly, saveMonthly] = useSetting<number | null>("budget_monthly_usd", null);
  const [maxIssues, , saveMaxIssues] = useSetting<number>("max_concurrent_issues", 2);
  const [maxTasks, , saveMaxTasks] = useSetting<number>("max_concurrent_tasks", 4);
  const [sync, setSync, saveSync] = useSetting<number>("github_sync_interval_secs", 300);
  const [fallbacks, , saveFallbacks] = useSetting<string[]>("fallback_models", []);
  const [forgetModel, , saveForgetModel] = useSetting<string | null>("forget_model", null);
  const num = (v: string) => (v === "" ? null : +v);
  return (
    <>
      <div className="card form">
        <h4>{t.settings.budgets}</h4>
        <div className="row">
          <label>{t.settings.dailyLimit}<input type="number" step="0.01" value={daily ?? ""} onChange={(e) => setDaily(num(e.target.value))} onBlur={() => saveDaily()} /></label>
          <label>{t.settings.monthlyLimit}<input type="number" step="0.01" value={monthly ?? ""} onChange={(e) => setMonthly(num(e.target.value))} onBlur={() => saveMonthly()} /></label>
        </div>
        <p className="muted small">{t.settings.budgetHint} {daily != null && t.settings.daily(fmtUsd(daily))}</p>
      </div>
      <div className="card form">
        <h4>{t.settings.workers}</h4>
        <div className="row">
          <label>{t.settings.maxIssues}<CountInput value={maxIssues} save={saveMaxIssues} /></label>
          <label>{t.settings.maxTasks}<CountInput value={maxTasks} save={saveMaxTasks} /></label>
          <label>{t.settings.syncInterval}<input type="number" min={30} value={sync} onChange={(e) => setSync(+e.target.value)} onBlur={() => saveSync()} /></label>
        </div>
        <div>
          <div className="muted small">{t.settings.fallbackHint}</div>
          {fallbacks.map((f, i) => (
            <div key={i} className="row">
              <span>{i + 2}.</span>
              <ModelPicker value={f} onChange={(ref) => saveFallbacks(fallbacks.map((x, j) => (j === i ? ref : x)))} />
              <button className="ghost danger small" aria-label={t.settings.removeFallback} title={t.common.remove} onClick={() => saveFallbacks(fallbacks.filter((_, j) => j !== i))}><Icon name="trash" /></button>
            </div>
          ))}
          <ModelPicker value={null} placeholder={t.settings.addFallback} onChange={(ref) => saveFallbacks([...fallbacks, ref])} />
        </div>
      </div>
      <div className="card form">
        <h4>{t.settings.forgetAgent}</h4>
        <div className="row">
          <label>{t.settings.model} <ModelPicker value={forgetModel} placeholder={t.settings.botsOwnModel} onChange={(ref) => saveForgetModel(ref)} /></label>
          {forgetModel && <button className="ghost small" onClick={() => saveForgetModel(null)}><Icon name="undo" /> {t.settings.reset}</button>}
        </div>
        <p className="muted small">{t.settings.forgetHint}</p>
      </div>
    </>
  );
}

// ---------- user (USER.md) ----------
function UserProfile() {
  const [max, setMax, saveMax] = useSetting<number>("user_md_max_chars", 3000);
  return (
    <>
      <UserMdEditor max={max} />
      <div className="card form">
        <h4>{t.settings.userMdLimit}</h4>
        <div className="row">
          <label>{t.settings.maxChars}<input type="number" min={200} value={max} onChange={(e) => setMax(+e.target.value)} onBlur={() => saveMax()} /></label>
        </div>
        <p className="muted small">{t.settings.userMdHint}</p>
      </div>
    </>
  );
}

// ---------- telemetry ----------
function Telemetry() {
  const [endpoint, setEndpoint, saveEndpoint] = useSetting<string>("otlp_endpoint", "");
  const [exporting, setExporting] = useState(false);
  const toast = useToast();
  const exportNow = () => {
    setExporting(true);
    attempt(async () => {
      const n = await api.exportOtlpNow();
      toast.push({ title: t.settings.exportedSpans(n), kind: "info" });
    }, toast.error).finally(() => setExporting(false));
  };
  return (
    <div className="card form">
      <h4>{t.settings.otel}</h4>
      <div className="row">
        <input className="grow" placeholder="http://localhost:4318" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} autoComplete="off" />
        <button onClick={() => saveEndpoint(endpoint.trim())}><Icon name="disk" /> {t.common.save}</button>
        <button disabled={!endpoint || exporting} onClick={exportNow}><Icon name="file-export" /> {exporting ? t.settings.exporting : t.settings.exportNow}</button>
      </div>
      <p className="muted small">
        OTLP/HTTP JSON (<code>/v1/traces</code>). {t.settings.otelHint1} {t.settings.otelHint2}
      </p>
    </div>
  );
}

// ---------- appearance ----------
function Appearance() {
  const [theme, setTheme] = useState<ThemePref>(themePref);
  const [language, setLanguage] = useState<LangPref>(langPref);
  const toast = useToast();
  const pickLanguage = (p: LangPref) => {
    setLanguage(p);
    setLangPref(p);
    api.settingsSet(LANG_KEY, p).catch((e) => toast.error(String(e)));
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
    </>
  );
}

const LANG_NAME = { ja: "日本語", en: "English" } as const;
