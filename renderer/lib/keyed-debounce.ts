/**
 * Debounces calls per key: `trigger(key, value)` runs `fn(value)` once
 * `delayMs` after the last trigger for that key, so a burst of finished
 * transfers into one folder refreshes its listing once. Other keys run
 * independently.
 */
export interface KeyedDebouncer<T> {
  trigger(key: string, value: T): void;
  /** Runs every pending call now. */
  flush(): void;
  cancel(): void;
}

export function createKeyedDebouncer<T>(delayMs: number, fn: (value: T) => void): KeyedDebouncer<T> {
  const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; value: T }>();

  return {
    trigger(key, value) {
      const existing = pending.get(key);
      if (existing) clearTimeout(existing.timer);
      const timer = setTimeout(() => {
        pending.delete(key);
        fn(value);
      }, delayMs);
      pending.set(key, { timer, value });
    },
    flush() {
      const entries = [...pending.values()];
      pending.clear();
      for (const { timer, value } of entries) {
        clearTimeout(timer);
        fn(value);
      }
    },
    cancel() {
      for (const { timer } of pending.values()) clearTimeout(timer);
      pending.clear();
    },
  };
}
