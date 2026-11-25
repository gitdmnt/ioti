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
