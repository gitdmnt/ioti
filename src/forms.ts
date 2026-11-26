// Pure rules of the answer form (`views/Forms.tsx`), kept apart so they can be tested without a webview.
import type { FormQuestion } from "./api";

export type Draft = Record<string, { selected: string[]; other: string }>;

/** The questions with neither a chosen option nor text in their free-text field. */
export function unanswered(questions: FormQuestion[], draft: Draft): FormQuestion[] {
  return questions.filter((q) => {
    const d = draft[q.id];
    return !d || (d.selected.length === 0 && d.other.trim() === "");
  });
}

/** The key event fields the form looks at (a React or a DOM keyboard event fits). */
export interface KeyLike { key: string; metaKey: boolean; ctrlKey: boolean; isComposing?: boolean; keyCode?: number }

/** What Enter does inside the form: plain Enter never submits (a field must not send half an answer), and
 * neither does the Enter that confirms an IME conversion (`isComposing`, or WebKit's keyCode 229).
 * Cmd/Ctrl+Enter submits. `block` stops the browser's implicit submission; `none` leaves other keys alone. */
export function enterAction(ev: KeyLike): "submit" | "block" | "none" {
  if (ev.key !== "Enter") return "none";
  if (ev.isComposing || ev.keyCode === 229) return "block";
  return ev.metaKey || ev.ctrlKey ? "submit" : "block";
}

/** A harness note in a bot's thread (`thread::append_note`): `report` is a report card, `recall` the memory
 * titles found for a message of the user (`recall.rs`), the other kinds (`answer`, `dismissed`) record what became
 * of a card and show nothing (the card shows it). */
export interface Note { kind: string; entry: number | null }

/** The note a user-role row's text is, or null when it is no note. */
export function noteOf(text: string): Note | null {
  const m = /^<harness-note kind="([a-z]+)"(?: entry="(\d+)")?/.exec(text);
  return m ? { kind: m[1], entry: m[2] ? +m[2] : null } : null;
}

/** Why a closed report card closed, for its tag: answered (in the app or Discord), superseded by a newer
 * report, or discarded. */
export function cardClosed(status: string, note: string, via: string | null): "answered" | "discord" | "superseded" | "dismissed" | null {
  if (status === "queued") return null;
  if (status === "dismissed") return "dismissed";
  if (note.startsWith("superseded by #")) return "superseded";
  return via === "discord" ? "discord" : "answered";
}

/** Requests to bring a report card into view (`views/Forms.tsx`). A card on screen takes a request at once
 * (`subscribe`); otherwise it waits until the card mounts and takes it (`take`). A request used to wait for a
 * mount only, so it did nothing while the bot's chat was already open, until the user switched bots and back. */
export function focusRequests() {
  let pending: number | null = null;
  const subs = new Set<(id: number) => boolean>();
  return {
    request(id: number) {
      pending = id;
      for (const s of subs) if (s(id)) pending = null;
    },
    take(id: number) {
      if (pending !== id) return false;
      pending = null;
      return true;
    },
    /** `f` returns whether it showed the card. */
    subscribe(f: (id: number) => boolean) {
      subs.add(f);
      return () => void subs.delete(f);
    },
  };
}
