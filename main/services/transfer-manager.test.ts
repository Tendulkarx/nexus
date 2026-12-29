import { describe, expect, it, vi } from "vitest";

vi.mock("./ipc-emitter.js", () => ({ emitToRenderer: vi.fn() }));
vi.mock("./session-manager.js", () => ({ sessionManager: { get: vi.fn() } }));
vi.mock("./activity-log.js", () => ({ activityLog: { record: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("./notification-service.js", () => ({ notify: vi.fn() }));

import { TransferCanceledError, type BaseSession } from "./sessions/base-session.js";
import { CANCELED_MESSAGE, TransferManager, type TransferManagerDeps } from "./transfer-manager.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { TransferFileStamp } from "@shared/ipc-contract";

interface Pending {
  path: string;
  resolve: () => void;
  reject: (err: Error) => void;
  signal: AbortSignal;
  onProgress: (t: number, total: number) => void;
}

/** A session whose transfers stay pending until the test settles them; abort rejects like a real session. */
function fakeSession(protocol: "sftp" | "ftp" = "sftp") {
  const pending: Pending[] = [];
  const run = (path: string, onProgress: Pending["onProgress"], signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const entry: Pending = { path, resolve, reject, signal, onProgress };
      pending.push(entry);
      signal.addEventListener("abort", () => reject(new TransferCanceledError()), { once: true });
    });
  const session = {
    info: { sessionId: "s1", protocol },
    stat: vi.fn<() => Promise<TransferFileStamp | null>>(async () => null),
    upload: vi.fn((_local: string, remote: string, onProgress: Pending["onProgress"], signal: AbortSignal) =>
      run(remote, onProgress, signal),
    ),
    download: vi.fn((remote: string, _local: string, onProgress: Pending["onProgress"], signal: AbortSignal) =>
      run(remote, onProgress, signal),
    ),
  };
  return { session: session as unknown as BaseSession, raw: session, pending };
}

function setup(protocol: "sftp" | "ftp" = "sftp", sessionGone = false) {
  const fake = fakeSession(protocol);
  const events: { channel: string; payload: Record<string, unknown> }[] = [];
  const deps: TransferManagerDeps = {
    getSession: vi.fn(() => {
      if (sessionGone) throw new Error("No active session: s1");
      return fake.session;
    }),
    emit: (channel, payload) => events.push({ channel, payload: payload as Record<string, unknown> }),
    recordActivity: vi.fn().mockResolvedValue(undefined),
    notify: vi.fn(),
    defer: (fn) => queueMicrotask(fn),
    stampLocal: async () => null,
    journal: { load: async () => [], schedule: vi.fn(), flush: async () => {} },
  };
  const manager = new TransferManager(deps);
  const of = (channel: string) => events.filter((e) => e.channel === channel).map((e) => e.payload.transferId);
  return { manager, fake, events, deps, of };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("TransferManager", () => {
  it("keeps the server a batch gave it when the session is already gone", async () => {
    const { manager } = setup("sftp", true);
    const origin = {
      profileId: null,
      name: "web",
      protocol: "sftp" as const,
      host: "web-1",
      port: 22,
      username: "me",
      jumpHost: null,
    };
    manager.startTracked("upload", "s1", "/l/a", "/r/a", { origin });
    manager.startTracked("upload", "s1", "/l/b", "/r/b");
    expect((await manager.list()).map((t) => t.origin)).toEqual([origin, undefined]);
  });

  it("runs at most 3 transfers per SFTP session, FIFO, emitting transfer:active as each starts", async () => {
    const { manager, fake, of } = setup();
    const ids = [1, 2, 3, 4, 5].map((n) => manager.start("upload", "s1", `/l/${n}`, `/r/${n}`));
    await tick();

    expect(fake.pending.map((p) => p.path)).toEqual(["/r/1", "/r/2", "/r/3"]);
    expect(of(IPC.transfer.active)).toEqual(ids.slice(0, 3));
    expect(manager.getActiveSummary()).toMatchObject({ count: 5, active: 3, queued: 2 });

    fake.pending[1]!.resolve();
    await tick();
    expect(fake.pending.map((p) => p.path)).toEqual(["/r/1", "/r/2", "/r/3", "/r/4"]);
    expect(of(IPC.transfer.done)).toEqual([ids[1]]);
    expect(of(IPC.transfer.active)).toEqual(ids.slice(0, 4));
  });

  it("runs one transfer at a time on an FTP session", async () => {
    const { manager, fake } = setup("ftp");
    manager.start("download", "s1", "/l/a", "/r/a");
    manager.start("download", "s1", "/l/b", "/r/b");
    await tick();
    expect(fake.pending).toHaveLength(1);
    fake.pending[0]!.resolve();
    await tick();
    expect(fake.pending).toHaveLength(2);
  });

  it("cancelling a queued transfer removes it without ever starting it", async () => {
    const { manager, fake, of, deps } = setup("ftp");
    manager.start("upload", "s1", "/l/a", "/r/a");
    const { transferId, done } = manager.startTracked("upload", "s1", "/l/b", "/r/b");
    await tick();

    manager.cancel(transferId);
    expect(await done).toEqual({ ok: false, message: CANCELED_MESSAGE, canceled: true });
    expect(of(IPC.transfer.error)).toEqual([transferId]);

    fake.pending[0]!.resolve();
    await tick();
    expect(fake.raw.upload).toHaveBeenCalledTimes(1);
    expect(of(IPC.transfer.active)).not.toContain(transferId);
    expect(deps.notify).not.toHaveBeenCalledWith("Transfer failed", expect.anything());
  });

  it("cancelling an active transfer aborts it; one error event, no failure notification", async () => {
    const { manager, fake, of, deps } = setup();
    const { transferId, done } = manager.startTracked("download", "s1", "/l/a", "/r/a");
    await tick();
    manager.cancel(transferId);
    expect(fake.pending[0]!.signal.aborted).toBe(true);
    expect(await done).toMatchObject({ ok: false, canceled: true });
    expect(of(IPC.transfer.error)).toEqual([transferId]);
    expect(deps.notify).not.toHaveBeenCalled();
    expect(manager.getActiveSummary().count).toBe(0);
  });

  it("a session that has gone away becomes a transfer:error, not an unhandled rejection", async () => {
    const { manager, events } = setup("sftp", true);
    const { transferId, done } = manager.startTracked("upload", "s1", "/l/a", "/r/a");
    expect(await done).toMatchObject({ ok: false, message: "No active session: s1" });
    expect(events.find((e) => e.channel === IPC.transfer.error)?.payload).toEqual({
      transferId,
      message: "No active session: s1",
    });
    expect(manager.getActiveSummary()).toMatchObject({ count: 0 });
  });

  it("a strict first attempt never replaces a destination that was not verified", async () => {
    const { manager, fake, deps } = setup();
    deps.stampLocal = vi.fn().mockResolvedValue({ size: 3, mtime: 10, isDir: false });
    fake.raw.stat.mockResolvedValue({ size: 4, mtime: 11, isDir: false });
    const { done } = manager.startTracked("upload", "s1", "/l/a", "/r/a", {
      strict: true,
      expectedDestination: null,
    });

    await expect(done).resolves.toMatchObject({ ok: false, stale: true, conflict: "destination-exists" });
    expect(fake.raw.upload).not.toHaveBeenCalled();
  });

  it("reports aggregate progress and notifies change listeners", async () => {
    const { manager, fake } = setup();
    const summaries: number[] = [];
    const off = manager.onChange((s) => summaries.push(s.count));
    manager.start("upload", "s1", "/l/a", "/r/a");
    await tick();
    fake.pending[0]!.onProgress(50, 200);
    expect(manager.getActiveSummary()).toMatchObject({ count: 1, active: 1, progress: 0.25 });
    fake.pending[0]!.resolve();
    await tick();
    expect(summaries.at(-1)).toBe(0);
    off();
  });

  it("pauseAll stops queued and active transfers without calling them cancelled", async () => {
    const { manager } = setup("ftp");
    const a = manager.startTracked("upload", "s1", "/l/a", "/r/a");
    const b = manager.startTracked("upload", "s1", "/l/b", "/r/b");
    await tick();
    manager.pauseAll();
    expect(await a.done).toMatchObject({ ok: false, canceled: false, paused: true });
    expect(await b.done).toMatchObject({ ok: false, canceled: false, paused: true });
  });
});
