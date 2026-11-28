import { useCallback, useEffect, useRef, useState } from "react";
import { onCoreEvent, type CoreEvent } from "./api";
import { BODY_PT, DEFAULT_APPEARANCE, fontStack, parseAppearance, veilAlpha, type Appearance, type RGB } from "./appearance";
import { aggregateCosts, formatCosts } from "./cost";
import { locale, t } from "./i18n";

// Number and date formats follow the UI language (`locale` is a live binding, read at call time).
const nf = (o: Intl.NumberFormatOptions) => new Intl.NumberFormat(locale, o);
const fixed = (digits: number): Intl.NumberFormatOptions => ({ minimumFractionDigits: digits, maximumFractionDigits: digits });
export const fmtUsd = (v: number | null | undefined) =>
  v == null ? "—" : nf({ style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", ...fixed(v >= 100 ? 0 : v >= 1 || v === 0 ? 2 : 4) }).format(v);
export const formatCostSum = (values: readonly (number | null | undefined)[]) =>
  formatCosts(values, fmtUsd, t.common.unknownCost, t.common.partialCost);
export const formatAggregateCost = (known: number | null, requests: number, unknown: number | undefined) =>
  formatCostSum(aggregateCosts(known, requests, unknown));
/** Compact counts: 1.2K / 3.4M in every UI language (en-US notation, not the locale's own, so Japanese is not 万). */
export const fmtNum = (v: number | null | undefined) =>
  v == null ? "—" : Math.abs(v) >= 1e3 ? new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v) : nf({ maximumFractionDigits: 2, useGrouping: false }).format(v);
/** Whole counts with the locale's digit grouping (1,234). */
export const fmtInt = (v: number | null | undefined) => (v == null ? "—" : nf({ maximumFractionDigits: 0 }).format(v));
export const fmtPct = (v: number | null | undefined) => (v == null ? "—" : nf({ style: "percent", ...fixed(1) }).format(v));
const unit = (v: number, u: string, digits: number) => nf({ style: "unit", unit: u, unitDisplay: "narrow", ...fixed(digits) }).format(v);
export const fmtMs = (v: number | null | undefined) =>
  v == null ? "—" : v >= 3_600_000 ? unit(v / 3_600_000, "hour", 1) : v >= 60_000 ? unit(v / 60_000, "minute", 1) : v >= 1000 ? unit(v / 1000, "second", 1) : unit(Math.round(v), "millisecond", 0);
export const fmtTime = (ms: number | null | undefined) => (ms == null ? "—" : new Date(ms).toLocaleString(locale));
export const fmtDate = (ms: number) => new Date(ms).toLocaleDateString(locale);
export const fmtHM = (ms: number) => new Date(ms).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
export const fmtDay = (ms: number) => new Date(ms).toLocaleDateString(locale, { weekday: "short", month: "short", day: "numeric" });
/** Sizes in steps of 1024 (B, KB, MB, GB, TB). */
export const fmtBytes = (v: number | null | undefined) => {
  if (v == null) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let n = v;
  while (n >= 1024 && i < units.length - 1) (n /= 1024), i++;
  return `${nf({ maximumFractionDigits: i === 0 || n >= 100 ? 0 : 1 }).format(n)} ${units[i]}`;
};
export const errText = (e: unknown) => (typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e));
/** Keeps the Enter that commits an IME conversion away from every handler (send, pick, implicit form submit).
 *  WebKit (the macOS Tauri webview) fires `compositionend` before that keydown, with `isComposing` false and
 *  keyCode 229, so all three signals are checked. Call once at startup. */
export function installImeEnterGuard() {
  let composedAt = -Infinity;
  window.addEventListener("compositionend", (e) => void (composedAt = e.timeStamp), true);
  window.addEventListener(
    "keydown",
    (e) => {
      // Only Enter: a 229 keydown also starts a composition, and cancelling that would break typing.
      if (e.key !== "Enter" && e.code !== "Enter" && e.code !== "NumpadEnter") return;
      if (!e.isComposing && e.keyCode !== 229 && e.timeStamp - composedAt > 50) return;
      e.stopImmediatePropagation();
      // Mid-composition the IME owns the key; afterwards the text is committed, so the default (newline, submit) can go.
      if (!e.isComposing) e.preventDefault();
    },
    true,
  );
}
/** "3h 12m", "4m 05s", "12s" (in the UI language); `ms` ≤ 0 is "now". `minutes` drops the seconds. */
export const fmtCountdown = (ms: number, minutes = false) => {
  if (ms <= 0) return t.time.now;
  if (minutes && ms < 60_000) return t.time.underMinute;
  const s = minutes ? Math.floor(ms / 60_000) * 60 : Math.round(ms / 1000);
  const [d, h, m, sec] = [Math.floor(s / 86400), Math.floor(s / 3600) % 24, Math.floor(s / 60) % 60, s % 60];
  if (d) return t.time.days(d, h);
  if (h) return t.time.hours(h, m);
  if (m) return minutes ? t.time.minutesOnly(m) : t.time.minutes(m, String(sec).padStart(2, "0"));
  return t.time.seconds(sec);
};

// ---------- theme and appearance ----------
export type ThemePref = "system" | "light" | "dark";
const THEME_KEY = "theme";
const APPEARANCE_KEY = "appearance";
const WALLPAPER_KEY = "wallpaper";
const prefersLight = window.matchMedia("(prefers-color-scheme: light)");
export const themePref = (): ThemePref => (localStorage.getItem(THEME_KEY) as ThemePref | null) ?? "system";
export const appearance = (): Appearance => parseAppearance(localStorage.getItem(APPEARANCE_KEY));

/** A CSS colour (a token such as `var(--ink2)`) as sRGB, resolved against the current theme. */
function cssRgb(color: string): RGB {
  const probe = document.createElement("i");
  probe.style.color = color;
  document.documentElement.append(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = resolved;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

/** Resolves the preferences to attributes and token overrides on <html>; App.css keys everything off them. */
function applyTheme() {
  const p = themePref();
  const root = document.documentElement;
  const a = appearance();
  root.dataset.theme = p === "system" ? (prefersLight.matches ? "light" : "dark") : p;
  const set = (k: string, v: string | null) => (v == null ? root.style.removeProperty(k) : root.style.setProperty(k, v));
  set("--h", a.hue === DEFAULT_APPEARANCE.hue ? null : String(a.hue));
  set("--ph", a.accent === DEFAULT_APPEARANCE.accent ? null : String(a.accent));
  set("--dim", a.dim ? `${a.dim}%` : null);
  set("--fz", a.size === BODY_PT ? null : String(a.size / BODY_PT));
  set("--ui", fontStack(a.ui) ? `${fontStack(a.ui)}, "Zen Maru Gothic", "Hiragino Maru Gothic ProN", sans-serif` : null);
  set("--mono", fontStack(a.mono) ? `${fontStack(a.mono)}, "M PLUS 1 Code", Menlo, monospace` : null);
  if (a.blur) delete root.dataset.blur;
  else root.dataset.blur = "off";
  const custom = a.wall === "custom" ? localStorage.getItem(WALLPAPER_KEY) : null;
  if (a.wall === "none" || (a.wall === "custom" && !custom)) delete root.dataset.wall;
  else root.dataset.wall = a.wall;
  set("--wall", custom ? `url("${custom}")` : null);
  // A custom picture can be anything: size the veil so the text on the wallpaper stays readable in this theme.
  set("--veil-a", null);
  if (custom && a.sample?.length) {
    // The veil token carries its own alpha; the opaque colour is what gets mixed.
    const veilRgb = cssRgb("oklch(from var(--veil) l c h / 1)");
    const min = parseFloat(getComputedStyle(root).getPropertyValue("--veil-a")) || 0.35;
    const alpha = veilAlpha(a.sample, veilRgb, cssRgb("var(--ink2)"), min);
    if (alpha > min) set("--veil-a", String(alpha));
  }
}
export function setThemePref(p: ThemePref) {
  localStorage.setItem(THEME_KEY, p);
  applyTheme();
}
export function setAppearance(a: Appearance) {
  localStorage.setItem(APPEARANCE_KEY, JSON.stringify(a));
  applyTheme();
}
/** Stores a picture as the custom wallpaper (scaled down to fit localStorage) and returns its coarse sample. */
export async function setWallpaperFile(file: File): Promise<RGB[]> {
  const img = await createImageBitmap(file);
  const scale = Math.min(1, 2560 / Math.max(img.width, img.height));
  const big = document.createElement("canvas");
  big.width = Math.round(img.width * scale);
  big.height = Math.round(img.height * scale);
  big.getContext("2d")!.drawImage(img, 0, 0, big.width, big.height);
  localStorage.setItem(WALLPAPER_KEY, big.toDataURL("image/jpeg", 0.85));
  const small = document.createElement("canvas");
  small.width = 32;
  small.height = 20;
  const ctx = small.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0, 32, 20);
  const d = ctx.getImageData(0, 0, 32, 20).data;
  const sample: RGB[] = [];
  for (let i = 0; i < d.length; i += 4) sample.push([d[i], d[i + 1], d[i + 2]]);
  return sample;
}
/** Call once before the first render; follows OS changes while the preference is "system". */
export function initTheme() {
  applyTheme();
  prefersLight.addEventListener("change", applyTheme);
}

/** Current time, re-rendering every `ms` (for countdowns). */
export function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Loads `fetch()` on mount and whenever `deps` change; `reload` re-runs it. */
export function useAsync<T>(fetch: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const reload = useCallback(() => {
    const n = ++seq.current;
    fetch().then(
      (d) => n === seq.current && (setData(d), setError(null)),
      (e) => n === seq.current && setError(errText(e)),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(reload, [reload]);
  return { data, error, reload, setData };
}

/** Subscribes to `core-event` for the component lifetime. */
export function useCoreEvent(f: (e: CoreEvent) => void) {
  const ref = useRef(f);
  ref.current = f;
  useEffect(() => {
    const un = onCoreEvent((e) => ref.current(e));
    return () => void un.then((u) => u());
  }, []);
}

/** Runs `f` and reports a failure through `onError` (usually the error banner). */
export async function attempt(f: () => Promise<unknown>, onError: (msg: string) => void) {
  try {
    await f();
    return true;
  } catch (e) {
    onError(errText(e));
    return false;
  }
}
