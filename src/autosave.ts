// Saving edits without a save button. A queue holds one saved thing (a setting, a bot, a file): `schedule`
// saves once typing pauses (free text), `stage` + `flush` save at a moment the caller picks (a field left,
// Enter, a toggle, the view closed). Writes run one at a time; edits made while one runs merge and go next.

const live = new Set<{ flush(): Promise<boolean> }>();

/** Writes every queue's edits now: the window is hidden or closing. */
export function flushAll() {
  for (const q of live) void q.flush();
}
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushAll);
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && flushAll());
}

export type AutoSaveOptions<T> = {
  /** Folds a later edit into an earlier unsaved one (default: the later replaces it). */
  merge?: (earlier: T, later: T) => T;
  /** How long typing pauses before `schedule` writes, in ms. */
  delay?: number;
  /** A failed edit stays and goes with the next write (default). false drops it: the caller shows the saved
   *  value again, so retrying a value the backend rejected would only repeat the error. */
  keep?: boolean;
};

export class AutoSave<T> {
  /** Called with what a failed write threw. */
  error: (e: unknown) => void = () => {};
  private pending: T | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private tail: Promise<boolean> = Promise.resolve(true);
  private readonly merge: (earlier: T, later: T) => T;
  private readonly delay: number;
  private readonly keep: boolean;
  private users = 0;

  constructor(private readonly save: (value: T) => Promise<void>, options: AutoSaveOptions<T> = {}) {
    this.merge = options.merge ?? ((_, later) => later);
    this.delay = options.delay ?? 800;
    this.keep = options.keep ?? true;
  }

  /** Registers the queue for `flushAll`; `close` takes it out. */
  open() {
    this.users++;
    live.add(this);
  }
  /** Writes what is left, then leaves `flushAll` unless it was opened again meanwhile. */
  close() {
    this.users--;
    void this.flush().finally(() => this.users === 0 && live.delete(this));
  }

  /** Whether an edit is waiting for a write. */
  get dirty() {
    return this.pending !== undefined;
  }

  stage(value: T) {
    this.pending = this.pending === undefined ? value : this.merge(this.pending, value);
  }

  schedule(value: T) {
    this.stage(value);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.delay);
  }

  /** Drops the unsaved edits (the thing they belong to is gone). */
  discard() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
  }

  /** Writes the staged edits after the running write; resolves true when they are saved. */
  flush(): Promise<boolean> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.tail = this.tail.then(() => this.write());
    return this.tail;
  }

  private async write(): Promise<boolean> {
    const value = this.pending;
    if (value === undefined) return true;
    this.pending = undefined;
    try {
      await this.save(value);
      return true;
    } catch (e) {
      if (this.keep) this.pending = this.pending === undefined ? value : this.merge(value, this.pending);
      this.error(e);
      return false;
    }
  }
}
