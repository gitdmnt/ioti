/**
 * Dev builds only: a record of how text fields lose the focus. The chat box was reported to lose the focus now and
 * then with the window still in front and nothing visible changing, and no cause could be reproduced (task #95).
 * Each entry tells the kinds apart:
 *  - `docFocus` false: the webview or window lost the native focus (the field keeps `activeElement`);
 *  - `after` "body" with `docFocus` true: the page dropped the focus (field removed, disabled, hidden...);
 *  - `call`: a script called focus()/blur() just before (with its stack);
 *  - `user`: a click or key press just before (only the key name for Tab, Escape and the like, never typed text);
 *  - kind `silent`: the focus went without any event, found by a once-a-second check.
 * `events` are the backend events received in the 5 s before. Kept in localStorage; shown in Settings › about.
 */
import { listen } from "@tauri-apps/api/event";

export interface FocusEntry {
  at: number;
  /** `silent`: a field lost the focus without any focusout or blur event (found by a once-a-second check).
   *  `native-focus`/`native-blur`: the macOS window became or stopped being key; the page's `window-*` follow the webview. */
  kind: "start" | "focusout" | "window-blur" | "window-focus" | "native-focus" | "native-blur" | "hidden" | "visible" | "silent";
  /** The field that lost the focus, e.g. `textarea.composer "Message Bot"`. */
  target?: string;
  /** Where the focus went (`relatedTarget`), if the browser says. */
  related?: string;
  /** `document.activeElement` right after. */
  after?: string;
  docFocus: boolean;
  /** The field's state right after: removed from the page, disabled, read-only, not displayed. */
  state?: string[];
  user?: string;
  call?: string;
  events?: string[];
}

const KEY = "debug:focus-log";
const MAX = 300;
const listeners = new Set<() => void>();

export const focusLogEnabled = import.meta.env.DEV;

export function readFocusLog(): FocusEntry[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
export function clearFocusLog() {
  localStorage.removeItem(KEY);
  listeners.forEach((f) => f());
}
export function onFocusLog(f: () => void) {
  listeners.add(f);
  return () => void listeners.delete(f);
}
let lastPushAt = 0;
function push(e: FocusEntry) {
  lastPushAt = Date.now();
  try {
    localStorage.setItem(KEY, JSON.stringify([...readFocusLog(), e].slice(-MAX)));
  } catch { /* storage full: best effort */ }
  listeners.forEach((f) => f());
}

/** `tag#id.class "label"`, short enough to read in a list. */
function describe(el: EventTarget | Element | null | undefined): string | undefined {
  if (!el || !(el instanceof Element)) return el ? String(el) : undefined;
  if (el === document.body) return "body";
  let s = el.tagName.toLowerCase();
  if (el.id) s += `#${el.id}`;
  const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
  if (cls.length) s += `.${cls.join(".")}`;
  const parent = el.closest(".composer, .form-card, .modal, .tray, .sidebar, .settings, .page");
  if (parent && parent !== el) s += ` in .${parent.className.split(/\s+/)[0]}`;
  const label = el.getAttribute("aria-label") ?? el.getAttribute("placeholder") ?? el.getAttribute("title") ?? (el.tagName === "BUTTON" ? el.textContent : null);
  if (label) s += ` "${label.trim().slice(0, 40)}"`;
  return s;
}

const isField = (el: EventTarget | null): el is HTMLElement =>
  el instanceof HTMLTextAreaElement ||
  (el instanceof HTMLInputElement && !["button", "submit", "checkbox", "radio", "range", "color", "file", "reset", "image"].includes(el.type)) ||
  (el instanceof HTMLElement && el.isContentEditable);

const SEEN_MS = 1000;
let lastUser: { at: number; what: string } | null = null;
let lastCall: { at: number; el: HTMLElement; what: string } | null = null;
const recent: { at: number; what: string }[] = [];

const clock = (ms: number) => new Date(ms).toLocaleTimeString("en-GB", { hour12: false }) + `.${String(ms % 1000).padStart(3, "0")}`;
const within = (x: { at: number; what: string } | null, now: number) => (x && now - x.at <= SEEN_MS ? `${x.what} (${now - x.at} ms before)` : undefined);
const eventsBefore = (now: number) => recent.filter((r) => now - r.at <= 5000).map((r) => `${clock(r.at)} ${r.what}`);

/** A one-line summary of a backend event: its type and ids, never message text. */
function summary(name: string, payload: unknown): string {
  if (!payload || typeof payload !== "object") return name;
  const p = payload as Record<string, unknown>;
  const ids = Object.entries(p)
    .filter(([k, v]) => k !== "type" && (typeof v === "number" || (typeof v === "string" && v.length <= 24 && k !== "title" && k !== "body" && k !== "text")))
    .map(([k, v]) => `${k}=${v}`);
  const inner = p.event && typeof p.event === "object" ? ` ${(p.event as { type?: string }).type ?? ""}` : "";
  return `${name}${p.type ? `:${p.type}` : ""}${inner}${ids.length ? ` ${ids.join(" ")}` : ""}`;
}

/** Call once at startup (dev builds). */
export function installFocusLog() {
  if (!focusLogEnabled) return;
  push({ at: Date.now(), kind: "start", docFocus: document.hasFocus() });

  for (const name of ["core-event", "core-resync", "login-ui", "navigate"]) {
    listen(name, (e) => {
      recent.push({ at: Date.now(), what: summary(name, e.payload) });
      if (recent.length > 40) recent.shift();
    }).catch(() => {});
  }
  // The native window's key state (Tauri's own window events). A page `window-blur` without a `native-blur`
  // means the webview lost the focus inside a window that stayed in front.
  for (const [name, kind] of [["tauri://focus", "native-focus"], ["tauri://blur", "native-blur"]] as const) {
    listen(name, () => push({ at: Date.now(), kind, docFocus: document.hasFocus(), after: describe(document.activeElement) })).catch(() => {});
  }

  // Programmatic focus changes, with the caller.
  for (const m of ["focus", "blur"] as const) {
    const orig = HTMLElement.prototype[m];
    HTMLElement.prototype[m] = function (this: HTMLElement, ...args: unknown[]) {
      const stack = (new Error().stack ?? "").split("\n").slice(1, 6).map((l) => l.trim()).join(" < ");
      lastCall = { at: Date.now(), el: this, what: `${describe(this)}.${m}() from ${stack}` };
      return (orig as (...a: unknown[]) => void).apply(this, args);
    };
  }

  const user = (what: string) => (lastUser = { at: Date.now(), what });
  window.addEventListener("pointerdown", (e) => user(`click on ${describe(e.target)}`), true);
  window.addEventListener("keydown", (e) => user(`key ${e.key.length === 1 ? "(a character)" : e.key}${e.metaKey ? " +Cmd" : ""}${e.ctrlKey ? " +Ctrl" : ""}`), true);

  document.addEventListener(
    "focusout",
    (e) => {
      if (!isField(e.target)) return;
      const el = e.target;
      const now = Date.now();
      const related = describe(e.relatedTarget) ?? "(nothing)";
      const stateOf = (when: string) => {
        const s: string[] = [];
        if (!el.isConnected) s.push(`removed from the page ${when}`);
        if ((el as HTMLInputElement).disabled) s.push(`disabled ${when}`);
        if ((el as HTMLInputElement).readOnly) s.push(`read-only ${when}`);
        if (el.isConnected && el.getClientRects().length === 0) s.push(`not displayed ${when}`);
        if (el.closest("[inert]")) s.push(`inert ${when}`);
        return s;
      };
      // A flicker (disabled for one render) may be over by the time activeElement settles, so look at both moments.
      const atEvent = stateOf("at the event");
      // A focus() on the field itself (a click into it) is not why it lost the focus.
      const call = lastCall && (lastCall.el !== el || lastCall.what.includes(".blur()")) ? within(lastCall, now) : undefined;
      setTimeout(() => {
        push({
          at: now,
          kind: "focusout",
          target: describe(el),
          related,
          after: describe(document.activeElement),
          docFocus: document.hasFocus(),
          state: [...atEvent, ...stateOf("after")],
          user: within(lastUser, now),
          call,
          events: eventsBefore(now),
        });
      }, 0);
    },
    true,
  );

  const plain = (kind: FocusEntry["kind"]) => () => {
    const now = Date.now();
    push({ at: now, kind, docFocus: document.hasFocus(), after: describe(document.activeElement), user: within(lastUser, now), events: kind === "window-blur" ? eventsBefore(now) : undefined });
  };
  window.addEventListener("blur", plain("window-blur"));
  window.addEventListener("focus", plain("window-focus"));
  document.addEventListener("visibilitychange", () => plain(document.visibilityState === "hidden" ? "hidden" : "visible")());

  // A safety net for a loss that fires no event at all: once a second, a field that had the focus a second ago
  // and no longer has it (or the page no longer has the focus) with nothing recorded meanwhile.
  let was: { el: Element | null; doc: boolean; at: number } = { el: null, doc: false, at: 0 };
  setInterval(() => {
    const now = Date.now();
    const el = document.activeElement;
    const doc = document.hasFocus();
    if (was.el && isField(was.el) && was.doc && (el !== was.el || !doc)) {
      if (lastPushAt < was.at) push({ at: now, kind: "silent", target: describe(was.el), after: describe(el), docFocus: doc, user: within(lastUser, now), call: within(lastCall, now), events: eventsBefore(now) });
    }
    was = { el, doc, at: now };
  }, 1000);

  (window as unknown as { __focusLog: () => FocusEntry[] }).__focusLog = readFocusLog;
}

/** Plain text for copying: one entry per block. */
export function focusLogText(entries: FocusEntry[]): string {
  return entries
    .map((e) =>
      [
        `${new Date(e.at).toLocaleDateString("en-CA")} ${clock(e.at)} ${e.kind}${e.target ? ` ${e.target}` : ""}`,
        e.related !== undefined && `  to: ${e.related}`,
        e.after && `  active after: ${e.after}`,
        `  window has focus: ${e.docFocus}`,
        e.state?.length && `  field: ${e.state.join(", ")}`,
        e.user && `  user: ${e.user}`,
        e.call && `  script: ${e.call}`,
        ...(e.events?.length ? ["  events:", ...e.events.map((x) => `    ${x}`)] : []),
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n");
}
