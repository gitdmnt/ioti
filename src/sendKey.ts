import type { SendMode } from "./api";

/** The keys of a keydown that `composerKey` reads. */
export interface KeyLike { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }

/** What a key does in the message box (`Composer`). Ctrl/Cmd+Enter sends and waits for a running turn,
 *  Ctrl/Cmd+Shift+Enter sends and interrupts it (omp's follow-up and steer); plain and Shift+Enter are newlines.
 *  With the slash list `open`: arrows move, Enter or Tab take the command into the box (with Ctrl/Cmd, Enter
 *  takes it and sends it as above), Esc closes the list. `null`: the key does what the textarea does. IME
 *  composition is the caller's to leave alone. */
export type ComposerKey =
  | { do: "send"; mode: SendMode }
  | { do: "move"; by: 1 | -1 }
  | { do: "take"; send: SendMode | null }
  | { do: "close" }
  | null;

export function composerKey(e: KeyLike, open: boolean): ComposerKey {
  const mod = e.ctrlKey || e.metaKey;
  const mode: SendMode = e.shiftKey ? "interrupt" : "queue";
  if (open) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") return { do: "move", by: e.key === "ArrowDown" ? 1 : -1 };
    if (e.key === "Enter" && !e.altKey && (mod || !e.shiftKey)) return { do: "take", send: mod ? mode : null };
    if (e.key === "Tab" && !e.shiftKey && !mod) return { do: "take", send: null };
    if (e.key === "Escape") return { do: "close" };
    return null;
  }
  return e.key === "Enter" && mod ? { do: "send", mode } : null;
}
