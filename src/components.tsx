import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api, onLoginUi, type BotStatus, type LoginUiEvent, type ModelInfo, type QuotaStatus, type RateLimitWindow, type UsageLimits } from "./api";
import { t } from "./i18n";
import { paceDelta, quotaPace, unreported, type Pace } from "./pace";
import { errText, fmtCountdown, fmtDate, fmtNum, fmtPct, fmtTime, fmtUsd, useAsync, useCoreEvent, useNow } from "./util";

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
  const push = (toast: Omit<Toast, "id">) => {
    const id = ++next.current;
    setToasts((ts) => [...ts, { ...toast, id }]);
    setTimeout(() => setToasts((ts) => ts.filter((x) => x.id !== id)), toast.kind === "error" ? 9000 : 6000);
  };
  const api_ = useRef<ToastApi>({
    push,
    error: (msg) => push({ title: t.common.error, body: msg, kind: "error" }),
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
        <Modal title={t.common.confirm} onClose={() => answer(false)}>
          <p className="pre">{question.message}</p>
          <div className="row end">
            <button className="ghost" onClick={() => answer(false)}>{t.common.cancel}</button>
            <button className="primary" autoFocus onClick={() => answer(true)}>{t.common.ok}</button>
          </div>
        </Modal>
      )}
      <div className="toasts">
        {toasts.map((x) => (
          <div
            key={x.id}
            className={`toast ${x.kind}`}
            onClick={() => {
              x.onClick?.();
              setToasts((ts) => ts.filter((y) => y.id !== x.id));
            }}
          >
            <b><Icon name={x.kind === "error" ? "exclamation" : "bell"} /> {x.title}</b>
            {x.body && <div className="pre">{x.body}</div>}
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

/** A unified diff, line by line. Kept from the issue view for the task view's diff tab (A2); not used yet. */
export function DiffLines({ text }: { text: string }) {
  return (
    <pre>
      {text.split("\n").map((l, n) => (
        <div key={n} className={l.startsWith("+++") || l.startsWith("---") ? "d-file" : l.startsWith("+") ? "d-add" : l.startsWith("-") ? "d-del" : l.startsWith("@@") ? "d-hunk" : l.startsWith("diff ") ? "d-head" : ""}>
          {l || " "}
        </div>
      ))}
    </pre>
  );
}

const STATUS_ICON: Partial<Record<BotStatus, string>> = {
  thinking: "brain",
  working: "hammer",
  waiting: "hourglass-end",
  blocked: "ban",
  done: "check",
  limited: "pause-circle",
};

// ---------- avatar ----------
/** Only data-URI images are avatars; anything else (legacy emoji, "") renders the initials fallback. */
export const isImageAvatar = (avatar: string) => avatar.startsWith("data:image/");

function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = (w?: string) => (w ? Array.from(w)[0] : "");
  return (first(words[0]) + (words.length > 1 ? first(words[words.length - 1]) : "")).toUpperCase() || "?";
}

/** Stable hue per name so a bot keeps its fallback color. */
function nameHue(name: string) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) % 360;
  return h;
}

export function Avatar({ avatar, name, status, size = 32 }: { avatar: string; name: string; status?: BotStatus; size?: number }) {
  const badge = status && STATUS_ICON[status];
  const img = isImageAvatar(avatar);
  return (
    <span
      className={`avatar ${status ?? ""}`}
      style={{ width: size, height: size, fontSize: size * 0.4, background: img ? undefined : `hsl(${nameHue(name)} 45% 42%)` }}
      title={status ? `${name}${t.common.sep}${t.botStatus[status]}` : name}
    >
      {img ? <img src={avatar} alt="" draggable={false} /> : initials(name)}
      {badge && <span className="avatar-status"><Icon name={badge} /></span>}
    </span>
  );
}

const AVATAR_PX = 256;
const CROP_VIEW_PX = 160;

/** Square crop inside `img`: `zoom` 1 = largest square; `center` in source pixels, clamped to the image. */
function cropRect(img: HTMLImageElement, zoom: number, center: { x: number; y: number }) {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const side = Math.min(w, h) / zoom;
  const clamp = (v: number, max: number) => Math.min(Math.max(v - side / 2, 0), max - side);
  return { x: clamp(center.x, w), y: clamp(center.y, h), side };
}

/** Picks an image (file dialog or drop), crops it to a square with zoom/pan, and emits a 256 px data URI. */
export function AvatarInput({ value, name, onChange }: { value: string; name: string; onChange: (avatar: string) => void }) {
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [center, setCenter] = useState({ x: 0, y: 0 });
  const [over, setOver] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const toast = useToast();

  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!img || !ctx) return;
    const r = cropRect(img, zoom, center);
    ctx.imageSmoothingQuality = "high";
    ctx.clearRect(0, 0, AVATAR_PX, AVATAR_PX);
    ctx.drawImage(img, r.x, r.y, r.side, r.side, 0, 0, AVATAR_PX, AVATAR_PX);
  }, [img, zoom, center]);

  // Read as a data URI: the CSP allows `data:` images but not `blob:`.
  const load = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) return toast.error(t.avatar.notImage(file.name));
    const reader = new FileReader();
    reader.onerror = () => toast.error(t.avatar.readFailed(file.name));
    reader.onload = () => {
      const im = new Image();
      im.onload = () => {
        setImg(im);
        setZoom(1);
        setCenter({ x: im.naturalWidth / 2, y: im.naturalHeight / 2 });
      };
      im.onerror = () => toast.error(t.avatar.decodeFailed(file.name));
      im.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  };

  const apply = () => {
    const c = canvas.current;
    if (!c) return;
    // WebKit cannot encode WebP and silently returns PNG for it; ask for PNG explicitly then.
    const webp = c.toDataURL("image/webp", 0.9);
    onChange(webp.startsWith("data:image/webp") ? webp : c.toDataURL("image/png"));
    setImg(null);
  };

  const pan = (e: React.PointerEvent) => {
    if (!img || !drag.current) return;
    const r = cropRect(img, zoom, center);
    const k = r.side / CROP_VIEW_PX;
    setCenter({ x: r.x + r.side / 2 - (e.clientX - drag.current.x) * k, y: r.y + r.side / 2 - (e.clientY - drag.current.y) * k });
    drag.current = { x: e.clientX, y: e.clientY };
  };

  return (
    <div
      className={`avatar-input ${over ? "over" : ""}`}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); load(e.dataTransfer.files[0]); }}
    >
      {img ? (
        <>
          <canvas
            ref={canvas}
            className="avatar-crop"
            width={AVATAR_PX}
            height={AVATAR_PX}
            title={t.avatar.dragToReposition}
            onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); drag.current = { x: e.clientX, y: e.clientY }; }}
            onPointerMove={pan}
            onPointerUp={() => (drag.current = null)}
          />
          <div className="col">
            <label className="check">{t.avatar.zoom} <input type="range" min={1} max={5} step={0.01} value={zoom} onChange={(e) => setZoom(+e.target.value)} /></label>
            <span className="muted small">{t.avatar.dragHint}</span>
            <div className="row">
              <button type="button" onClick={apply}><Icon name="check" /> {t.avatar.useImage}</button>
              <button type="button" className="ghost" onClick={() => setImg(null)}>{t.common.cancel}</button>
            </div>
          </div>
        </>
      ) : (
        <>
          <Avatar avatar={value} name={name || "?"} size={64} />
          <div className="col">
            <div className="row">
              <button type="button" onClick={() => fileInput.current?.click()}><Icon name="picture" /> {t.avatar.choose}</button>
              {isImageAvatar(value) && <button type="button" className="ghost" onClick={() => onChange("")}><Icon name="trash" /> {t.common.remove}</button>}
            </div>
            <span className="muted small">{t.avatar.dropHint(AVATAR_PX)}</span>
          </div>
        </>
      )}
      <input ref={fileInput} type="file" accept="image/*" hidden onChange={(e) => { load(e.target.files?.[0]); e.target.value = ""; }} />
    </div>
  );
}

// ---------- modal ----------
export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? "wide" : ""}`}>
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="ghost" onClick={onClose} aria-label={t.common.close} title={t.common.close}><Icon name="cross" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ---------- model picker ----------
const modelMeta = (m: ModelInfo) =>
  t.picker.meta(fmtNum(m.context_window), fmtUsd(m.cost.input), fmtUsd(m.cost.output), fmtUsd(m.cost.cache_read));

/** Searchable model list in a viewport-clamped popover; ↑/↓ move, Enter picks, Esc closes.
 *  Lists chat models, or only image generation models with `kind="image"`. */
export function ModelPicker({ value, onChange, placeholder, kind }: { value: string | null; onChange: (ref: string) => void; placeholder?: string; kind?: "image" }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [reasoning, setReasoning] = useState(false);
  const [image, setImage] = useState(false);
  // Default: only providers set up in Settings (OAuth / API key / env / local) plus custom models.
  const [configured, setConfigured] = useState(true);
  const [provider, setProvider] = useState("");
  const [providers, setProviders] = useState<string[] | null>(null);
  const [results, setResults] = useState<ModelInfo[]>([]);
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<CSSProperties>({});
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const toast = useToast();

  // Refetched on each open so credentials added in Settings show up without a reload.
  useEffect(() => {
    if (!open) return;
    api.catalogProviders(configured, kind ?? null).then((p) => {
      setProviders(p);
      if (provider && !p.includes(provider)) setProvider("");
    }, (e) => toast.error(errText(e)));
  }, [open, configured]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => {
      api
        .catalogSearch({ text, provider: provider || null, reasoning: reasoning || null, image: image || null, configured, kind: kind ?? null, limit: 80 })
        .then((r) => {
          setResults(r);
          setActive(Math.max(0, r.findIndex((m) => m.ref === value)));
        }, (e) => toast.error(errText(e)));
    }, 120);
    return () => clearTimeout(t);
  }, [open, text, provider, reasoning, image, configured]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fixed position under the button (above it when there is more room there), clamped to the viewport.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const r = btn.current!.getBoundingClientRect();
      const m = 8;
      const width = Math.min(560, window.innerWidth - 2 * m);
      const left = Math.min(Math.max(m, r.left), window.innerWidth - width - m);
      const below = window.innerHeight - r.bottom - m - 4;
      const above = r.top - m - 4;
      setPos(
        below >= 280 || below >= above
          ? { left, width, top: r.bottom + 4, maxHeight: Math.min(480, below) }
          : { left, width, bottom: window.innerHeight - r.top + 4, maxHeight: Math.min(480, above) },
      );
    };
    const outside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!pop.current?.contains(target) && !btn.current?.contains(target)) setOpen(false);
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    document.addEventListener("mousedown", outside);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      document.removeEventListener("mousedown", outside);
    };
  }, [open]);

  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active, results]);

  const close = () => {
    setOpen(false);
    btn.current?.focus();
  };
  const pick = (m: ModelInfo | undefined) => {
    if (!m) return;
    onChange(m.ref);
    close();
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return; // arrows pick IME candidates; Enter is handled by installImeEnterGuard
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key];
    if (step) setActive((a) => Math.min(Math.max(a + step, 0), results.length - 1));
    else if (e.key === "Enter") pick(results[active]);
    else if (e.key === "Escape") close();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <span className="picker">
      <button
        ref={btn}
        type="button"
        className="picker-btn"
        title={value ?? t.picker.change}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => e.key === "ArrowDown" && !open && (e.preventDefault(), setOpen(true))}
      >
        <span className="ellipsis">{value || placeholder || t.picker.select}</span> <Icon name="angle-small-down" />
      </button>
      {open &&
        createPortal(
          <div ref={pop} className="picker-pop" style={pos} onKeyDown={onKey}>
            <div className="row">
              <input
                autoFocus
                placeholder={t.picker.search}
                value={text}
                onChange={(e) => setText(e.target.value)}
                role="combobox"
                aria-expanded
                aria-controls={listId}
                aria-activedescendant={results[active] ? `${listId}-${active}` : undefined}
              />
              <select value={provider} onChange={(e) => setProvider(e.target.value)} title={provider || t.picker.allProviders}>
                <option value="">{t.picker.allProviders}</option>
                {providers?.map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </div>
            <div className="row small">
              <label className="check" title={t.picker.configuredTitle}><input type="checkbox" checked={configured} onChange={(e) => setConfigured(e.target.checked)} /> {t.picker.configured}</label>
              {!kind && <label className="check"><input type="checkbox" checked={reasoning} onChange={(e) => setReasoning(e.target.checked)} /> {t.picker.reasoning}</label>}
              <label className="check" title={kind ? t.picker.referenceImages : undefined}><input type="checkbox" checked={image} onChange={(e) => setImage(e.target.checked)} /> {t.picker.imageInput}</label>
              <span className="spacer" />
              <span className="muted">{t.picker.shown(results.length)}</span>
            </div>
            <div ref={list} id={listId} className="picker-list" role="listbox">
              {results.map((m, i) => (
                <div
                  key={m.ref}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={m.ref === value}
                  className={`picker-item ${i === active ? "active" : ""} ${m.ref === value ? "sel" : ""}`}
                  title={`${m.name}\n${m.ref}\n${modelMeta(m)}`}
                  onMouseMove={() => i !== active && setActive(i)}
                  onClick={() => pick(m)}
                >
                  <div className="picker-line">
                    <b className="ellipsis">{m.name}</b>
                    {m.custom && <span className="tag">{t.picker.custom}</span>}
                    {m.reasoning && <span className="tag">{t.picker.reasoning}</span>}
                    {m.input.includes("image") && <span className="tag">{t.picker.image}</span>}
                  </div>
                  <div className="ellipsis muted small">{m.ref}</div>
                  <div className="ellipsis muted small">{modelMeta(m)}</div>
                </div>
              ))}
              {results.length === 0 && <div className="muted pad">{configured ? t.picker.noConfigured : t.picker.noModels}</div>}
            </div>
          </div>,
          document.body,
        )}
    </span>
  );
}

// ---------- usage limits ----------
const dimensionLabel = (d: RateLimitWindow["dimension"]) => t.limits.dimension[d] ?? d;

/** Usage bar; `pace` adds the window's divisions and a marker where even use would be now, `label` is
 *  text drawn over the bar, `unreported` an empty hatched bar for a window the provider did not return. */
export function Meter({ fraction, width, pace, label, unreported }: { fraction: number; width?: number; pace?: Pace | null; label?: string; unreported?: boolean }) {
  const level = fraction >= 0.9 ? "bad" : fraction >= 0.7 ? "warn" : "";
  return (
    <span className={`meter ${unreported ? "unreported" : ""} ${label ? "labeled" : ""}`} style={width ? { width } : undefined}>
      {!unreported && <span className={level} style={{ width: `${Math.min(100, fraction * 100)}%` }} />}
      {pace?.ticks.map((f) => <i key={f} className="tick" style={{ left: `${f * 100}%` }} />)}
      {pace && <i className="pace" style={{ left: `${pace.elapsed * 100}%` }} />}
      {/* The label sits on the side away from the pace marker so the two never overlap. */}
      {label && <b className={pace && pace.elapsed > 0.6 ? "left" : ""}>{label}</b>}
    </span>
  );
}

/** One rate-limit window: % used, remaining/limit, reset countdown; stale = the window already reset. */
export function LimitRow({ w, now }: { w: RateLimitWindow; now: number }) {
  const used = w.stale ? null : w.used_fraction;
  return (
    <div className={`limit-row ${w.stale ? "stale" : ""}`} title={t.limits.asOf(fmtTime(w.ts))}>
      <span className="ellipsis">{dimensionLabel(w.dimension)}</span>
      <Meter fraction={used ?? 0} />
      <span className="num">{fmtPct(used)}</span>
      <span className="ellipsis">{t.limits.left(fmtNum(w.remaining), fmtNum(w.limit))}</span>
      <span className="ellipsis">
        {w.stale ? <span className="tag" title={t.limits.windowResetAt(fmtTime(w.reset_at))}>{t.limits.stale}</span> : w.reset_at != null ? t.limits.resetsIn(fmtCountdown(w.reset_at - now)) : "—"}
      </span>
    </div>
  );
}

const PROVIDER_LABEL: Record<string, string> = {
  anthropic: "Claude",
  "openai-codex": "Codex",
  "github-copilot": "Copilot",
  "google-gemini-cli": "Gemini CLI",
  "xai-oauth": "Grok",
};
export const providerLabel = (p: string) => PROVIDER_LABEL[p] ?? p;
const windowLabel = (w: string) => t.limits.window[w] ?? w;

/** Pace of a live quota window: the marker data, the short and long delta, and the tooltip line. */
function quotaPaceView(q: QuotaStatus, now: number) {
  const pace = q.stale ? null : quotaPace(q.window, q.used_fraction, q.resets_at, now);
  if (!pace) return null;
  const d = paceDelta(q.used_fraction, pace.elapsed);
  return {
    pace,
    short: d.side === "ahead" ? t.limits.paceAheadShort(d.points) : d.side === "behind" ? t.limits.paceBehindShort(d.points) : t.limits.paceEvenShort,
    long: d.side === "ahead" ? t.limits.paceAhead(d.points) : d.side === "behind" ? t.limits.paceBehind(d.points) : t.limits.paceEven,
    // "Even use: 43%, actual: 54% (11 points ahead)": says what the points are a difference of.
    title: `${t.limits.paceCompare(`${d.evenPct}%`, `${d.usedPct}%`, d.points, d.side)}\n${t.limits.paceTitle(fmtLeft(pace.elapsedMs), fmtLeft(pace.leftMs))}`,
  };
}

/** Subscription quota window in the same row layout as `LimitRow`; a window that has reset since is dimmed. */
export function QuotaRow({ q, now }: { q: QuotaStatus; now: number }) {
  const stale = q.stale || (q.resets_at != null && q.resets_at <= now);
  const p = stale ? null : quotaPaceView(q, now);
  const none = unreported(q);
  return (
    <div className={`limit-row quota ${stale ? "stale" : ""}`} title={`${t.limits.asOf(fmtTime(q.ts))}${q.resets_at != null ? `\n${t.limits.resetsAt(fmtTime(q.resets_at))}` : ""}${p ? `\n${p.title}` : none ? `\n${t.limits.unreportedTitle(providerLabel(q.provider))}` : ""}`}>
      <span className="ellipsis">{windowLabel(q.window)}</span>
      <Meter fraction={stale ? 0 : q.used_fraction} pace={p?.pace} unreported={none} label={none ? t.limits.unreported : undefined} />
      <span className="num">{stale || none ? "—" : fmtPct(q.used_fraction)}</span>
      <span className="ellipsis">{p?.long ?? ""}</span>
      <span className="ellipsis">
        {stale ? "" : q.limited ? <span className="tag bad">{t.limits.limitReached}</span> : q.exhausts_before_reset ? <span className="tag bad" title={t.limits.exhaustsAt(fmtTime(q.exhausts_at))}>{t.limits.exhaustsBeforeReset}</span> : q.burn_per_hour != null ? t.limits.perHour(fmtPct(q.burn_per_hour)) : ""}
      </span>
      <span className="ellipsis">{stale ? <span className="tag" title={t.limits.resetAt(fmtTime(q.resets_at))}>{t.limits.reset}</span> : q.resets_at != null ? t.limits.resetsIn(fmtCountdown(q.resets_at - now)) : "—"}</span>
    </div>
  );
}

/** Usage limits, refreshed after every finished model request and on new quota snapshots. */
export function useUsageLimits() {
  const u = useAsync<UsageLimits>(api.statsUsageLimits, []);
  useCoreEvent((e) => {
    if (e.type === "quota_changed" || (e.type === "stream" && (e.event.type === "done" || e.event.type === "error"))) u.reload();
  }, u.reload);
  return u;
}

/** `2h 10m`, `6d 4h`, `12m`: minute precision for a display refreshed every 30s. */
const fmtLeft = (ms: number) => fmtCountdown(ms, true);

/** Sidebar meters: the 5 hour and weekly windows of each subscription, always in view. */
export function QuotaMeters({ onOpen }: { onOpen: () => void }) {
  const u = useUsageLimits();
  const now = useNow(30_000);
  const rows = (u.data?.quota ?? []).filter((q) => q.window === "5h" || q.window === "weekly");
  const providers = [...new Set(rows.map((q) => q.provider))];
  if (providers.length === 0) return null;
  return (
    <div className="quota-meters" role="button" tabIndex={0} title={t.limits.metersTitle} onClick={onOpen} onKeyDown={(e) => e.key === "Enter" && onOpen()}>
      {providers.map((p) => (
        <div key={p} className="quota-provider">
          <span className="muted small">{providerLabel(p)}</span>
          {rows.filter((q) => q.provider === p).sort((a, b) => (a.window === "5h" ? -1 : b.window === "5h" ? 1 : 0)).map((q) => {
            const stale = q.stale || (q.resets_at != null && q.resets_at <= now);
            const left = q.resets_at != null && !stale ? fmtLeft(q.resets_at - now) : "";
            const pv = stale ? null : quotaPaceView(q, now);
            const none = unreported(q);
            const head = `${providerLabel(p)} ${windowLabel(q.window)}: ${none ? t.limits.unreportedTitle(providerLabel(p)) : `${stale ? t.limits.reset : t.limits.used(fmtPct(q.used_fraction))}${left ? `, ${t.limits.resetsIn(left)}` : ""}${q.limited ? ` (${t.limits.limitReached})` : ""}`}`;
            return (
              <div key={q.window} className={`quota-meter ${stale ? "stale" : ""}`} title={`${head}${pv ? `\n${pv.title}` : ""}`}>
                <span>{t.limits.windowShort[q.window] ?? q.window}</span>
                <Meter fraction={stale ? 0 : q.used_fraction} pace={pv?.pace} unreported={none} label={none ? t.limits.unreported : pv?.short} />
                <span className="num">{stale || none ? "—" : q.limited ? t.limits.limitShort : `${Math.round(q.used_fraction * 100)}%`}</span>
                <span className="num muted">{left}</span>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** Compact "highest % used" chip for one model ref (rate limits plus its provider's subscription quota). */
export function UsageBadge({ modelRef }: { modelRef: string }) {
  const u = useUsageLimits();
  const now = useNow(1000);
  const provider = modelRef.split("/")[0];
  const rl = u.data?.rate_limits.find((s) => `${s.provider}/${s.model}` === modelRef || s.model === modelRef);
  const quota = u.data?.quota.filter((q) => q.provider === provider && !q.stale && (q.resets_at == null || q.resets_at > now)) ?? [];
  const lines = [
    ...(rl?.windows ?? []).map((w) =>
      `${dimensionLabel(w.dimension)}: ${w.stale ? t.limits.staleWindow : t.limits.usedLeft(fmtPct(w.used_fraction), fmtNum(w.remaining), fmtNum(w.limit))}${!w.stale && w.reset_at != null ? `, ${t.limits.resetsIn(fmtCountdown(w.reset_at - now))}` : ""}`,
    ),
    ...quota.map((q) => `${t.limits.quota(windowLabel(q.window))}: ${q.limited ? t.limits.limitReached : t.limits.used(fmtPct(q.used_fraction))}${q.resets_at != null ? `, ${t.limits.resetsIn(fmtCountdown(q.resets_at - now))}` : ""}`),
  ];
  if (lines.length === 0) return null;
  const fractions = [
    ...(rl?.windows ?? []).filter((w) => !w.stale && w.used_fraction != null).map((w) => w.used_fraction!),
    ...quota.map((q) => q.used_fraction),
  ];
  const max = fractions.length ? Math.max(...fractions) : null;
  return (
    <span className="usage-badge" title={`${t.limits.badgeTitle(modelRef)}\n${lines.join("\n")}`}>
      <Icon name="tachometer-fast" />
      {max == null ? <span className="muted">{t.limits.stale}</span> : <><Meter fraction={max} /> {fmtPct(max)}</>}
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
    <Modal title={t.login.title(ev.provider)} onClose={close}>
      {ev.type === "open_url" && (
        <p>
          {t.login.browserOpened}
          <br />
          <a onClick={() => api.openLink(ev.url)} className="link break">{ev.url}</a>
        </p>
      )}
      {ev.type === "device_code" && (
        <div>
          <p>{t.login.enterCodeBefore}<a className="link" onClick={() => api.openLink(ev.url)}>{ev.url}</a>{t.login.enterCodeAfter}</p>
          <div className="device-code">{ev.code}</div>
          <button onClick={() => navigator.clipboard.writeText(ev.code)}><Icon name="copy" /> {t.login.copyCode}</button>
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
            <button type="button" className="ghost" onClick={close}>{t.common.cancel}</button>
            <button type="submit"><Icon name="check" /> {t.common.submit}</button>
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
      {data.length === 0 && <div className="muted">{t.common.noData}</div>}
    </div>
  );
}

export interface Series { name: string; points: { x: number; y: number }[] }
const COLORS = ["var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)", "var(--c5)", "var(--c6)"];
export function LineChart({ series, height = 160, fmt = fmtNum }: { series: Series[]; height?: number; fmt?: (v: number) => string }) {
  const all = series.flatMap((s) => s.points);
  if (all.length === 0) return <div className="muted">{t.common.noData}</div>;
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
            style={{ stroke: COLORS[i % COLORS.length] }}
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
        <span className="muted">{t.common.range(fmtDate(minX), fmtDate(maxX))}</span>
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
      {rows.length === 0 && <div className="muted pad">{t.common.noRows}</div>}
    </div>
  );
}
