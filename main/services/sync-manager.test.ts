import { describe, it, expect, vi } from "vitest";

// computeSyncPlan itself is pure, but sync-manager.ts also pulls in
// session-manager.ts (ssh2/basic-ftp/electron) and ipc-emitter.ts
// (electron) for its execute()/plan() methods — mock those import
// boundaries so this file can load without a real Electron runtime.
vi.mock("./ipc-emitter.js", () => ({ emitToRenderer: vi.fn() }));
vi.mock("./session-manager.js", () => ({ sessionManager: { get: vi.fn() } }));
vi.mock("./transfer-manager.js", () => ({ transferManager: { startTracked: vi.fn(), cancel: vi.fn() } }));
vi.mock("./activity-log.js", () => ({ activityLog: { record: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("./notification-service.js", () => ({ notify: vi.fn() }));

import { sessionManager } from "./session-manager.js";
import {
  computeSyncPlan,
  isDiffEligible,
  SyncManager,
  validatePlanEntry,
  type SyncFileEntry,
} from "./sync-manager.js";
import { transferManager } from "./transfer-manager.js";

function file(relPath: string, size: number, mtime: number): SyncFileEntry {
  return { relPath, size, mtime };
}

const at = (size: number, mtime: number) => ({ size, mtime, isDir: false });

describe("computeSyncPlan", () => {
  /** Covered by a test of its own below. */
  const stamps = { local: expect.anything(), remote: expect.anything() };

  it("uploads a file that only exists locally, in upload mode", () => {
    const plan = computeSyncPlan([file("a.txt", 10, 1000)], [], { mode: "upload", deleteOrphans: false });
    expect(plan).toEqual([{ relPath: "a.txt", action: "upload", size: 10, detail: "only on local", canDiff: false, local: expect.anything(), remote: null }]);
  });

  it("downloads a file that only exists remotely, in download mode", () => {
    const plan = computeSyncPlan([], [file("a.txt", 10, 1000)], { mode: "download", deleteOrphans: false });
    expect(plan).toEqual([
      { relPath: "a.txt", action: "download", size: 10, detail: "only on remote", canDiff: false, local: null, remote: expect.anything() },
    ]);
  });

  it("produces no action for a file present and identical on both sides", () => {
    const plan = computeSyncPlan(
      [file("a.txt", 10, 1000)],
      [file("a.txt", 10, 1000)],
      { mode: "two-way", deleteOrphans: false },
    );
    expect(plan).toEqual([]);
  });

  it("tolerates small mtime skew (e.g. 1s FTP resolution) as 'same'", () => {
    const plan = computeSyncPlan(
      [file("a.txt", 10, 1000)],
      [file("a.txt", 10, 1500)],
      { mode: "upload", deleteOrphans: false },
    );
    expect(plan).toEqual([]);
  });

  it("uploads an update when local is newer, in upload mode", () => {
    const plan = computeSyncPlan(
      [file("a.txt", 20, 5000)],
      [file("a.txt", 10, 1000)],
      { mode: "upload", deleteOrphans: false },
    );
    expect(plan).toEqual([
      { relPath: "a.txt", action: "upload", size: 20, detail: "local is newer", canDiff: true, ...stamps },
    ]);
  });

  it("does not touch remote when remote is newer, in upload mode (never rolls remote back)", () => {
    const plan = computeSyncPlan(
      [file("a.txt", 10, 1000)],
      [file("a.txt", 20, 5000)],
      { mode: "upload", deleteOrphans: false },
    );
    expect(plan).toEqual([]);
  });

  it("downloads an update when remote is newer, in download mode", () => {
    const plan = computeSyncPlan(
      [file("a.txt", 10, 1000)],
      [file("a.txt", 20, 5000)],
      { mode: "download", deleteOrphans: false },
    );
    expect(plan).toEqual([
      { relPath: "a.txt", action: "download", size: 20, detail: "remote is newer", canDiff: true, ...stamps },
    ]);
  });

  it("does not touch local when local is newer, in download mode (never rolls local back)", () => {
    const plan = computeSyncPlan(
      [file("a.txt", 20, 5000)],
      [file("a.txt", 10, 1000)],
      { mode: "download", deleteOrphans: false },
    );
    expect(plan).toEqual([]);
  });

  it("leaves only-local/only-remote files alone in upload/download mode unless deleteOrphans is set", () => {
    const uploadPlan = computeSyncPlan([], [file("remote-only.txt", 10, 1000)], {
      mode: "upload",
      deleteOrphans: false,
    });
    expect(uploadPlan).toEqual([]);

    const downloadPlan = computeSyncPlan([file("local-only.txt", 10, 1000)], [], {
      mode: "download",
      deleteOrphans: false,
    });
    expect(downloadPlan).toEqual([]);
  });

  it("deletes the remote-only file in upload mode when deleteOrphans is enabled", () => {
    const plan = computeSyncPlan([], [file("remote-only.txt", 10, 1000)], {
      mode: "upload",
      deleteOrphans: true,
    });
    expect(plan).toEqual([
      { relPath: "remote-only.txt", action: "delete-remote", size: 10, detail: "only on remote", canDiff: false, local: null, remote: expect.anything() },
    ]);
  });

  it("deletes the local-only file in download mode when deleteOrphans is enabled", () => {
    const plan = computeSyncPlan([file("local-only.txt", 10, 1000)], [], {
      mode: "download",
      deleteOrphans: true,
    });
    expect(plan).toEqual([
      { relPath: "local-only.txt", action: "delete-local", size: 10, detail: "only on local", canDiff: false, local: expect.anything(), remote: null },
    ]);
  });

  it("propagates unambiguous only-local/only-remote files in both directions for two-way", () => {
    const plan = computeSyncPlan(
      [file("local-only.txt", 10, 1000)],
      [file("remote-only.txt", 20, 2000)],
      { mode: "two-way", deleteOrphans: false },
    );
    expect(plan).toEqual([
      { relPath: "local-only.txt", action: "upload", size: 10, detail: "only on local", canDiff: false, local: expect.anything(), remote: null },
      { relPath: "remote-only.txt", action: "download", size: 20, detail: "only on remote", canDiff: false, local: null, remote: expect.anything() },
    ]);
  });

  it("flags a both-sides-differ file as a conflict in two-way mode, regardless of which mtime is newer", () => {
    const localNewer = computeSyncPlan(
      [file("a.txt", 20, 5000)],
      [file("a.txt", 10, 1000)],
      { mode: "two-way", deleteOrphans: false },
    );
    expect(localNewer).toEqual([
      { relPath: "a.txt", action: "conflict", size: 20, detail: "changed on both sides", canDiff: true, ...stamps },
    ]);

    const remoteNewer = computeSyncPlan(
      [file("a.txt", 10, 1000)],
      [file("a.txt", 20, 5000)],
      { mode: "two-way", deleteOrphans: false },
    );
    expect(remoteNewer).toEqual([
      { relPath: "a.txt", action: "conflict", size: 10, detail: "changed on both sides", canDiff: true, ...stamps },
    ]);
  });

  it("ignores deleteOrphans entirely in two-way mode — two-way never deletes", () => {
    const plan = computeSyncPlan(
      [file("local-only.txt", 10, 1000)],
      [file("remote-only.txt", 20, 2000)],
      { mode: "two-way", deleteOrphans: true },
    );
    expect(plan.every((entry) => entry.action !== "delete-local" && entry.action !== "delete-remote")).toBe(true);
  });

  it("records how each side looked, for the check before the entry runs", () => {
    const plan = computeSyncPlan(
      [file("both.txt", 20, 5000), file("local.txt", 1, 1000)],
      [file("both.txt", 10, 1000), file("remote.txt", 2, 2000)],
      { mode: "two-way", deleteOrphans: false },
    );
    expect(plan.map(({ relPath, local, remote }) => ({ relPath, local, remote }))).toEqual([
      { relPath: "both.txt", local: at(20, 5000), remote: at(10, 1000) },
      { relPath: "local.txt", local: at(1, 1000), remote: null },
      { relPath: "remote.txt", local: null, remote: at(2, 2000) },
    ]);
  });

  it("sorts the plan by relPath for a stable, predictable preview order", () => {
    const plan = computeSyncPlan(
      [file("z.txt", 1, 1000), file("a.txt", 1, 1000)],
      [],
      { mode: "upload", deleteOrphans: false },
    );
    expect(plan.map((e) => e.relPath)).toEqual(["a.txt", "z.txt"]);
  });

  it("marks a both-sides-differ binary-looking file as not diffable, regardless of size", () => {
    const plan = computeSyncPlan(
      [file("photo.png", 10, 5000)],
      [file("photo.png", 20, 1000)],
      { mode: "two-way", deleteOrphans: false },
    );
    expect(plan).toEqual([
      { relPath: "photo.png", action: "conflict", size: 10, detail: "changed on both sides", canDiff: false, ...stamps },
    ]);
  });

  it("marks a both-sides-differ oversized text file as not diffable", () => {
    const oversized = 256 * 1024 + 1;
    const plan = computeSyncPlan(
      [file("a.txt", oversized, 5000)],
      [file("a.txt", 10, 1000)],
      { mode: "upload", deleteOrphans: false },
    );
    expect(plan).toEqual([
      { relPath: "a.txt", action: "upload", size: oversized, detail: "local is newer", canDiff: false, ...stamps },
    ]);
  });
});

describe("isDiffEligible", () => {
  it("accepts a text file at or under the 256 KB cap", () => {
    expect(isDiffEligible("notes.txt", 256 * 1024)).toBe(true);
    expect(isDiffEligible("src/index.ts", 100)).toBe(true);
  });

  it("rejects a text file over the 256 KB cap", () => {
    expect(isDiffEligible("notes.txt", 256 * 1024 + 1)).toBe(false);
  });

  it("rejects a file that doesn't look like text by name, regardless of size", () => {
    expect(isDiffEligible("photo.png", 10)).toBe(false);
  });
});

describe("validatePlanEntry (plans come back from the renderer)", () => {
  it("accepts a normal entry", () => {
    const entry = {
      relPath: "a/b.txt",
      action: "upload",
      size: 3,
      detail: "x",
      canDiff: false,
      local: at(3, 1),
      remote: null,
    };
    expect(validatePlanEntry(entry)).toEqual(entry);
  });

  it.each(["../x", "a/../../x", "/etc/passwd", "a\\..\\b", "a\0b", ""])("rejects the path %j", (relPath) => {
    expect(() => validatePlanEntry({ relPath, action: "download", size: 1, detail: "", canDiff: false })).toThrow();
  });

  it("rejects an unknown action", () => {
    expect(() => validatePlanEntry({ relPath: "a", action: "format-disk" })).toThrow(/action/);
  });

  it.each([
    ["no record of the sides", { action: "upload" }, /no record/],
    ["an upload with nothing local", { action: "upload", local: null, remote: at(1, 1) }, /doesn't fit/],
    ["a delete whose file has a copy", { action: "delete-local", local: at(1, 1), remote: at(1, 1) }, /doesn't fit/],
    ["a folder", { action: "upload", local: { ...at(1, 1), isDir: true }, remote: null }, /folder/],
    ["an unknown choice", { action: "conflict", local: at(1, 1), remote: at(2, 2), resolution: "both" }, /choice/],
  ])("rejects %s", (_name, fields, message) => {
    expect(() => validatePlanEntry({ relPath: "a", ...fields })).toThrow(message);
  });
});

describe("SyncManager", () => {
  const session = {
    info: { sessionId: "s1", protocol: "sftp" },
    mkdir: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    list: vi.fn(),
  };

  function setupTransfers() {
    const pending: { id: string; resolve: (r: { ok: boolean; canceled?: boolean; message?: string }) => void }[] = [];
    let n = 0;
    vi.mocked(transferManager.startTracked).mockReset().mockImplementation(() => {
      const id = `t${++n}`;
      let resolve!: (r: { ok: boolean; canceled?: boolean; message?: string }) => void;
      const done = new Promise<{ ok: boolean; canceled?: boolean; message?: string }>((r) => (resolve = r));
      pending.push({ id, resolve });
      return { transferId: id, done };
    });
    vi.mocked(transferManager.cancel).mockReset().mockImplementation((id: string) => {
      pending.find((p) => p.id === id)?.resolve({ ok: false, canceled: true, message: "Transfer canceled" });
    });
    vi.mocked(sessionManager.get).mockReturnValue(session as never);
    return pending;
  }

  const entry = (relPath: string, action: "upload" | "delete-remote" = "upload") => ({
    relPath,
    action,
    size: 1,
    detail: "",
    canDiff: false,
    local: action === "upload" ? at(1, 1000) : null,
    remote: action === "upload" ? null : at(1, 1000),
  });

  it("runs at most 3 entries at once and creates each remote folder only once", async () => {
    const pending = setupTransfers();
    session.mkdir.mockClear();
    const manager = new SyncManager();
    const run = manager.execute({
      sessionId: "s1",
      localRoot: "/l",
      remoteRoot: "/r",
      entries: [entry("d/1"), entry("d/2"), entry("d/3"), entry("d/4")],
    });
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    await new Promise((r) => setTimeout(r, 10));
    expect(pending).toHaveLength(3);
    pending[0]!.resolve({ ok: true });
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    for (const p of pending.slice(1)) p.resolve({ ok: true });
    expect(await run).toEqual({ completed: 4, total: 4, failed: [], skipped: [] });
    expect(session.mkdir).toHaveBeenCalledTimes(1);
    expect(session.mkdir).toHaveBeenCalledWith("/r/d");
  });

  it("refuses an entry that would escape the roots, without touching anything", async () => {
    setupTransfers();
    session.delete.mockClear();
    const result = await new SyncManager().execute({
      sessionId: "s1",
      localRoot: "/l",
      remoteRoot: "/r",
      entries: [entry("../../etc/passwd", "delete-remote")],
    });
    expect(result.failed).toHaveLength(1);
    expect(session.delete).not.toHaveBeenCalled();
    expect(transferManager.startTracked).not.toHaveBeenCalled();
  });

  it("sync:cancel stops scheduling and cancels in-flight transfers", async () => {
    const pending = setupTransfers();
    const manager = new SyncManager();
    const run = manager.execute({
      sessionId: "s1",
      localRoot: "/l",
      remoteRoot: "/r",
      syncId: "sync-1",
      entries: [entry("a"), entry("b"), entry("c"), entry("d"), entry("e")],
    });
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    manager.cancel("sync-1");
    const result = await run;
    expect(result.canceled).toBe(true);
    expect(result.completed).toBe(0);
    expect(result.failed).toEqual([]);
    expect(result.skipped.map((s) => s.relPath).sort()).toEqual(["a", "b", "c", "d", "e"]);
    expect(result.skipped.every((s) => s.reason === "stopped")).toBe(true);
    expect(transferManager.cancel).toHaveBeenCalledTimes(3);
    expect(transferManager.startTracked).toHaveBeenCalledTimes(3);
  });

  it("plan() ignores remote entries whose names would escape the sync root", async () => {
    setupTransfers();
    session.list.mockImplementation(async (dir: string) => ({
      path: dir,
      entries:
        dir === "/r"
          ? [
              { name: "../../.ssh/authorized_keys", path: "", isDir: false, size: 1, mtime: 0 },
              { name: "ok.txt", path: "", isDir: false, size: 1, mtime: 0 },
            ]
          : [],
    }));
    const os = await import("os");
    const fsp = await import("fs/promises");
    const pathMod = await import("path");
    const localRoot = await fsp.mkdtemp(pathMod.join(os.tmpdir(), "nexus-sync-"));
    try {
      const plan = await new SyncManager().plan({ sessionId: "s1", localRoot, remoteRoot: "/r", mode: "download", deleteOrphans: false });
      expect(plan.entries.map((e) => e.relPath)).toEqual(["ok.txt"]);
    } finally {
      await fsp.rm(localRoot, { recursive: true, force: true });
    }
  });
});
