import { describe, it, expect } from "vitest";

import type { QueueItem } from "@renderer/lib/transfer-store";

import { buildQueueRows, groupStatus, hasClearable } from "./queue-rows.js";

function item(id: string, overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    transferId: id,
    sessionId: "s1",
    direction: "upload",
    name: `${id}.txt`,
    localPath: `/l/${id}.txt`,
    remotePath: `/r/${id}.txt`,
    status: "done",
    transferred: 0,
    total: 0,
    bytesPerSec: 0,
    ...overrides,
  };
}

describe("buildQueueRows", () => {
  it("folds a folder's files into one row named after the folder", () => {
    const rows = buildQueueRows([
      item("a", { groupId: "g", groupName: "site", status: "queued" }),
      item("b"),
      item("c", { groupId: "g", groupName: "site", status: "done" }),
    ]);
    expect(rows.map((r) => r.key)).toEqual(["group:g", "b"]);
    const group = rows[0];
    expect(group.kind === "group" && group.items.map((i) => i.transferId)).toEqual(["a", "c"]);
    expect(group.kind === "group" && group.name).toBe("site");
  });

  it("puts running, then waiting rows first in order added, then finished newest first", () => {
    const rows = buildQueueRows([
      item("old"),
      item("wait1", { status: "queued" }),
      item("run", { status: "active" }),
      item("bad", { status: "error" }),
      item("wait2", { status: "queued" }),
      item("new"),
    ]);
    expect(rows.map((r) => r.key)).toEqual(["run", "wait1", "wait2", "new", "bad", "old"]);
  });

  it("gives a folder the most urgent status of its files", () => {
    expect(groupStatus([item("a"), item("b", { status: "active" })])).toBe("active");
    expect(groupStatus([item("a"), item("b", { status: "error" })])).toBe("error");
    expect(groupStatus([item("a", { status: "canceled" })])).toBe("canceled");
  });

  it("knows when there is something to clear", () => {
    expect(hasClearable([item("a", { status: "error" }), item("b", { status: "active" })])).toBe(false);
    expect(hasClearable([item("a", { status: "canceled" })])).toBe(true);
  });
});
