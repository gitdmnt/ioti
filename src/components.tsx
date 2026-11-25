import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api, onLoginUi, type BotStatus, type IssueState, type LoginUiEvent, type ModelInfo } from "./api";
import { errText, fmtNum, fmtUsd } from "./util";

// ---------- toasts + confirm ----------
// window.confirm is not available in the macOS webview, so confirmations are rendered here.
export interface Toast { id: number; title: string; body?: string; kind: "info" | "error"; onClick?: () => void }
interface ToastApi {
  push: (t: Omit<Toast, "id">) => void;
  error: (msg: string) => void;
  ask: (message: string) => Promise<boolean>;
}
const ToastCtx = createContext<ToastApi>({ push: () => {}, error: () => {}, ask: async () => false });
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [question, setQuestion] = useState<{ message: string; resolve: (ok: boolean) => void } | null>(null);
  const next = useRef(0);
  const push = (t: Omit<Toast, "id">) => {
    const id = ++next.current;
    setToasts((ts) => [...ts, { ...t, id }]);
    setTimeout(() => setToasts((ts) => ts.filter((x) => x.id !== id)), t.kind === "error" ? 9000 : 6000);
  };
  const api_ = useRef<ToastApi>({
    push,
    error: (msg) => push({ title: "Error", body: msg, kind: "error" }),
    ask: (message) => new Promise((resolve) => setQuestion({ message, resolve })),
  });
  const answer = (ok: boolean) => {
    question?.resolve(ok);
    setQuestion(null);
  };
  return (
    <ToastCtx.Provider value={api_.current}>
      {children}
      {question && (
        <Modal title="Confirm" onClose={() => answer(false)}>
          <p className="pre">{question.message}</p>
          <div className="row end">
            <button className="ghost" onClick={() => answer(false)}>Cancel</button>
            <button className="danger" autoFocus onClick={() => answer(true)}>OK</button>
          </div>
        </Modal>
      )}
      <div className="toasts">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`toast ${t.kind}`}
            onClick={() => {
              t.onClick?.();
              setToasts((ts) => ts.filter((x) => x.id !== t.id));
            }}
          >
            <b><Icon name={t.kind === "error" ? "exclamation" : "bell"} /> {t.title}</b>
            {t.body && <div className="pre">{t.body}</div>}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

// ---------- icons (Flaticon UIcons, regular-rounded) ----------
export function Icon({ name }: { name: string }) {
  return <i className={`fi fi-rr-${name}`} aria-hidden />;
}

export const STATE_ICON: Record<IssueState, string> = {
  open: "dot-circle",
  queued: "hourglass-start",
  running: "play-circle",
  needs_input: "comment-question",
  review: "eye",
  done: "check-circle",
  failed: "cross-circle",
  cancelled: "ban",
};

const STATUS_ICON: Partial<Record<BotStatus, string>> = {
  thinking: "brain",
  working: "hammer",
  waiting: "hourglass-end",
  blocked: "ban",
  done: "check",
};

// ---------- avatar ----------
export function Avatar({ avatar, name, status, size = 32 }: { avatar: string; name: string; status?: BotStatus; size?: number }) {
  const glyph = avatar.trim() || name.trim().slice(0, 1).toUpperCase() || "?";
  const badge = status && STATUS_ICON[status];
  return (
    <span className={`avatar ${status ?? ""}`} style={{ width: size, height: size, fontSize: size * 0.5 }} title={status}>
      {glyph}
      {badge && <span className="avatar-status"><Icon name={badge} /></span>}
    </span>
  );
}

// ---------- modal ----------
export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? "wide" : ""}`}>
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="ghost" onClick={onClose} aria-label="Close" title="Close"><Icon name="cross" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ---------- model picker ----------
export function ModelPicker({ value, onChange, placeholder }: { value: string | null; onChange: (ref: string) => void; placeholder?: string }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [reasoning, setReasoning] = useState(false);
  const [image, setImage] = useState(false);
  const [provider, setProvider] = useState("");
  const [providers, setProviders] = useState<string[]>([]);
  const [results, setResults] = useState<ModelInfo[]>([]);
  const toast = useToast();

  useEffect(() => {
    if (open && providers.length === 0) api.catalogProviders().then(setProviders, (e) => toast.error(errText(e)));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => {
      api
        .catalogSearch({ text, provider: provider || null, reasoning: reasoning || null, image: image || null, limit: 80 })
        .then(setResults, (e) => toast.error(errText(e)));
    }, 120);
    return () => clearTimeout(t);
  }, [open, text, provider, reasoning, image]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <span className="picker">
      <button className="picker-btn" onClick={() => setOpen(!open)} title="Change model">
        {value || placeholder || "Select model"} <Icon name="angle-small-down" />
      </button>
      {open && (
        <div className="picker-pop" onMouseLeave={() => setOpen(false)}>
          <div className="row">
            <input autoFocus placeholder="Search models…" value={text} onChange={(e) => setText(e.target.value)} />
            <select value={provider} onChange={(e) => setProvider(e.target.value)}>
              <option value="">All providers</option>
              {providers.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </div>
          <div className="row small">
            <label><input type="checkbox" checked={reasoning} onChange={(e) => setReasoning(e.target.checked)} /> reasoning</label>
            <label><input type="checkbox" checked={image} onChange={(e) => setImage(e.target.checked)} /> image input</label>
          </div>
          <div className="picker-list">
            {results.map((m) => (
              <div
                key={m.ref}
                className={`picker-item ${m.ref === value ? "sel" : ""}`}
                onClick={() => {
                  onChange(m.ref);
                  setOpen(false);
                }}
              >
                <div>
                  <b>{m.name}</b> <span className="muted">{m.ref}</span>
                  {m.custom && <span className="tag">custom</span>}
                  {m.reasoning && <span className="tag">reasoning</span>}
                  {m.input.includes("image") && <span className="tag">image</span>}
                </div>
                <div className="muted small">
                  ctx {fmtNum(m.context_window)} · in {fmtUsd(m.cost.input)}/M · out {fmtUsd(m.cost.output)}/M · cache r{" "}
                  {fmtUsd(m.cost.cache_read)}/M
                </div>
              </div>
            ))}
            {results.length === 0 && <div className="muted pad">No models.</div>}
          </div>
        </div>
      )}
    </span>
  );
}

// ---------- login bridge ----------
/** Renders `login-ui` events from an OAuth flow: opened URL, device code, paste-code prompt. */
export function LoginDialog() {
  const [ev, setEv] = useState<LoginUiEvent | null>(null);
  const [value, setValue] = useState("");
  useEffect(() => {
    const un = onLoginUi((e) => {
      if (e.type === "done") return setEv(null);
      if (e.type === "prompt_closed") return setEv((cur) => (cur?.type === "prompt" && cur.id === e.id ? null : cur));
      setEv(e);
      setValue("");
    });
    return () => void un.then((u) => u());
  }, []);
  if (!ev) return null;
  const close = () => {
    if (ev.type === "prompt") api.loginPromptReply(ev.id, null);
    setEv(null);
  };
  return (
    <Modal title={`Login: ${ev.provider}`} onClose={close}>
      {ev.type === "open_url" && (
        <p>
          A browser window was opened to sign in. If it did not open, visit:
          <br />
          <a onClick={() => api.openLink(ev.url)} className="link break">{ev.url}</a>
        </p>
      )}
      {ev.type === "device_code" && (
        <div>
          <p>Enter this code at <a className="link" onClick={() => api.openLink(ev.url)}>{ev.url}</a>:</p>
          <div className="device-code">{ev.code}</div>
          <button onClick={() => navigator.clipboard.writeText(ev.code)}><Icon name="copy" /> Copy code</button>
        </div>
      )}
      {ev.type === "prompt" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            api.loginPromptReply(ev.id, value);
            setEv(null);
          }}
        >
          <p className="pre">{ev.message}</p>
          <input autoFocus value={value} onChange={(e) => setValue(e.target.value)} />
          <div className="row end">
            <button type="button" className="ghost" onClick={close}>Cancel</button>
            <button type="submit"><Icon name="check" /> Submit</button>
          </div>
        </form>
      )}
    </Modal>
  );
}

// ---------- charts (dependency-free SVG) ----------
export interface BarDatum { label: string; value: number; title?: string }
export function Bars({ data, fmt = fmtNum }: { data: BarDatum[]; fmt?: (v: number) => string }) {
  const max = Math.max(1e-12, ...data.map((d) => d.value));
  return (
    <div className="bars">
      {data.map((d) => (
        <div key={d.label} className="bar-row" title={d.title ?? `${d.label}: ${fmt(d.value)}`}>
          <span className="bar-label">{d.label}</span>
          <span className="bar-track">
            <span className="bar-fill" style={{ width: `${(d.value / max) * 100}%` }} />
          </span>
          <span className="bar-val">{fmt(d.value)}</span>
        </div>
      ))}
      {data.length === 0 && <div className="muted">No data.</div>}
    </div>
  );
}

export interface Series { name: string; points: { x: number; y: number }[] }
const COLORS = ["#7aa2f7", "#9ece6a", "#e0af68", "#f7768e", "#bb9af7", "#2ac3de"];
export function LineChart({ series, height = 160, fmt = fmtNum }: { series: Series[]; height?: number; fmt?: (v: number) => string }) {
  const all = series.flatMap((s) => s.points);
  if (all.length === 0) return <div className="muted">No data.</div>;
  const W = 600;
  const minX = Math.min(...all.map((p) => p.x));
  const maxX = Math.max(...all.map((p) => p.x));
  const maxY = Math.max(1e-12, ...all.map((p) => p.y));
  const sx = (x: number) => (maxX === minX ? W / 2 : ((x - minX) / (maxX - minX)) * (W - 10) + 5);
  const sy = (y: number) => height - 5 - (y / maxY) * (height - 20);
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${height}`} className="chart" preserveAspectRatio="none">
        <text x={4} y={12} className="chart-axis">{fmt(maxY)}</text>
        {series.map((s, i) => (
          <polyline
            key={s.name}
            fill="none"
            stroke={COLORS[i % COLORS.length]}
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            points={s.points.map((p) => `${sx(p.x)},${sy(p.y)}`).join(" ")}
          />
        ))}
      </svg>
      <div className="legend">
        {series.map((s, i) => (
          <span key={s.name}><i style={{ background: COLORS[i % COLORS.length] }} /> {s.name}</span>
        ))}
        <span className="muted">{new Date(minX).toLocaleDateString()} – {new Date(maxX).toLocaleDateString()}</span>
      </div>
    </div>
  );
}

export function Table<T>({ rows, cols, onRow }: {
  rows: T[];
  cols: { h: string; f: (r: T) => ReactNode; num?: boolean }[];
  onRow?: (r: T) => void;
}) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>{cols.map((c) => <th key={c.h} className={c.num ? "num" : ""}>{c.h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} onClick={onRow && (() => onRow(r))} className={onRow ? "clickable" : ""}>
              {cols.map((c) => <td key={c.h} className={c.num ? "num" : ""}>{c.f(r)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && <div className="muted pad">No rows.</div>}
    </div>
  );
}
