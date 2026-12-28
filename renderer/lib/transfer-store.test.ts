import { describe, it, expect, vi, afterEach } from "vitest";

import type { TransferItem } from "@shared/ipc-contract";

import { createKeyedDebouncer } from "./keyed-debounce.js";
import {
  EMPTY_TRANSFER_STATE,
  countPending,
  listingChangedBy,
  parentDir,
  pruneSession,
  summarizeQueue,
  transfersReducer,
  type TransferAction,
  type TransferState,
} from "./transfer-store.js";

function item(id: string, overrides: Partial<TransferItem> = {}): TransferItem {
  return {
    transferId: id,
    sessionId: "s1",
    direction: "upload",
    name: `${id}.txt`,
    localPath: `/Users/me/${id}.txt`,
    remotePath: `/srv/www/${id}.txt`,
    status: "queued",
    transferred: 0,
    total: 0,
    bytesPerSec: 0,
    ...overrides,
  };
}

const run = (actions: TransferAction[], state: TransferState = EMPTY_TRANSFER_STATE) =>
  actions.reduce(transfersReducer, state);
const get = (state: TransferState, id: string, session = "s1") => state.sessions.get(session)?.get(id);

describe("transfersReducer", () => {
  it("moves a transfer queued → active → done", () => {
    let state = run([{ type: "add", item: item("t1") }]);
    expect(get(state, "t1")?.status).toBe("queued");
    expect(countPending(state.sessions.get("s1"))).toBe(1);

    state = run([{ type: "active", transferId: "t1" }], state);
    expect(get(state, "t1")?.status).toBe("active");

    state = run([{ type: "progress", transferId: "t1", transferred: 50, total: 100, bytesPerSec: 10 }], state);
    expect(get(state, "t1")).toMatchObject({ status: "active", transferred: 50, total: 100 });

    state = run([{ type: "done", transferId: "t1" }], state);
    expect(get(state, "t1")).toMatchObject({ status: "done", transferred: 100, bytesPerSec: 0 });
    expect(countPending(state.sessions.get("s1"))).toBe(0);
  });

  it("returns the same state for unknown ids and no-op updates", () => {
    const state = run([{ type: "add", item: item("t1") }]);
    expect(
      transfersReducer(state, { type: "progress", transferId: "nope", transferred: 1, total: 2, bytesPerSec: 3 }),
    ).toBe(state);
    expect(transfersReducer(state, { type: "done", transferId: "nope" })).toBe(state);
    expect(transfersReducer(state, { type: "clearCompleted", sessionId: "other" })).toBe(state);

    const ticking = run([{ type: "progress", transferId: "t1", transferred: 5, total: 10, bytesPerSec: 1 }], state);
    expect(
      transfersReducer(ticking, { type: "progress", transferId: "t1", transferred: 5, total: 10, bytesPerSec: 1 }),
    ).toBe(ticking);
  });

  it("only copies the session that changed", () => {
    const state = run([
      { type: "add", item: item("a") },
      { type: "add", item: item("b", { sessionId: "s2" }) },
    ]);
    const next = transfersReducer(state, { type: "active", transferId: "a" });
    expect(next.sessions.get("s1")).not.toBe(state.sessions.get("s1"));
    expect(next.sessions.get("s2")).toBe(state.sessions.get("s2"));
  });

  it("ignores progress after a transfer finished, and a duplicate add", () => {
    let state = run([
      { type: "add", item: item("t1") },
      { type: "cancel", transferId: "t1" },
    ]);
    expect(get(state, "t1")?.status).toBe("canceled");
    state = run([{ type: "progress", transferId: "t1", transferred: 9, total: 10, bytesPerSec: 1 }], state);
    expect(get(state, "t1")?.status).toBe("canceled");

    const active = run([
      { type: "add", item: item("t2") },
      { type: "active", transferId: "t2" },
    ]);
    expect(transfersReducer(active, { type: "add", item: item("t2") })).toBe(active);
  });

  it("records errors and keeps them through clearCompleted", () => {
    const state = run([
      { type: "add", item: item("ok") },
      { type: "add", item: item("bad") },
      { type: "add", item: item("running") },
      { type: "done", transferId: "ok" },
      { type: "error", transferId: "bad", message: "Permission denied" },
      { type: "clearCompleted", sessionId: "s1" },
    ]);
    expect([...state.sessions.get("s1")!.keys()]).toEqual(["bad", "running"]);
    expect(get(state, "bad")?.error).toBe("Permission denied");
    expect(state.owners.has("ok")).toBe(false);
  });

  it("prunes the oldest finished items past the cap, never errors or pending ones", () => {
    const items = new Map<string, TransferItem>([
      ["e", item("e", { status: "error" })],
      ["d1", item("d1", { status: "done" })],
      ["q", item("q", { status: "queued" })],
      ["d2", item("d2", { status: "done" })],
      ["c", item("c", { status: "canceled" })],
    ]);
    expect([...pruneSession(items, 3).keys()]).toEqual(["e", "q", "c"]);
    expect(pruneSession(items, 10)).toBe(items);
  });

  it("caps a busy session at 200 and forgets pruned ids", () => {
    let state = EMPTY_TRANSFER_STATE;
    for (let i = 0; i < 250; i++) {
      state = run(
        [
          { type: "add", item: item(`t${i}`) },
          { type: "done", transferId: `t${i}` },
        ],
        state,
      );
    }
    expect(state.sessions.get("s1")!.size).toBe(200);
    expect(state.owners.size).toBe(200);
    expect(get(state, "t0")).toBeUndefined();
    expect(get(state, "t249")?.status).toBe("done");
  });
});

describe("retry and the queue summary", () => {
  it("removes a finished transfer but never a pending one", () => {
    const state = run([
      { type: "add", item: item("bad") },
      { type: "add", item: item("run") },
      { type: "error", transferId: "bad", message: "x" },
    ]);
    const next = transfersReducer(state, { type: "remove", transferIds: ["bad"] });
    expect(get(next, "bad")).toBeUndefined();
    expect(next.owners.has("bad")).toBe(false);
    expect(transfersReducer(state, { type: "remove", transferIds: ["run", "nope"] })).toBe(state);
  });

  it("shows why a transfer stopped, and never counts a stopped one as done", () => {
    const conflict = { reason: "destination-changed" as const, source: null, destination: null };
    const state = run([
      { type: "add", item: item("cut", { total: 100 }) },
      { type: "add", item: item("ask") },
      { type: "progress", transferId: "cut", transferred: 99, total: 100, bytesPerSec: 5 },
      { type: "error", transferId: "cut", message: "Interrupted", status: "paused" },
      { type: "error", transferId: "ask", message: "Changed", status: "conflict", conflict },
      { type: "clearCompleted", sessionId: "s1" },
    ]);
    expect(get(state, "cut")).toMatchObject({ status: "paused", error: "Interrupted", bytesPerSec: 0 });
    expect(get(state, "ask")).toMatchObject({ status: "conflict", conflict });
    expect(summarizeQueue(state.sessions.get("s1")!.values())).toMatchObject({
      done: 0,
      pending: 0,
      paused: 1,
      conflicts: 1,
      transferred: 0,
    });
  });

  it("moves a retried transfer to the session it now runs on, and accepts its events there", () => {
    let state = run([
      { type: "add", item: item("t") },
      { type: "error", transferId: "t", message: "x" },
      { type: "update", item: item("t", { sessionId: "s2" }) },
    ]);
    expect(state.sessions.has("s1")).toBe(false);
    state = run([{ type: "done", transferId: "t" }], state);
    expect(get(state, "t", "s2")?.status).toBe("done");
  });

  it("keeps a tab's transfers with it through a reconnect", () => {
    const state = run([
      { type: "addMany", items: [item("a"), item("b", { sessionId: "s2" })] },
      { type: "addMany", items: [item("a", { status: "active" })] }, // already known
      { type: "moveSession", from: "s1", to: "s2" },
    ]);
    expect([...state.sessions.get("s2")!.keys()]).toEqual(["b", "a"]);
    expect(get(state, "a", "s2")).toMatchObject({ sessionId: "s2", status: "queued" });
    expect(state.owners.get("a")).toBe("s2");
  });

  it("sums progress, speed and time left over the batch", () => {
    const summary = summarizeQueue([
      item("done", { status: "done", total: 100, transferred: 100 }),
      item("run", { status: "active", total: 1000, transferred: 250, bytesPerSec: 50 }),
      item("wait", { status: "queued" }),
      item("bad", { status: "error" }),
    ]);
    expect(summary).toMatchObject({ pending: 2, done: 1, failed: 1, transferred: 350, total: 1100, bytesPerSec: 50 });
    expect(summary.fraction).toBeCloseTo((1 + 0.25) / 3);
    expect(summary.etaSeconds).toBe(15);
    expect(summarizeQueue([]).etaSeconds).toBeNull();
  });
});

describe("listing helpers", () => {
  it("finds the folder a finished transfer changed", () => {
    expect(parentDir("/a/b/c.txt")).toBe("/a/b");
    expect(parentDir("/c.txt")).toBe("/");
    expect(parentDir("/a/b/")).toBe("/a");
    expect(listingChangedBy(item("x"))).toEqual({ side: "remote", sessionId: "s1", dir: "/srv/www" });
    expect(listingChangedBy(item("x", { direction: "download" }))).toEqual({ side: "local", dir: "/Users/me" });
  });
});

describe("createKeyedDebouncer", () => {
  afterEach(() => vi.useRealTimers());

  it("runs once per key after the burst settles", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = createKeyedDebouncer<string>(300, fn);
    d.trigger("/srv", "a");
    vi.advanceTimersByTime(200);
    d.trigger("/srv", "b");
    d.trigger("/home", "c");
    vi.advanceTimersByTime(299);
    expect(fn).not.toHaveBeenCalled(); // "/srv" restarted at 200 ms, "/home" started then
    vi.advanceTimersByTime(1);
    expect(fn.mock.calls.map((c) => c[0]).sort()).toEqual(["b", "c"]);
  });

  it("cancel drops pending calls; flush runs them now", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = createKeyedDebouncer<number>(100, fn);
    d.trigger("a", 1);
    d.cancel();
    vi.advanceTimersByTime(500);
    expect(fn).not.toHaveBeenCalled();
    d.trigger("b", 2);
    d.flush();
    expect(fn).toHaveBeenCalledWith(2);
  });
});
