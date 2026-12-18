import { Fragment, createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api, onLoginUi, type BotStatus, type FontFamily, type LoginUiEvent, type ModelInfo, type PickerKind, type QuotaStatus, type RateLimitWindow, type UsageLimits } from "./api";
import { BUNDLED_MONO, BUNDLED_UI, fontStack } from "./appearance";
import { locale, t } from "./i18n";
import { paceDelta, quotaPace, unreported, type Pace } from "./pace";
import { isSidebarQuota, sidebarQuotaGroup, sidebarQuotaRows, sidebarQuotaWindow } from "./quotaMeters";
import { errText, fmtCountdown, fmtDate, fmtNum, fmtPct, fmtTime, fmtUsd, formatAggregateCost, formatCostSum, useAsync, useCoreEvent, useNow } from "./util";

// ---------- errors + confirm ----------
// window.confirm is not available in every Tauri webview (macOS has none), so confirmations are rendered here.
// A failed action stays visible in a banner above the main panel (<ErrorBanner/>) until dismissed.
interface UiApi {
  error: (msg: string) => void;
  ask: (message: string) => Promise<boolean>;
}
interface ErrorState { message: string | null; clear: () => void }
const UiCtx = createContext<UiApi>({ error: () => {}, ask: async () => false });
const ErrorCtx = createContext<ErrorState>({ message: null, clear: () => {} });
export const useUi = () => useContext(UiCtx);

export function UiProvider({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState<string | null>(null);
  const [question, setQuestion] = useState<{ message: string; resolve: (ok: boolean) => void } | null>(null);
  const api_ = useRef<UiApi>({
    error: (msg) => setMessage(msg),
    ask: (message) => new Promise((resolve) => setQuestion({ message, resolve })),
  });
  const err = useMemo(() => ({ message, clear: () => setMessage(null) }), [message]);
  const answer = (ok: boolean) => {
    question?.resolve(ok);
    setQuestion(null);
  };
  return (
    <UiCtx.Provider value={api_.current}>
      <ErrorCtx.Provider value={err}>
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
      </ErrorCtx.Provider>
    </UiCtx.Provider>
  );
}

/** The last failed action, in place at the top of the panel. */
export function ErrorBanner() {
  const { message, clear } = useContext(ErrorCtx);
  if (!message) return null;
  return (
    <div className="error-banner" role="alert">
      <b><Icon name="exclamation" /> {t.common.error}</b>
      <div className="pre">{message}</div>
      <button className="ghost small" aria-label={t.common.close} title={t.common.close} onClick={clear}><Icon name="cross-small" /></button>
    </div>
  );
}

// ---------- alerts ----------
/** Pinned above the main panel while a budget is exceeded; renders nothing otherwise. A budget notification is
 * one-shot, so the app keeps showing the condition here until it is fixed. */
export function AlertsBar({ onOpenStats }: { onOpenStats: () => void }) {
  const budgets = useAsync(api.statsBudgets, []);
  const now = useNow(60_000);
  useEffect(() => {
    budgets.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now]);
  useCoreEvent((e) => {
    if (e.type === "notification" && e.kind === "budget_exceeded") budgets.reload();
  });
  const exceeded = (budgets.data ?? []).filter((b) => b.exceeded);
  if (exceeded.length === 0) return null;
  return (
    <div className="alerts-bar" role="status" aria-label={t.app.alerts}>
      {exceeded.map((b) => (
        <div key={b.scope} className="alert-row link" onClick={onOpenStats}>
          <Icon name="exclamation" /> <b>{t.app.alertBudget(t.stats.scope[b.scope], formatAggregateCost(b.spent_usd, (b.cost_known_count ?? 0) + (b.cost_unknown_count ?? 0), b.cost_unknown_count), fmtUsd(b.limit_usd))}</b>
        </div>
      ))}
    </div>
  );
}

// ---------- icons (Flaticon UIcons, regular-rounded) ----------
export function Icon({ name }: { name: string }) {
  return <i className={`fi fi-br-${name}`} aria-hidden />;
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

/** `size`: px at the default text size; it follows the text size (App.css --fz) down to 16px. `unread`: replies not seen
 * yet (the sidebar shows the count). */
export function Avatar({ avatar, name, status, unread, size = 32 }: { avatar: string; name: string; status?: BotStatus; unread?: number; size?: number }) {
  const badge = status && STATUS_ICON[status];
  const img = isImageAvatar(avatar);
  const side = `max(16px, calc(${size}px * var(--fz)))`;
  return (
    <span
      className={`avatar ${status ?? ""}`}
      style={{ width: side, height: side, fontSize: `calc(${side} * 0.4)`, background: img ? undefined : `oklch(var(--av-l) var(--av-c) ${nameHue(name)})` }}
      title={status ? `${name}${t.common.sep}${t.botStatus[status]}` : name}
    >
      {img ? <img src={avatar} alt="" draggable={false} /> : initials(name)}
      {badge && <span className="avatar-status"><Icon name={badge} /></span>}
      {!!unread && <span className="avatar-unread">{unread > 9 ? "9+" : unread}</span>}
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

/** Picks an image (file dialog or drop), crops it to a square with zoom/pan, and emits a 256 px data URI.
 * `actions`: more buttons beside the picker's (the bot editor's redraw). */
export function AvatarInput({ value, name, onChange, actions }: { value: string; name: string; onChange: (avatar: string) => void; actions?: ReactNode }) {
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [center, setCenter] = useState({ x: 0, y: 0 });
  const [over, setOver] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const ui = useUi();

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
    if (!file.type.startsWith("image/")) return ui.error(t.avatar.notImage(file.name));
    const reader = new FileReader();
    reader.onerror = () => ui.error(t.avatar.readFailed(file.name));
    reader.onload = () => {
      const im = new Image();
      im.onload = () => {
        setImg(im);
        setZoom(1);
        setCenter({ x: im.naturalWidth / 2, y: im.naturalHeight / 2 });
      };
      im.onerror = () => ui.error(t.avatar.decodeFailed(file.name));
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
              {actions}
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
  // Portaled: the centre column is clipped to the well's shape, and a dialog floats over the whole window.
  return createPortal(
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? "wide" : ""}`}>
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="ghost" onClick={onClose} aria-label={t.common.close} title={t.common.close}><Icon name="cross" /></button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

// ---------- context menu ----------
export interface MenuItem { label: string; icon: string; onSelect: () => void }

/** A right-click menu at `x`, `y` (window coordinates), kept inside the window. A pick, Esc, a press outside,
 *  a scroll or leaving the window closes it. */
export function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<CSSProperties>({ left: x, top: y, visibility: "hidden" });
  useLayoutEffect(() => {
    const r = ref.current!.getBoundingClientRect();
    setPos({ left: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)), top: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)) });
    ref.current!.querySelector("button")?.focus();
    const outside = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", key);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    window.addEventListener("scroll", onClose, true);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", key);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("scroll", onClose, true);
    };
  }, [x, y]); // eslint-disable-line react-hooks/exhaustive-deps
  return createPortal(
    <div ref={ref} className="picker-pop context-menu" role="menu" style={pos} onContextMenu={(e) => e.preventDefault()}>
      {items.map((it) => (
        <button key={it.label} type="button" role="menuitem" className="ghost" onClick={() => { onClose(); it.onSelect(); }}><Icon name={it.icon} /> {it.label}</button>
      ))}
    </div>,
    document.body,
  );
}

// ---------- model picker ----------
const modelMeta = (m: ModelInfo) =>
  t.picker.meta(fmtNum(m.context_window), formatCostSum([m.cost.input]), formatCostSum([m.cost.output]), formatCostSum([m.cost.cache_read]));

/** Fixed position for a popover under `btn` (above it when there is more room there), clamped to the viewport;
 *  a mouse press outside both calls `close`. */
function usePopover(open: boolean, btn: React.RefObject<HTMLElement | null>, pop: React.RefObject<HTMLElement | null>, close: () => void, maxWidth = 560) {
  const [pos, setPos] = useState<CSSProperties>({});
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const r = btn.current!.getBoundingClientRect();
      const m = 8;
      const width = Math.min(maxWidth, window.innerWidth - 2 * m);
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
      if (!pop.current?.contains(target) && !btn.current?.contains(target)) close();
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
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  return pos;
}

/** Searchable model list in a viewport-clamped popover; ↑/↓ move, Enter picks, Esc closes.
 *  Lists chat models, or what `kind` names (`PickerKind`: image models only, or chat and judge-only models). */
export function ModelPicker({ value, onChange, placeholder, kind }: { value: string | null; onChange: (ref: string) => void; placeholder?: string; kind?: PickerKind }) {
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
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const ui = useUi();

  // Refetched on each open so credentials added in Settings show up without a reload.
  useEffect(() => {
    if (!open) return;
    api.catalogProviders(configured, kind ?? null).then((p) => {
      setProviders(p);
      if (provider && !p.includes(provider)) setProvider("");
    }, (e) => ui.error(errText(e)));
  }, [open, configured]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => {
      api
        .catalogSearch({ text, provider: provider || null, reasoning: reasoning || null, image: image || null, configured, kind: kind ?? null, limit: 80 })
        .then((r) => {
          setResults(r);
          setActive(Math.max(0, r.findIndex((m) => m.ref === value)));
        }, (e) => ui.error(errText(e)));
    }, 120);
    return () => clearTimeout(t);
  }, [open, text, provider, reasoning, image, configured]); // eslint-disable-line react-hooks/exhaustive-deps

  const pos = usePopover(open, btn, pop, () => setOpen(false));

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
        <span className={value ? "ellipsis mono" : "ellipsis"}>{value || placeholder || t.picker.select}</span> <Icon name="angle-small-down" />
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
              {kind !== "image" && <label className="check"><input type="checkbox" checked={reasoning} onChange={(e) => setReasoning(e.target.checked)} /> {t.picker.reasoning}</label>}
              <label className="check" title={kind === "image" ? t.picker.referenceImages : undefined}><input type="checkbox" checked={image} onChange={(e) => setImage(e.target.checked)} /> {t.picker.imageInput}</label>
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
                    {m.kind === "judge" && <span className="tag">{t.picker.judgeOnly}</span>}
                    {m.reasoning && <span className="tag">{t.picker.reasoning}</span>}
                    {m.input.includes("image") && <span className="tag">{t.picker.image}</span>}
                  </div>
                  <div className="ellipsis muted small mono">{m.ref}</div>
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

// ---------- font picker ----------
let families: Promise<FontFamily[]> | null = null;

/** Searchable font list (the bundled faces, then this machine's), each name drawn in its own face; ↑/↓ move, Enter picks,
 *  Esc closes. `value` "" is the bundled default. `mono` lists only faces whose Latin letters share one width. */
export function FontPicker({ value, onChange, mono, label }: { value: string; onChange: (name: string) => void; mono?: boolean; label: string }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [names, setNames] = useState<string[]>([]);
  const [active, setActive] = useState(0);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const ui = useUi();
  const bundled = mono ? BUNDLED_MONO : BUNDLED_UI;
  const current = value || bundled;
  const face = (name: string) => ({ fontFamily: `${fontStack(name)}, var(--ui)` });

  useEffect(() => {
    if (!open) return;
    (families ??= api.fontFamilies()).then(
      (all) => setNames([...new Set([bundled, ...(mono ? [] : [BUNDLED_MONO]), ...all.filter((f) => !mono || f.mono).map((f) => f.name)])]),
      (e) => { families = null; ui.error(errText(e)); },
    );
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const q = text.trim().toLowerCase();
  const shown = useMemo(() => names.filter((n) => n.toLowerCase().includes(q)), [names, q]);
  useEffect(() => setActive(Math.max(0, shown.indexOf(current))), [shown]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active, shown]);

  const close = () => {
    setOpen(false);
    setText("");
    btn.current?.focus();
  };
  const pos = usePopover(open, btn, pop, () => { setOpen(false); setText(""); }, 360);
  const pick = (name: string | undefined) => {
    if (name === undefined) return;
    onChange(name === bundled ? "" : name);
    close();
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key];
    if (step) setActive((a) => Math.min(Math.max(a + step, 0), shown.length - 1));
    else if (e.key === "Enter") pick(shown[active]);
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
        title={current}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
        onKeyDown={(e) => e.key === "ArrowDown" && !open && (e.preventDefault(), setOpen(true))}
      >
        <span className="ellipsis" style={face(current)}>{current}</span> <Icon name="angle-small-down" />
      </button>
      {open &&
        createPortal(
          <div ref={pop} className="picker-pop" style={pos} onKeyDown={onKey}>
            <input
              autoFocus
              placeholder={t.settings.fontSearch}
              value={text}
              onChange={(e) => setText(e.target.value)}
              role="combobox"
              aria-label={label}
              aria-expanded
              aria-controls={listId}
              aria-activedescendant={shown[active] ? `${listId}-${active}` : undefined}
            />
            <div ref={list} id={listId} className="picker-list" role="listbox" aria-label={label}>
              {shown.map((n, i) => (
                <div
                  key={n}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={n === current}
                  className={`picker-item font-item ${i === active ? "active" : ""} ${n === current ? "sel" : ""}`}
                  title={n}
                  onMouseMove={() => i !== active && setActive(i)}
                  onClick={() => pick(n)}
                >
                  <span className="ellipsis" style={face(n)}>{n}</span>
                  {n === bundled && <span className="tag">{t.settings.fontDefault}</span>}
                </div>
              ))}
              {names.length > 0 && shown.length === 0 && <div className="muted pad">{t.settings.fontNone}</div>}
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
  });
  return u;
}

/** `2h 10m`, `6d 4h`, `12m`: minute precision for a display refreshed every 30s. */
const fmtLeft = (ms: number) => fmtCountdown(ms, true);

/** Sidebar meters: the 5 hour and weekly windows of each subscription, always in view. */
export function QuotaMeters({ onOpen }: { onOpen: () => void }) {
  const u = useUsageLimits();
  const now = useNow(30_000);
  const quota = u.data?.quota ?? [];
  const providers = [...new Set(quota.filter(isSidebarQuota).map((q) => q.provider))];
  if (providers.length === 0) return null;
  return (
    <div className="quota-meters" role="button" tabIndex={0} title={t.limits.metersTitle} onClick={onOpen} onKeyDown={(e) => e.key === "Enter" && onOpen()}>
      {providers.map((p) => (
        <div key={p} className="quota-provider">
          <span className="muted small">{providerLabel(p)}</span>
          {sidebarQuotaRows(quota.filter((q) => q.provider === p)).map((q, i, providerRows) => {
            const stale = q.stale || (q.resets_at != null && q.resets_at <= now);
            const left = q.resets_at != null && !stale ? fmtLeft(q.resets_at - now) : "";
            const pv = stale ? null : quotaPaceView(q, now);
            const none = unreported(q);
            const group = sidebarQuotaGroup(q.window);
            const head = `${providerLabel(p)} ${windowLabel(q.window)}: ${none ? t.limits.unreportedTitle(providerLabel(p)) : `${stale ? t.limits.reset : t.limits.used(fmtPct(q.used_fraction))}${left ? `, ${t.limits.resetsIn(left)}` : ""}${q.limited ? ` (${t.limits.limitReached})` : ""}`}`;
            return (
              <Fragment key={q.window}>
                {group && (i === 0 || sidebarQuotaGroup(providerRows[i - 1].window) !== group) && <span className="muted small">{group}</span>}
                <div className={`quota-meter ${stale ? "stale" : ""}`} title={`${head}${pv ? `\n${pv.title}` : ""}`}>
                  <span>{t.limits.windowShort[sidebarQuotaWindow(q.window)] ?? q.window}</span>
                  <Meter fraction={stale ? 0 : q.used_fraction} pace={pv?.pace} unreported={none} label={none ? t.limits.unreported : pv?.short} />
                  <span className="num">{stale || none ? "—" : q.limited ? t.limits.limitShort : `${Math.round(q.used_fraction * 100)}%`}</span>
                  <span className="num muted">{left}</span>
                </div>
              </Fragment>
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
/** Series colours. Colour carries no meaning: accent shades, then greys. `PALETTE` (the bot colours) only
 *  where many series must be told apart (context sections). */
export const SHADES = [
  "var(--data)",
  "var(--data-2)",
  "var(--data-3)",
  "var(--faint)",
  "color-mix(in oklab, var(--faint) 50%, var(--paper))",
];
export const OTHER_SHADE = "color-mix(in oklab, var(--faint) 25%, var(--paper))";
export const PALETTE = ["var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)", "var(--c5)", "var(--c6)"];

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(Math.floor(el.getBoundingClientRect().width));
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

export interface BarPart { name: string; value: number; color?: string }
/** One ranked row: `parts` split the bar (they sum to `value`), `display` replaces the formatted value. */
export interface BarDatum { label: string; value: number; title?: string; parts?: BarPart[]; display?: string }
/** Horizontal bars, longest = `max` (default the largest value). */
/** `mono`: the labels are names set in the monospace face (models, tools). */
export function Bars({ data, fmt = fmtNum, max, mono }: { data: BarDatum[]; fmt?: (v: number) => string; max?: number; mono?: boolean }) {
  const top = Math.max(1e-12, max ?? Math.max(0, ...data.map((d) => d.value)));
  return (
    <div className="bars">
      {data.map((d) => (
        <div key={d.label} className="bar-row" title={d.title ?? `${d.label}: ${d.display ?? fmt(d.value)}${d.parts ? `\n${d.parts.map((p) => `${p.name}: ${fmt(p.value)}`).join("\n")}` : ""}`}>
          <span className={mono ? "bar-label mono" : "bar-label"}>{d.label}</span>
          <span className="bar-track">
            {d.parts ? (
              d.parts.map((p, i) => <span key={p.name} className="bar-fill" style={{ width: `${(p.value / top) * 100}%`, background: p.color ?? SHADES[i % SHADES.length] }} />)
            ) : (
              <span className="bar-fill" style={{ width: `${(d.value / top) * 100}%` }} />
            )}
          </span>
          <span className="bar-val">{d.display ?? fmt(d.value)}</span>
        </div>
      ))}
      {data.length === 0 && <div className="muted">{t.common.noData}</div>}
    </div>
  );
}

export interface ShareSegment { key: string; label: string; value: number; color: string }
/** One bar split by share, with a legend of value and percent per segment. */
export function ShareBar({ segments, fmt = fmtNum }: { segments: ShareSegment[]; fmt?: (v: number) => string }) {
  const total = segments.reduce((s, x) => s + Math.max(0, x.value), 0);
  return (
    <div className="share">
      <div className="share-bar">
        {total > 0 && segments.filter((s) => s.value > 0).map((s) => (
          <span key={s.key} style={{ flexGrow: s.value / total, background: s.color }} title={`${s.label}: ${fmt(s.value)} (${fmtPct(s.value / total)})`} />
        ))}
      </div>
      <div className="legend">
        {segments.map((s) => (
          <span key={s.key}><i style={{ background: s.color }} />{s.label} <b className="num">{fmt(s.value)}</b> <span className="muted num">{total > 0 ? fmtPct(s.value / total) : ""}</span></span>
        ))}
      </div>
    </div>
  );
}

/** Axis-free trend line for a stat tile. */
export function Sparkline({ values, height = 28 }: { values: number[]; height?: number }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const max = Math.max(0, ...values);
  const n = values.length;
  const pts = values.map((v, i) => `${n > 1 ? (i / (n - 1)) * w : w / 2},${max > 0 ? height - 2 - (v / max) * (height - 4) : height - 2}`);
  return (
    <div ref={ref} className="sparkline" style={{ height }}>
      {w > 0 && n > 1 && (
        <svg width={w} height={height} aria-hidden="true">
          <path d={`M0,${height}L${pts.join("L")}L${w},${height}Z`} className="spark-area" />
          <path d={`M${pts.join("L")}`} className="spark-line" />
        </svg>
      )}
    </div>
  );
}

export interface ChartSeries { key: string; name: string; color: string; values: (number | null)[]; kind?: "bars" | "line" }

/** Round `v` up to 1, 2, 2.5 or 5 times a power of ten, times `ticks`, so the gridlines fall on round values. */
function niceMax(v: number, ticks: number) {
  if (!(v > 0)) return 1;
  const raw = v / ticks;
  const p = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 2.5, 5, 10].find((m) => m * p >= raw) ?? 10) * p * ticks;
}

const PAD = { l: 52, r: 6, t: 8, b: 20 };
const Y_TICKS = 4;

/** Categorical-x chart: stacked bars plus lines, y gridlines, hover tooltip, vertical `markers` at slots. */
export function Chart({ slots, tick, title, series, height = 180, fmt = fmtNum, fmtAxis = fmt, yMax, markers = [], total = true }: {
  slots: number;
  tick: (i: number) => string;
  title?: (i: number) => string;
  series: ChartSeries[];
  height?: number;
  fmt?: (v: number) => string;
  /** Axis labels (default `fmt`): shorter, the gridlines are round values. */
  fmtAxis?: (v: number) => string;
  yMax?: number;
  markers?: { index: number; label: string }[];
  /** Legend shows each series' sum (off for rates). */
  total?: boolean;
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const bars = series.filter((s) => s.kind !== "line");
  const lines = series.filter((s) => s.kind === "line");
  const stackTop = Array.from({ length: slots }, (_, i) => bars.reduce((s, b) => s + (b.values[i] ?? 0), 0));
  const peak = Math.max(0, ...stackTop, ...lines.flatMap((l) => l.values.map((v) => v ?? 0)));
  const top = yMax ?? niceMax(peak, Y_TICKS);
  const empty = slots === 0 || peak === 0;
  const plotW = Math.max(0, w - PAD.l - PAD.r);
  const plotH = height - PAD.t - PAD.b;
  const slotW = slots > 0 ? plotW / slots : 0;
  const x = (i: number) => PAD.l + i * slotW;
  const y = (v: number) => PAD.t + plotH - (Math.min(v, top) / top) * plotH;
  const gap = Math.min(2, slotW * 0.15);
  const every = Math.max(1, Math.ceil(76 / Math.max(slotW, 1e-9)));
  const onMove = (e: ReactMouseEvent<SVGSVGElement>) => {
    const i = Math.floor((e.clientX - e.currentTarget.getBoundingClientRect().left - PAD.l) / slotW);
    setHover(i >= 0 && i < slots ? i : null);
  };
  const linePath = (vals: (number | null)[]) => vals.map((v, i) => (v == null ? "" : `${i === 0 || vals[i - 1] == null ? "M" : "L"}${x(i) + slotW / 2},${y(v)}`)).join("");
  const sum = (s: ChartSeries) => s.values.reduce<number>((a, v) => a + (v ?? 0), 0);
  const marked = hover == null ? [] : markers.filter((m) => m.index === hover);
  return (
    <div ref={ref} className="chart-box">
      {empty ? (
        <div className="muted chart-empty" style={{ height }}>{t.common.noData}</div>
      ) : w > 0 && (
        <svg width={w} height={height} className="chart" onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
          {Array.from({ length: Y_TICKS + 1 }, (_, k) => {
            const v = (top / Y_TICKS) * k;
            return (
              <g key={k}>
                <line x1={PAD.l} x2={w - PAD.r} y1={y(v)} y2={y(v)} className={k === 0 ? "chart-base" : "chart-grid"} />
                <text x={PAD.l - 6} y={y(v) + 3} textAnchor="end" className="chart-axis">{fmtAxis(v)}</text>
              </g>
            );
          })}
          {hover != null && <rect x={x(hover)} y={PAD.t} width={slotW} height={plotH} className="chart-hover" />}
          {Array.from({ length: slots }, (_, i) => {
            let base = 0;
            return (
              <g key={i}>
                {bars.map((b) => {
                  const v = b.values[i] ?? 0;
                  if (v <= 0) return null;
                  const y0 = y(base);
                  base += v;
                  return <rect key={b.key} x={x(i) + gap} width={Math.max(1, slotW - gap * 2)} y={y(base)} height={Math.max(0.5, y0 - y(base))} style={{ fill: b.color }} />;
                })}
                {i % every === 0 && <text x={x(i) + slotW / 2} y={height - 5} textAnchor="middle" className="chart-axis">{tick(i)}</text>}
              </g>
            );
          })}
          {lines.map((l) => (
            <g key={l.key}>
              <path d={linePath(l.values)} className="chart-line" style={{ stroke: l.color }} />
              {slotW >= 6 && l.values.map((v, i) => v != null && <circle key={i} cx={x(i) + slotW / 2} cy={y(v)} r={hover === i ? 3.5 : 2} style={{ fill: l.color }} />)}
            </g>
          ))}
          {markers.map((m) => (
            <line key={m.index} x1={x(m.index) + slotW / 2} x2={x(m.index) + slotW / 2} y1={PAD.t} y2={PAD.t + plotH} className="chart-marker" />
          ))}
        </svg>
      )}
      {!empty && hover != null && (
        <div className="chart-tip" style={{ left: Math.min(Math.max(0, x(hover) + slotW + 8), Math.max(0, w - 300)), top: PAD.t }}>
          <b>{(title ?? tick)(hover)}</b>
          {marked.length > 0 && <div><Icon name="marker" /> {marked.map((m) => m.label).join(", ")}</div>}
          {series.map((s) => (
            <div key={s.key}><i style={{ background: s.color }} />{s.name}<span className="num">{s.values[hover] == null ? t.stats.notReported : fmt(s.values[hover]!)}</span></div>
          ))}
          {bars.length > 1 && <div className="chart-tip-total">{t.stats.total}<span className="num">{fmt(stackTop[hover])}</span></div>}
        </div>
      )}
      {series.length > 1 && (
        <div className="legend">
          {series.map((s) => <span key={s.key}><i style={{ background: s.color }} />{s.name}{total && <b className="num">{fmt(sum(s))}</b>}</span>)}
        </div>
      )}
    </div>
  );
}

const DAY = 86_400_000;
/** Bucket starts from `from` (or the first point) to now, aligned like the Rust `time_series` (local UTC offset). */
export function bucketAxis(from: number | null, bucketMs: number, ts: number[]) {
  const off = -new Date().getTimezoneOffset() * 60_000;
  const align = (ms: number) => Math.floor((ms + off) / bucketMs) * bucketMs - off;
  const now = Date.now();
  const start = align(from ?? (ts.length ? Math.min(...ts) : now));
  const end = align(Math.max(now, ...ts));
  const out: number[] = [];
  // ponytail: capped at 1000 buckets; the ranges of the stats view stay far below it.
  for (let b = start; b <= end && out.length < 1000; b += bucketMs) out.push(b);
  return out;
}
/** Values of `points` on `buckets`; a bucket without a point is 0. */
export function densify<P extends { ts: number }>(points: P[], buckets: number[], f: (p: P) => number) {
  const m = new Map(points.map((p) => [p.ts, f(p)]));
  return buckets.map((b) => m.get(b) ?? 0);
}

/** `Chart` over a bucketed time axis. */
export function TimeChart({ buckets, bucketMs, ...rest }: Omit<Parameters<typeof Chart>[0], "slots" | "tick" | "title"> & { buckets: number[]; bucketMs: number }) {
  const span = buckets.length > 1 ? buckets[buckets.length - 1] - buckets[0] : 0;
  const hm = (ms: number) => new Date(ms).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  const md = (ms: number) => new Date(ms).toLocaleDateString(locale, { month: "numeric", day: "numeric" });
  return (
    <Chart
      {...rest}
      slots={buckets.length}
      tick={(i) => (bucketMs < DAY && span <= 2 * DAY ? hm(buckets[i]) : md(buckets[i]))}
      title={(i) => (bucketMs < DAY ? `${md(buckets[i])} ${hm(buckets[i])}` : fmtDate(buckets[i]))}
    />
  );
}

export function Table<T>({ rows, cols, onRow, rowClass, empty }: {
  rows: T[];
  /** `mono`: a column of names or times set in the monospace face (model, tool, timestamp). */
  cols: { h: string; f: (r: T) => ReactNode; num?: boolean; mono?: boolean; hint?: string }[];
  onRow?: (r: T) => void;
  rowClass?: (r: T) => string;
  /** Shown instead of the rows when there are none (default: "No rows."). */
  empty?: ReactNode;
}) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>{cols.map((c) => <th key={c.h} className={c.num ? "num" : ""} title={c.hint}>{c.h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} onClick={onRow && (() => onRow(r))} className={[onRow ? "clickable" : "", rowClass?.(r) ?? ""].join(" ").trim()}>
              {cols.map((c) => <td key={c.h} className={c.num ? "num" : c.mono ? "mono" : ""}>{c.f(r)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && <div className="muted pad">{empty ?? t.common.noRows}</div>}
    </div>
  );
}
