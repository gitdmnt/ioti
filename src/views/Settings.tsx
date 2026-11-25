import { useEffect, useState } from "react";
import { api, BUILTIN_ROLES, type Effort, type Model, type ModelRoles, type NotificationKind } from "../api";
import { Icon, ModelPicker, Table, useToast } from "../components";
import { attempt, fmtTime, fmtUsd, setThemePref, themePref, useAsync, type ThemePref } from "../util";

const TABS = ["providers", "custom models", "model roles", "notifications", "budgets & workers", "telemetry", "appearance"] as const;
const TAB_ICON: Record<(typeof TABS)[number], string> = {
  providers: "key",
  "custom models": "cube",
  "model roles": "users-gear",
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
        <h2>Settings</h2>
        <div className="tabs">{TABS.map((t) => <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}><Icon name={TAB_ICON[t]} /> {t}</button>)}</div>
      </header>
      <div className="page">
        {tab === "providers" && <Providers />}
        {tab === "custom models" && <CustomModels />}
        {tab === "model roles" && <Roles />}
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
    if (warning && !(await toast.ask(`${name}\n\n${warning}\n\nContinue?`))) return;
    setBusy(id);
    attempt(async () => { await api.authLogin(id); toast.push({ title: `Logged in to ${name}`, kind: "info" }); }, toast.error).finally(() => {
      setBusy(null);
      status.reload();
    });
  };

  return (
    <>
      {storeError.data && (
        <div className="card banner-error">
          Keychain access failed: {storeError.data}. Saved credentials are unavailable; allow access and restart.
        </div>
      )}
      <div className="card">
        <h4>Subscriptions (OAuth)</h4>
        {oauth.error && <div className="error">{oauth.error}</div>}
        {oauth.data?.map((p) => {
          const s = st.find((x) => x.provider === p.id && x.source === "oauth");
          return (
            <div key={p.id} className="row provider-row">
              <b className="grow">{p.name}</b>
              {s ? (
                <span className="ok small"><Icon name="check" /> {s.email ?? "logged in"}{s.expires_at && ` · token until ${fmtTime(s.expires_at)}`}</span>
              ) : (
                <span className="muted small">not logged in</span>
              )}
              <button disabled={busy != null} onClick={() => login(p.id, p.name, p.warning)}><Icon name="sign-in-alt" /> {busy === p.id ? "Waiting for browser…" : s ? "Re-login" : "Login"}</button>
              {s && <button className="ghost danger" onClick={() => attempt(async () => { await api.authRemove(p.id); status.reload(); }, toast.error)}><Icon name="sign-out-alt" /> Log out</button>}
            </div>
          );
        })}
      </div>
      <div className="card">
        <h4>API keys</h4>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            attempt(async () => { await api.authSetApiKey(keyProvider, key); setKey(""); status.reload(); }, toast.error);
          }}
        >
          <input list="providers" placeholder="provider (e.g. anthropic, openai)" value={keyProvider} onChange={(e) => setKeyProvider(e.target.value)} />
          <datalist id="providers">{providers.data?.map((p) => <option key={p} value={p} />)}</datalist>
          <input className="grow" type="password" placeholder="API key" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" />
          <button type="submit" disabled={!keyProvider || !key}><Icon name="key" /> Save key</button>
        </form>
        <p className="muted small">Stored in the app data directory (mode 0600). Environment variables are picked up automatically.</p>
      </div>
      <div className="card">
        <h4>Configured credentials</h4>
        {status.error && <div className="error">{status.error}</div>}
        <Table rows={st} cols={[
          { h: "provider", f: (r) => r.provider },
          { h: "source", f: (r) => (r.source === "env" ? `env ${r.env_var ?? ""}` : r.source) },
          { h: "account", f: (r) => r.email ?? "" },
          { h: "expires", f: (r) => (r.expires_at ? fmtTime(r.expires_at) : "") },
          { h: "", f: (r) => r.source !== "env" && <button className="ghost danger small" aria-label={`Remove ${r.provider} credential`} title="Remove" onClick={() => attempt(async () => { await api.authRemove(r.provider); status.reload(); }, toast.error)}><Icon name="trash" /></button> },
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
        <h4>Custom models</h4>
        {list.error && <div className="error">{list.error}</div>}
        <Table rows={list.data ?? []} cols={[
          { h: "ref", f: (r) => `${r.provider}/${r.id}` },
          { h: "name", f: (r) => r.name },
          { h: "api", f: (r) => r.api },
          { h: "base url", f: (r) => r.base_url },
          { h: "ctx", f: (r) => r.context_window, num: true },
          { h: "", f: (r) => (
            <span className="row">
              <button className="ghost small" aria-label="Edit model" title="Edit" onClick={() => setM(r)}><Icon name="pencil" /></button>
              <button className="ghost danger small" aria-label="Remove model" title="Remove" onClick={() => attempt(async () => { await api.customModelRemove(`${r.provider}/${r.id}`); list.reload(); }, toast.error)}><Icon name="trash" /></button>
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
        <h4>Add / update (OpenAI-compatible: llama.cpp, LM Studio, vLLM…)</h4>
        <div className="row">
          <label>Provider<input required value={m.provider} onChange={(e) => set({ provider: e.target.value })} /></label>
          <label className="grow">Model id<input required value={m.id} onChange={(e) => set({ id: e.target.value })} /></label>
          <label className="grow">Display name<input value={m.name} onChange={(e) => set({ name: e.target.value })} /></label>
        </div>
        <div className="row">
          <label>Wire API<select value={m.api} onChange={(e) => set({ api: e.target.value })}>{APIS.map((a) => <option key={a}>{a}</option>)}</select></label>
          <label className="grow">Base URL<input required value={m.base_url} onChange={(e) => set({ base_url: e.target.value })} /></label>
        </div>
        <div className="row">
          <label>Context window<input type="number" value={m.context_window} onChange={(e) => set({ context_window: +e.target.value })} /></label>
          <label>Max output tokens<input type="number" value={m.max_tokens} onChange={(e) => set({ max_tokens: +e.target.value })} /></label>
          <label className="check"><input type="checkbox" checked={m.reasoning} onChange={(e) => set({ reasoning: e.target.checked })} /> reasoning</label>
          <label className="check"><input type="checkbox" checked={m.input.includes("image")} onChange={(e) => set({ input: e.target.checked ? ["text", "image"] : ["text"] })} /> image input</label>
        </div>
        <div className="row">
          {(["input", "output", "cache_read", "cache_write"] as const).map((k) => (
            <label key={k}>{k} $/M<input type="number" step="0.01" value={m.cost[k]} onChange={(e) => cost(k, e.target.value)} /></label>
          ))}
        </div>
        <div className="row end">
          <button type="button" className="ghost" onClick={() => setM(emptyModel())}><Icon name="cross-small" /> Clear</button>
          <button type="submit"><Icon name="disk" /> Save model</button>
        </div>
      </form>
    </>
  );
}

// ---------- notifications ----------
const KINDS: { kind: NotificationKind; label: string }[] = [
  { kind: "issue_done", label: "Issue done" },
  { kind: "issue_failed", label: "Issue failed" },
  { kind: "needs_input", label: "Needs input" },
  { kind: "review_ready", label: "Ready for review" },
  { kind: "budget_exceeded", label: "Budget exceeded" },
  { kind: "quota_low", label: "Quota low" },
  { kind: "routine_result", label: "Routine result" },
  { kind: "long_task_done", label: "Long task done" },
];
type Channel = "os" | "discord";
type Routes = Partial<Record<NotificationKind, Channel[]>>;

function Notifications() {
  const [webhook, setWebhook, saveWebhook] = useSetting<string>("discord_webhook_url", "");
  const [routes, , saveRoutes] = useSetting<Routes>("notify_routes", {});
  const [escalate, setEscalate, saveEscalate] = useSetting<number>("escalate_after_min", 15);
  const [quotaLow, setQuotaLow, saveQuotaLow] = useSetting<number>("quota_low_threshold", 0.9);
  const [testing, setTesting] = useState<string | null>(null);
  const toast = useToast();

  // Missing kinds fall back to: OS, plus Discord for the first six kinds when a webhook is set.
  const effective = (kind: NotificationKind, i: number): Channel[] => routes[kind] ?? (webhook && i < 6 ? ["os", "discord"] : ["os"]);
  const toggle = (kind: NotificationKind, i: number, ch: Channel) => {
    const cur = effective(kind, i);
    saveRoutes({ ...routes, [kind]: cur.includes(ch) ? cur.filter((c) => c !== ch) : [...cur, ch] });
  };
  const test = (ch: Channel) => {
    setTesting(ch);
    attempt(async () => {
      await api.notifyTest(ch);
      toast.push({ title: `Test ${ch} notification sent`, body: ch === "os" ? "While this window is focused it shows as an in-app toast; unfocus the window to see the OS banner." : undefined, kind: "info" });
    }, toast.error).finally(() => setTesting(null));
  };

  return (
    <>
      <div className="card form">
        <h4>Discord webhook</h4>
        <div className="row">
          <input className="grow" type="password" placeholder="https://discord.com/api/webhooks/…" value={webhook} onChange={(e) => setWebhook(e.target.value)} autoComplete="off" />
          <button onClick={() => saveWebhook(webhook.trim())}><Icon name="disk" /> Save</button>
          <button disabled={!webhook || testing != null} onClick={() => test("discord")}><Icon name="paper-plane" /> {testing === "discord" ? "Sending…" : "Test send"}</button>
        </div>
      </div>
      <div className="card">
        <div className="row">
          <h4>Routing</h4>
          <div className="spacer" />
          <button disabled={testing != null} onClick={() => test("os")}><Icon name="bell" /> Test OS notification</button>
          <button className="ghost" onClick={() => api.badgeTest(3)}><Icon name="bell-ring" /> Test Dock badge (3)</button>
          <button className="ghost" onClick={() => api.badgeTest(0)}><Icon name="cross-small" /> Clear badge</button>
        </div>
        <table>
          <thead><tr><th>event</th><th>OS notification</th><th>Discord</th></tr></thead>
          <tbody>
            {KINDS.map(({ kind, label }, i) => {
              const ch = effective(kind, i);
              return (
                <tr key={kind}>
                  <td>{label}{!routes[kind] && <span className="muted small"> (default)</span>}</td>
                  <td><input type="checkbox" checked={ch.includes("os")} onChange={() => toggle(kind, i, "os")} /></td>
                  <td><input type="checkbox" checked={ch.includes("discord")} onChange={() => toggle(kind, i, "discord")} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="muted small">OS notifications are shown as in-app toasts while the window is focused. The Dock badge counts issues waiting on you (needs input + review).</p>
      </div>
      <div className="card form">
        <div className="row">
          <label>Escalate unanswered needs-input to Discord after (min)<input type="number" min={1} value={escalate} onChange={(e) => setEscalate(+e.target.value)} onBlur={() => saveEscalate()} /></label>
          <label>Quota low threshold (used fraction)<input type="number" min={0} max={1} step={0.05} value={quotaLow} onChange={(e) => setQuotaLow(+e.target.value)} onBlur={() => saveQuotaLow()} /></label>
        </div>
      </div>
    </>
  );
}

// ---------- budgets & workers ----------
function BudgetsWorkers() {
  const [daily, setDaily, saveDaily] = useSetting<number | null>("budget_daily_usd", null);
  const [monthly, setMonthly, saveMonthly] = useSetting<number | null>("budget_monthly_usd", null);
  const [maxIssues, setMaxIssues, saveMaxIssues] = useSetting<number>("max_concurrent_issues", 2);
  const [maxTasks, setMaxTasks, saveMaxTasks] = useSetting<number>("max_concurrent_tasks", 4);
  const [sync, setSync, saveSync] = useSetting<number>("github_sync_interval_secs", 300);
  const [fallbacks, , saveFallbacks] = useSetting<string[]>("fallback_models", []);
  const [forgetModel, , saveForgetModel] = useSetting<string | null>("forget_model", null);
  const num = (v: string) => (v === "" ? null : +v);
  return (
    <>
      <div className="card form">
        <h4>Budgets</h4>
        <div className="row">
          <label>Daily limit USD (empty = none)<input type="number" step="0.01" value={daily ?? ""} onChange={(e) => setDaily(num(e.target.value))} onBlur={() => saveDaily()} /></label>
          <label>Monthly limit USD (empty = none)<input type="number" step="0.01" value={monthly ?? ""} onChange={(e) => setMonthly(num(e.target.value))} onBlur={() => saveMonthly()} /></label>
        </div>
        <p className="muted small">Exceeding a budget sends a notification. Per-project limits live in each project's settings. {daily != null && `Daily: ${fmtUsd(daily)}.`}</p>
      </div>
      <div className="card form">
        <h4>Workers</h4>
        <div className="row">
          <label>Max concurrent issues (all projects)<input type="number" min={1} value={maxIssues} onChange={(e) => setMaxIssues(+e.target.value)} onBlur={() => saveMaxIssues()} /></label>
          <label>Max concurrent sub-agent tasks (all bots; applies after restart)<input type="number" min={1} value={maxTasks} onChange={(e) => setMaxTasks(+e.target.value)} onBlur={() => saveMaxTasks()} /></label>
          <label>GitHub sync interval (s)<input type="number" min={30} value={sync} onChange={(e) => setSync(+e.target.value)} onBlur={() => saveSync()} /></label>
        </div>
        <div>
          <div className="muted small">Fallback models: attempt N≥2 uses entry N−2, then the primary model.</div>
          {fallbacks.map((f, i) => (
            <div key={i} className="row">
              <span>{i + 2}.</span>
              <ModelPicker value={f} onChange={(ref) => saveFallbacks(fallbacks.map((x, j) => (j === i ? ref : x)))} />
              <button className="ghost danger small" aria-label="Remove fallback model" title="Remove" onClick={() => saveFallbacks(fallbacks.filter((_, j) => j !== i))}><Icon name="trash" /></button>
            </div>
          ))}
          <ModelPicker value={null} placeholder="Add fallback model" onChange={(ref) => saveFallbacks([...fallbacks, ref])} />
        </div>
      </div>
      <div className="card form">
        <h4>Forget agent</h4>
        <div className="row">
          <label>Model <ModelPicker value={forgetModel} placeholder="bot's own model" onChange={(ref) => saveForgetModel(ref)} /></label>
          {forgetModel && <button className="ghost small" onClick={() => saveForgetModel(null)}><Icon name="undo" /> reset</button>}
        </div>
        <p className="muted small">Required when forgetting across all bots.</p>
      </div>
    </>
  );
}

// ---------- model roles ----------
const ROLE_HINT: Record<string, string> = {
  default: "tasks without a role; unset fields of other roles",
  slow: "strong and deep: hard reasoning, design",
  smol: "cheap and fast: simple or mechanical work, background memory passes",
  image: "image generation (M8, not used yet)",
};

function Roles() {
  const [roles, , saveRoles] = useSetting<ModelRoles>("model_roles", {});
  const [name, setName] = useState("");
  const names = [...BUILTIN_ROLES, ...Object.keys(roles).filter((n) => !(BUILTIN_ROLES as readonly string[]).includes(n))];
  const update = (n: string, patch: { model?: string | null; effort?: Effort | null }) => {
    const spec = { ...roles[n], ...patch };
    const clean = Object.fromEntries(Object.entries(spec).filter(([, v]) => v != null));
    saveRoles({ ...roles, [n]: clean });
  };
  const remove = (n: string) => saveRoles(Object.fromEntries(Object.entries(roles).filter(([k]) => k !== n)));
  const add = () => {
    const n = name.trim();
    if (!n || names.includes(n)) return;
    saveRoles({ ...roles, [n]: {} });
    setName("");
  };
  return (
    <div className="card form">
      <h4>Model roles</h4>
      <p className="muted small">
        Bots pick a role when they create a sub-agent task; the role sets its model and reasoning effort. Unset fields fall back to
        <code> default</code>, and an unset default model to the bot's own model. Effort maps to Anthropic thinking, OpenAI/Codex reasoning effort
        and Gemini thinking; models without reasoning ignore it.
      </p>
      {names.map((n) => {
        const spec = roles[n] ?? {};
        const builtin = (BUILTIN_ROLES as readonly string[]).includes(n);
        const inherit = n === "default" ? "bot's own model" : "default role's model";
        return (
          <div key={n} className="row role-row">
            <div className="role-name">
              <b>{n}</b>
              {ROLE_HINT[n] && <div className="muted small">{ROLE_HINT[n]}</div>}
            </div>
            <ModelPicker value={spec.model ?? null} placeholder={inherit} onChange={(ref) => update(n, { model: ref })} />
            {spec.model && <button className="ghost small" title="Use the fallback model" onClick={() => update(n, { model: null })}><Icon name="undo" /> reset</button>}
            <label className="row">
              <Icon name="brain" />
              <select value={spec.effort ?? ""} aria-label={`${n} reasoning effort`} onChange={(e) => update(n, { effort: (e.target.value || null) as Effort | null })}>
                <option value="">{n === "default" ? "unset (no reasoning request)" : "same as default"}</option>
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
              </select>
            </label>
            {!builtin && <button className="ghost danger small" aria-label={`Remove role ${n}`} title="Remove" onClick={() => remove(n)}><Icon name="trash" /></button>}
          </div>
        );
      })}
      <div className="row">
        <input placeholder="custom role name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} autoComplete="off" />
        <button disabled={!name.trim() || names.includes(name.trim())} onClick={add}><Icon name="plus" /> Add role</button>
      </div>
    </div>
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
      toast.push({ title: `Exported ${n} spans`, kind: "info" });
    }, toast.error).finally(() => setExporting(false));
  };
  return (
    <div className="card form">
      <h4>OpenTelemetry export</h4>
      <div className="row">
        <input className="grow" placeholder="http://localhost:4318" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} autoComplete="off" />
        <button onClick={() => saveEndpoint(endpoint.trim())}><Icon name="disk" /> Save</button>
        <button disabled={!endpoint || exporting} onClick={exportNow}><Icon name="file-export" /> {exporting ? "Exporting…" : "Export now"}</button>
      </div>
      <p className="muted small">
        OTLP/HTTP JSON (<code>/v1/traces</code>). Each request becomes a span with its tool calls as children; numbers, ids and model/tool names only, never text.
        While set, new rows are exported every 30 s; failed batches are retried. Empty disables export.
      </p>
    </div>
  );
}

// ---------- appearance ----------
function Appearance() {
  const [theme, setTheme] = useState<ThemePref>(themePref);
  return (
    <div className="card form">
      <h4>Theme</h4>
      <div className="row">
        {(["system", "light", "dark"] as const).map((t) => (
          <label key={t} className="check">
            <input type="radio" name="theme" checked={theme === t} onChange={() => { setThemePref(t); setTheme(t); }} /> {t}
          </label>
        ))}
      </div>
      <p className="muted small">"system" follows the macOS appearance setting. Stored on this machine only.</p>
    </div>
  );
}
