import { useCallback, useEffect, useRef, useState } from "react";
import { onCoreEvent, onResync, type CoreEvent } from "./api";
import { locale, t } from "./i18n";

// Number and date formats follow the UI language (`locale` is a live binding, read at call time).
const nf = (o: Intl.NumberFormatOptions) => new Intl.NumberFormat(locale, o);
const fixed = (digits: number): Intl.NumberFormatOptions => ({ minimumFractionDigits: digits, maximumFractionDigits: digits });
export const fmtUsd = (v: number | null | undefined) =>
  v == null ? "—" : nf({ style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", ...fixed(v >= 100 ? 0 : v >= 1 || v === 0 ? 2 : 4) }).format(v);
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

// ---------- theme ----------
export type ThemePref = "system" | "light" | "dark";
const THEME_KEY = "theme";
const prefersLight = window.matchMedia("(prefers-color-scheme: light)");
export const themePref = (): ThemePref => (localStorage.getItem(THEME_KEY) as ThemePref | null) ?? "system";
/** Resolves the preference to `data-theme` on <html>; App.css keys the palette off it. */
function applyTheme() {
  const p = themePref();
  document.documentElement.dataset.theme = p === "system" ? (prefersLight.matches ? "light" : "dark") : p;
}
export function setThemePref(p: ThemePref) {
  localStorage.setItem(THEME_KEY, p);
  applyTheme();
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

/** Subscribes to `core-event` for the component lifetime. `resync` runs when the backend dropped events
 *  (`core-resync`): it re-reads what `f` keeps live, since some of its events never arrived. */
export function useCoreEvent(f: (e: CoreEvent) => void, resync?: () => void) {
  const ref = useRef({ f, resync });
  ref.current = { f, resync };
  useEffect(() => {
    const un = onCoreEvent((e) => ref.current.f(e));
    const unResync = onResync(() => ref.current.resync?.());
    return () => {
      void un.then((u) => u());
      void unResync.then((u) => u());
    };
  }, []);
}

/** Runs `f` and reports a failure through `onError` (usually the toast sink). */
export async function attempt(f: () => Promise<unknown>, onError: (msg: string) => void) {
  try {
    await f();
    return true;
  } catch (e) {
    onError(errText(e));
    return false;
  }
}
