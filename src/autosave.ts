export class AutoSave<T> {
  private pending: T | undefined;
  private failed: T | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;

  constructor(
    private readonly save: (value: T) => Promise<void>,
    private readonly merge: (previous: T, next: T) => T,
    private readonly error: (error: unknown) => void,
    private readonly delay = 800,
  ) {}

  schedule(value: T) {
    if (this.failed !== undefined) {
      value = this.merge(this.failed, value);
      this.failed = undefined;
    }
    this.pending = this.pending === undefined ? value : this.merge(this.pending, value);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.delay);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.running || this.pending === undefined) return;
    const value = this.pending;
    this.pending = undefined;
    this.running = true;
    void this.save(value).catch((error) => {
      if (this.pending !== undefined) this.pending = this.merge(value, this.pending);
      else this.failed = value;
      this.error(error);
    }).finally(() => {
      this.running = false;
      if (this.pending !== undefined && this.timer === undefined) this.flush();
    });
  }
}
