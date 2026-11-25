import { useCallback, useEffect, useRef, useState } from "react";
import { onCoreEvent, type CoreEvent } from "./api";

export const fmtUsd = (v: number | null | undefined) =>
  v == null ? "—" : v >= 100 ? `$${v.toFixed(0)}` : v >= 1 ? `$${v.toFixed(2)}` : `$${v.toFixed(4)}`;
export const fmtNum = (v: number | null | undefined) =>
  v == null ? "—" : v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}k` : `${Math.round(v * 100) / 100}`;
export const fmtPct = (v: number | null | undefined) => (v == null ? "—" : `${(v * 100).toFixed(1)}%`);
export const fmtMs = (v: number | null | undefined) =>
  v == null ? "—" : v >= 3_600_000 ? `${(v / 3_600_000).toFixed(1)}h` : v >= 60_000 ? `${(v / 60_000).toFixed(1)}m` : v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${Math.round(v)}ms`;
export const fmtTime = (ms: number | null | undefined) => (ms == null ? "—" : new Date(ms).toLocaleString());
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
/** "3h 12m", "4m 05s", "12s"; `ms` ≤ 0 is "now". */
export const fmtCountdown = (ms: number) => {
  if (ms <= 0) return "now";
  const s = Math.round(ms / 1000);
  const [d, h, m, sec] = [Math.floor(s / 86400), Math.floor(s / 3600) % 24, Math.floor(s / 60) % 60, s % 60];
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : m ? `${m}m ${String(sec).padStart(2, "0")}s` : `${sec}s`;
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

/** Subscribes to `core-event` for the component lifetime. */
export function useCoreEvent(f: (e: CoreEvent) => void) {
  const ref = useRef(f);
  ref.current = f;
  useEffect(() => {
    const un = onCoreEvent((e) => ref.current(e));
    return () => void un.then((u) => u());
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
