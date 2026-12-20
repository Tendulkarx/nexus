/**
 * Small concurrency helpers (no dependencies): a FIFO limiter, a mapper with a
 * concurrency cap, and a mutex. Used by local listings, tree walks, sync and
 * the FTP transfer client.
 */

/** Runs at most `limit` tasks at once; extra calls wait in FIFO order. */
export function createLimiter(limit: number): <R>(task: () => Promise<R>) => Promise<R> {
  let running = 0;
  const waiting: (() => void)[] = [];
  const next = () => {
    running--;
    waiting.shift()?.();
  };
  return async <R>(task: () => Promise<R>): Promise<R> => {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
    try {
      return await task();
    } finally {
      next();
    }
  };
}

/** Like Promise.all(items.map(fn)) but with at most `limit` calls in flight. Results keep input order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const i = index++;
      results[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * A FIFO mutex. `run(task, signal)` waits its turn; if `signal` aborts while
 * still waiting, the task never runs and `onAbortWhileWaiting()` is thrown.
 */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async run<R>(task: () => Promise<R>, signal?: AbortSignal, onAbortWhileWaiting?: () => Error): Promise<R> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => (release = resolve));
    try {
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) return reject(onAbortWhileWaiting?.() ?? new Error("Aborted"));
          const onAbort = () => reject(onAbortWhileWaiting?.() ?? new Error("Aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
          void previous.then(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          });
        });
      } else {
        await previous;
      }
      return await task();
    } finally {
      // Releasing only after `previous` settles keeps FIFO order even when this waiter gave up early.
      void previous.then(release);
    }
  }
}
