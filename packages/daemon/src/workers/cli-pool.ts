// One pool per local node. A cooling engine yields the slot to other eligible engines.
export class CliPool {
  private running = 0;
  private readonly queue: Array<{
    engine: string;
    signal: AbortSignal;
    abort: () => void;
    admit: () => void;
  }> = [];
  private readonly cooldown = new Map<string, number>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new Error('CLI concurrency must be a positive integer');
    }
  }

  get activeCount(): number {
    return this.running;
  }

  defer(engine: string, ms: number): void {
    const delay = Number.isFinite(ms) ? Math.max(10_000, ms) : 60_000;
    this.cooldown.set(engine, Math.max(this.cooldown.get(engine) ?? 0, Date.now() + delay));
    this.drain();
  }

  acquire(engine: string, signal: AbortSignal, onQueued?: () => void): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error('Aborted'));
      const abort = () => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) this.queue.splice(index, 1);
        reject(new Error('Aborted'));
        this.drain();
      };
      const entry = { engine, signal, abort, admit: () => {
        this.running++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.running--;
          this.drain();
        });
      } };
      this.queue.push(entry);
      signal.addEventListener('abort', abort, { once: true });
      this.drain();
      if (this.queue.includes(entry)) onQueued?.();
    });
  }

  private drain(): void {
    clearTimeout(this.timer);
    const now = Date.now();
    for (const [engine, until] of this.cooldown) {
      if (until <= now) this.cooldown.delete(engine);
    }
    while (this.running < this.capacity && this.queue.length) {
      const index = this.queue.findIndex(item => !this.cooldown.has(item.engine));
      if (index < 0) {
        const earliest = Math.min(...this.cooldown.values());
        this.timer = setTimeout(() => this.drain(), Math.min(earliest - now, 2 ** 31 - 1));
        this.timer.unref();
        break;
      }
      const [item] = this.queue.splice(index, 1);
      item.signal.removeEventListener('abort', item.abort);
      item.admit();
    }
  }
}
