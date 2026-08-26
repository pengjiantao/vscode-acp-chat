/**
 * Serializes async tasks so each one finishes before the next starts.
 * Prevents race conditions when multiple callers enqueue work concurrently
 * (e.g. rapid session updates or webview postMessage calls).
 * Provides waitForIdle() so callers can wait until all queued work drains.
 */
export class AsyncSerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private pendingCount = 0;
  private idleResolvers: Array<() => void> = [];
  private disposed = false;

  /**
   * Enqueue an async task. Tasks run one-at-a-time in insertion order; a task's
   * rejection is swallowed so it cannot break the chain. No-ops once disposed.
   */
  enqueue(task: () => Promise<void>): void {
    if (this.disposed) return;
    this.pendingCount++;
    this.tail = this.tail
      .catch(() => undefined)
      .then(async () => {
        try {
          await task();
        } catch (error) {
          console.error("[AsyncSerialQueue] Error:", error);
        }
      })
      .then(() => {
        this.pendingCount--;
        if (this.pendingCount === 0) {
          this.drainResolvers();
        }
      });
  }

  /** Resolve all waitForIdle() waiters by running their stored resolvers. */
  private drainResolvers(): void {
    const resolvers = this.idleResolvers.splice(0);
    for (const r of resolvers) r();
  }

  /**
   * Resolve once all currently-queued work has drained. Returns immediately if
   * already idle, or settles with the tail when disposed.
   */
  waitForIdle(): Promise<void> {
    if (this.pendingCount === 0) return Promise.resolve();
    if (this.disposed) return this.tail.catch(() => undefined);
    return new Promise<void>((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  /** Mark the queue disposed, stop accepting tasks, and release any idle waiters. */
  dispose(): void {
    this.disposed = true;
    this.drainResolvers();
  }
}

/**
 * Combines an item buffer with AsyncSerialQueue. Items pushed via push() are
 * queued and processed one-at-a-time through the provided handler, preserving
 * insertion order. waitForIdle() resolves once the handler has run for every
 * item that was pushed before the call.
 */
export class AsyncSerialProcessor<T> {
  private pending: T[] = [];
  private notifier = new AsyncSerialQueue();
  private disposed = false;

  /** Create a processor that runs `handler` for each pushed item, one at a time, in order. */
  constructor(private handler: (item: T) => Promise<void>) {}

  /**
   * Buffer an item and schedule it for processing. Items are consumed in
   * insertion order; no-ops once disposed.
   */
  push(item: T): void {
    if (this.disposed) return;
    this.pending.push(item);
    this.notifier.enqueue(async () => {
      if (this.disposed || this.pending.length === 0) return;
      await this.handler(this.pending.shift() as T);
    });
  }

  /** Resolve once every item pushed before this call has been processed. */
  waitForIdle(): Promise<void> {
    return this.notifier.waitForIdle();
  }

  /** Stop accepting items, drop the buffer, and dispose the underlying queue. */
  dispose(): void {
    this.disposed = true;
    this.pending = [];
    this.notifier.dispose();
  }
}
