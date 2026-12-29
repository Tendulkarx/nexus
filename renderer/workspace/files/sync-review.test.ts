import { describe, expect, it } from "vitest";

import type { SyncExecuteResult, SyncPlanEntry, SyncResolution } from "@shared/ipc-contract";
import {
  countDestructive,
  countPlan,
  describeSide,
  leftoverRows,
  resultHeadline,
  reviewedEntries,
  selectedEntries,
} from "./sync-review";

const stamp = { size: 1, mtime: 1000, isDir: false };
const entry = (relPath: string, action: SyncPlanEntry["action"]): SyncPlanEntry => ({
  relPath,
  action,
  size: 1,
  detail: "",
  canDiff: false,
  local: stamp,
  remote: action === "upload" ? null : stamp,
});
const plan = [entry("a", "conflict"), entry("b", "conflict"), entry("__proto__", "conflict"), entry("d", "upload")];
const choices = new Map<string, SyncResolution>([
  ["a", "local"],
  ["b", "remote"],
]);

describe("reviewing a plan", () => {
  it("returns only entries the user selected", () => {
    expect(selectedEntries(plan, new Set(["a", "d"])).map((entry) => entry.relPath)).toEqual(["a", "d"]);
  });

  it("gives each conflict its own choice and skips those without one", () => {
    expect(reviewedEntries(plan, choices).map((e) => e.resolution)).toEqual(["local", "remote", "skip", undefined]);
  });

  it("counts resolved conflicts as actions and the rest as skipped", () => {
    expect(countPlan(plan, choices)).toEqual({ actions: 3, skipped: 1 });
    expect(countPlan(plan, new Map())).toEqual({ actions: 1, skipped: 3 });
    expect(countPlan(plan, new Map([["a", "skip"]]))).toEqual({ actions: 1, skipped: 3 });
  });

  it("requires confirmation for selected deletes and replacements, but not skipped conflicts or new files", () => {
    const entries = [
      entry("remove-local", "delete-local"),
      entry("remove-remote", "delete-remote"),
      { ...entry("replace", "upload"), remote: stamp },
      entry("new", "upload"),
      entry("unresolved", "conflict"),
    ];
    expect(countDestructive(entries, new Map())).toBe(3);
    expect(countDestructive(selectedEntries(entries, new Set(["new", "unresolved"])), new Map())).toBe(0);
    expect(countDestructive(entries, new Map([["unresolved", "remote"]]))).toBe(4);
  });

  it("says when a side has no date", () => {
    expect(describeSide({ size: 2048, mtime: 0, isDir: false })).toBe("2.0 KB, date unknown");
  });
});

describe("what a run left undone", () => {
  const result: SyncExecuteResult = {
    completed: 9,
    total: 10,
    failed: Array.from({ length: 7 }, (_, i) => ({
      relPath: `f${i}`,
      message: i === 0 ? "Changed since the preview" : "EACCES: permission denied",
      ...(i === 0 && { stale: true }),
    })),
    skipped: [
      { relPath: "z", reason: "chosen" },
      { relPath: "y", reason: "stopped" },
    ],
    canceled: true,
  };

  it("lists every failed and skipped file, however many", () => {
    const rows = leftoverRows(result);
    expect(rows.map((r) => r.relPath)).toEqual(["f0", "f1", "f2", "f3", "f4", "f5", "f6", "y", "z"]);
    expect(rows[0]!.status).toBe("changed");
    expect(rows[1]).toMatchObject({ status: "failed", message: "You don't have permission to do that here." });
    expect(rows[7]!.message).toMatch(/stopped/);
    expect(rows[8]!.message).toMatch(/chose to skip/);
  });

  it("doesn't count failures as done", () => {
    expect(resultHeadline(result)).toBe("Sync stopped: 2 of 10 done, 7 failed, 2 skipped");
  });
});
