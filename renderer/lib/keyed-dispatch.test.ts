import { describe, it, expect, vi } from "vitest";

import { createKeyedDispatcher } from "./keyed-dispatch.js";

type Ev = { id: string; n: number };

function fakeSource() {
  const listeners = new Set<(e: Ev) => void>();
  return {
    subscribe: vi.fn((l: (e: Ev) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    }),
    emit: (e: Ev) => listeners.forEach((l) => l(e)),
    get count() {
      return listeners.size;
    },
  };
}

describe("createKeyedDispatcher", () => {
  it("subscribes once and routes each event to its key's handler only", () => {
    const src = fakeSource();
    const d = createKeyedDispatcher<Ev>(src.subscribe, (e) => e.id);
    const a = vi.fn();
    const b = vi.fn();
    d.register("a", a);
    d.register("b", b);
    expect(src.subscribe).toHaveBeenCalledOnce();

    src.emit({ id: "a", n: 1 });
    src.emit({ id: "b", n: 2 });
    expect(a).toHaveBeenCalledWith({ id: "a", n: 1 });
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledWith({ id: "b", n: 2 });
  });

  it("sends unclaimed events to unrouted listeners and unsubscribes when empty", () => {
    const src = fakeSource();
    const d = createKeyedDispatcher<Ev>(src.subscribe, (e) => e.id);
    const stray = vi.fn();
    const offStray = d.onUnrouted(stray);
    const offA = d.register("a", vi.fn());
    src.emit({ id: "zzz", n: 0 });
    src.emit({ id: "a", n: 0 });
    expect(stray).toHaveBeenCalledOnce();

    offA();
    expect(src.count).toBe(1);
    offStray();
    expect(src.count).toBe(0);
  });

  it("a stale unregister doesn't remove a newer handler for the same key", () => {
    const src = fakeSource();
    const d = createKeyedDispatcher<Ev>(src.subscribe, (e) => e.id);
    const off1 = d.register("a", vi.fn());
    const second = vi.fn();
    d.register("a", second);
    off1();
    src.emit({ id: "a", n: 3 });
    expect(second).toHaveBeenCalledOnce();
  });
});
