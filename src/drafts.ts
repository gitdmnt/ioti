// The message boxes' drafts: one per conversation, saved in the app's database (`src-tauri/src/drafts.rs`) and
// nowhere else. A conversation's writes go out one at a time and a box reads its draft after them, so a box opened
// again gets what the one before it wrote last, and a send empties the draft after anything typed before it.
import { AutoSave } from "./autosave";
import { api, type Chat } from "./api";

export interface DraftBackend {
  get(chat: Chat): Promise<string>;
  set(chat: Chat, text: string): Promise<void>;
}

export function draftStore(backend: DraftBackend, delay = 300) {
  const queues = new Map<string, AutoSave<string>>();
  const queue = (chat: Chat) => {
    const key = JSON.stringify(chat);
    let q = queues.get(key);
    if (!q) queues.set(key, (q = new AutoSave((text) => backend.set(chat, text), { delay })));
    return q;
  };
  return {
    /** A box opened: its saved draft, read after the conversation's writes. */
    async open(chat: Chat): Promise<string> {
      const q = queue(chat);
      q.open();
      await q.flush();
      return backend.get(chat);
    },
    /** Typed: saved once typing pauses. */
    type(chat: Chat, text: string) {
      queue(chat).schedule(text);
    },
    /** Sent: the draft goes at once. */
    sent(chat: Chat) {
      const q = queue(chat);
      q.stage("");
      void q.flush();
    },
    /** The box closed: what is typed is saved now. */
    close(chat: Chat) {
      queue(chat).close();
    },
  };
}

export const drafts = draftStore({ get: api.draftGet, set: api.draftSet });
