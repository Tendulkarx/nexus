/** Events that beat main's transfer:list answer to a window that has just opened. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TransferItem } from "@shared/ipc-contract";

type Listener = (payload: unknown) => void;
const on = vi.hoisted(() => ({}) as Record<string, Listener>);
const list = vi.hoisted(() => vi.fn());
vi.mock("@renderer/lib/ipc", () => {
  const listen = (name: string) => (l: Listener) => void (on[name] = l);
  return {
    ipc: {
      transfer: {
        onQueued: listen("queued"),
        onUpdated: listen("updated"),
        onRemoved: listen("removed"),
        onActive: listen("active"),
        onProgress: listen("progress"),
        onDone: listen("done"),
        onError: listen("error"),
        list,
      },
    },
  };
});
// The hooks only read the store here: no component, so take the snapshot straight away.
vi.mock("react", () => ({
  useSyncExternalStore: (subscribe: (l: () => void) => unknown, get: () => unknown) => (subscribe(() => {}), get()),
}));

const item = (id: string, change: Partial<TransferItem> = {}): TransferItem => ({
  transferId: id,
  sessionId: "s1",
  direction: "upload",
  name: id,
  localPath: `/l/${id}`,
  remotePath: `/r/${id}`,
  status: "queued",
  transferred: 0,
  total: 100,
  bytesPerSec: 0,
  ...change,
});
const progress = (transferId: string, transferred: number) => ({ transferId, transferred, total: 100, bytesPerSec: 5 });

let answer: (items: TransferItem[]) => Promise<void>;
let fail: () => Promise<void>;
let transfers: () => TransferItem[];
let finished: string[];

beforeEach(async () => {
  vi.resetModules();
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  list.mockImplementation(
    () =>
      new Promise<TransferItem[]>((resolve, reject) => {
        answer = (items) => (resolve(items), settle());
        fail = () => (reject(new Error("no")), settle());
      }),
  );
  const store = await import("./use-transfers");
  finished = [];
  store.onTransferFinished((t) => finished.push(t.transferId)); // starts listening and asks for the list
  transfers = () => store.useSessionTransfers("s1");
});

describe("events that arrive before the list", () => {
  it("applies completions, failures and progress to the listed transfers", async () => {
    on.active!({ transferId: "a" });
    on.progress!(progress("a", 40));
    on.done!({ transferId: "a" });
    on.active!({ transferId: "b" });
    on.progress!(progress("b", 20));
    on.progress!(progress("b", 60));
    on.progress!(progress("c", 30));
    on.error!({ transferId: "c", message: "Interrupted", status: "paused" });
    await answer([item("a"), item("b"), item("c"), item("d")]);
    expect(transfers()).toMatchObject([
      { transferId: "a", status: "done", transferred: 100 },
      { transferId: "b", status: "active", transferred: 60, bytesPerSec: 5 },
      { transferId: "c", status: "paused", transferred: 30, error: "Interrupted" },
      { transferId: "d", status: "queued" },
    ]);
    expect(finished).toEqual(["a", "c"]);
  });

  it("never moves a transfer back to progress older than the list", async () => {
    on.progress!(progress("a", 10));
    await answer([item("a", { status: "active", transferred: 50 })]);
    expect(transfers()[0]).toMatchObject({ transferred: 50 });
  });

  it("loses no completion however many there are", async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `t${i}`);
    for (const transferId of ids) on.done!({ transferId });
    await answer(ids.map((id) => item(id)));
    expect(transfers().filter((t) => t.status !== "done")).toEqual([]);
    expect(finished).toHaveLength(150);
  });

  it("lists older transfers ahead of one queued meanwhile, which keeps its progress", async () => {
    on.queued!(item("new"));
    on.active!({ transferId: "new" });
    on.queued!(item("newest"));
    await answer([item("old"), item("new")]);
    expect(transfers().map((t) => [t.transferId, t.status])).toEqual([
      ["old", "queued"],
      ["new", "active"],
      ["newest", "queued"],
    ]);
  });

  it("doesn't apply a failure to the retry that followed it", async () => {
    on.error!({ transferId: "a", message: "x" });
    on.updated!(item("a"));
    await answer([item("a", { status: "error" })]);
    expect(transfers()).toMatchObject([{ transferId: "a", status: "queued" }]);
  });

  it("doesn't bring back a removed transfer", async () => {
    on.updated!(item("known", { status: "error" }));
    on.removed!({ transferIds: ["known", "unknown"] });
    await answer([item("known", { status: "error" }), item("unknown", { status: "paused" })]);
    expect(transfers()).toEqual([]);
  });

  it("goes on following transfers when the list can't be had", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    on.done!({ transferId: "a" });
    await fail();
    log.mockRestore();
    on.queued!(item("a"));
    expect(transfers()).toMatchObject([{ transferId: "a", status: "done" }]);
  });
});
