/** Pause, restore, retry and conflict checks in TransferManager, against an in-memory "server" and "disk". */
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { on: vi.fn(), getPath: () => "/nowhere" }, BrowserWindow: {} }));
vi.mock("./ipc-emitter.js", () => ({ emitToRenderer: vi.fn() }));
vi.mock("./session-manager.js", () => ({ sessionManager: { get: vi.fn() } }));
vi.mock("./activity-log.js", () => ({ activityLog: { record: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("./notification-service.js", () => ({ notify: vi.fn() }));

import { TransferCanceledError, type BaseSession, type BeforeReplace } from "./sessions/base-session.js";
import { TransferJournal, decodeTransfers, encodeTransfers, type TransferFile } from "./transfer-journal.js";
import {
  DISCONNECTED_MESSAGE,
  QUIT_MESSAGE,
  RESTORED_MESSAGE,
  TransferManager,
  type TransferManagerDeps,
} from "./transfer-manager.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { SessionInfo, TransferFileStamp, TransferItem } from "@shared/ipc-contract";

type Files = Map<string, TransferFileStamp>;
const stamp = (size: number, mtime = 1000): TransferFileStamp => ({ size, mtime, isDir: false });
const settle = () => new Promise((r) => setTimeout(r, 0));
const testResumeToken = ["00000000", "0000", "4000", "8000", "000000000000"].join("-");

/** transfers.json, surviving "restarts". Goes through JSON like the real one. */
function disk() {
  let raw = JSON.stringify({ version: 1, origins: [], transfers: [] });
  return {
    store: {
      load: async () => JSON.parse(raw) as TransferFile,
      save: async (file: TransferFile) => void (raw = JSON.stringify(file)),
    },
    text: () => raw,
  };
}

interface Running {
  target: string;
  finish: () => void;
  fail: (message: string) => void;
}

function world(saved = disk()) {
  const local: Files = new Map([["/l", { size: 0, mtime: 1, isDir: true }]]);
  const remote: Files = new Map();
  const sessions = new Map<string, BaseSession>();
  const running: Running[] = [];
  let statFails: string | null = null;

  const copy =
    (from: Files, source: string, to: Files, target: string) =>
    async (signal: AbortSignal, beforeReplace?: BeforeReplace) => {
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new TransferCanceledError()), { once: true });
        running.push({ target, finish: resolve, fail: (message) => reject(new Error(message)) });
      });
      await beforeReplace?.();
      to.set(target, { ...from.get(source)!, mtime: 9999 });
    };

  function connect(sessionId: string, info: Partial<SessionInfo> = {}) {
    sessions.set(sessionId, {
      info: {
        sessionId,
        profileId: "p",
        name: "web",
        protocol: "sftp",
        host: "web-1",
        port: 22,
        username: "u",
        ...info,
      },
      list: async () => ({ path: "/r", entries: [...remote.keys()].map((p) => ({ name: p.slice(3) })) }),
      stat: async (p: string) => {
        if (statFails) throw new Error(statFails);
        return remote.get(p) ?? null;
      },
      upload: (l: string, r: string, _p: unknown, signal: AbortSignal, guard?: BeforeReplace) =>
        copy(local, l, remote, r)(signal, guard),
      download: (r: string, l: string, _p: unknown, signal: AbortSignal, guard?: BeforeReplace) =>
        copy(remote, r, local, l)(signal, guard),
    } as unknown as BaseSession);
  }
  connect("s1");

  const events: { channel: string; payload: Record<string, unknown> }[] = [];
  const deps: TransferManagerDeps = {
    getSession: (id) => {
      const session = sessions.get(id);
      if (!session) throw new Error(`No active session: ${id}`);
      return session;
    },
    emit: (channel, payload) => void events.push({ channel, payload: payload as Record<string, unknown> }),
    recordActivity: vi.fn().mockResolvedValue(undefined),
    notify: vi.fn(),
    defer: (fn) => queueMicrotask(fn),
    stampLocal: async (p) => local.get(p) ?? null,
    journal: new TransferJournal(saved.store),
  };
  const manager = new TransferManager(deps);
  const find = async (id: string): Promise<TransferItem | undefined> =>
    (await manager.list()).find((t) => t.transferId === id);
  return {
    manager,
    deps,
    events,
    local,
    remote,
    running,
    sessions,
    connect,
    find,
    saved,
    refuseStat: (message: string | null = "Permission denied") => (statFails = message),
    done: (id: string) => events.some((e) => e.channel === IPC.transfer.done && e.payload.transferId === id),
  };
}

/** An upload to /r/a that failed after starting, over whatever `remote` had. */
async function failedUpload(before?: TransferFileStamp, saved = disk()) {
  const w = world(saved);
  w.local.set("/l/a", stamp(10));
  if (before) w.remote.set("/r/a", before);
  const id = w.manager.start("upload", "s1", "/l/a", "/r/a");
  await settle();
  w.running[0]!.fail("disk full");
  await settle();
  expect(await w.find(id)).toMatchObject({ status: "error", error: "disk full" });
  return { ...w, id };
}

describe("pausing and restoring", () => {
  it("pauses a closing session's transfers, running and queued, and leaves other sessions alone", async () => {
    const w = world();
    w.connect("s2");
    const ids = ["a", "b", "c", "d"].map((n) => w.manager.start("upload", "s1", `/l/${n}`, `/r/${n}`));
    const other = w.manager.start("upload", "s2", "/l/z", "/r/z");
    await settle();
    expect(w.running).toHaveLength(4); // three of s1's, one of s2's

    w.manager.pauseForSession("s1");
    await settle();
    for (const id of ids) expect(await w.find(id)).toMatchObject({ status: "paused", error: DISCONNECTED_MESSAGE });
    expect(await w.find(other)).toMatchObject({ status: "active" });
    expect(w.running).toHaveLength(4); // the queued one never started
    expect(ids.some(w.done)).toBe(false);
    expect(w.manager.getActiveSummary().count).toBe(1);
  });

  it("restores unfinished transfers as paused after a restart, and nothing that finished or was cancelled", async () => {
    const saved = disk();
    const before = world(saved);
    before.local.set("/l/run", stamp(10));
    const finished = before.manager.start("upload", "s1", "/l/ok", "/r/ok");
    const cancelled = before.manager.start("upload", "s1", "/l/no", "/r/no");
    const run = before.manager.start("upload", "s1", "/l/run", "/r/run");
    const queued = before.manager.start("upload", "s1", "/l/wait", "/r/wait");
    const { transferId: sync } = before.manager.startTracked("upload", "s1", "/l/s", "/r/s", { persist: false });
    await settle();
    before.running[0]!.finish();
    before.manager.cancel(cancelled);
    await settle();
    before.manager.pauseAll();
    await before.manager.flush();
    expect(before.done(finished)).toBe(true);

    const after = world(saved);
    after.sessions.clear();
    const items = await after.manager.list();
    expect(items.map((t) => [t.transferId, t.status, t.transferred])).toEqual([
      [run, "paused", 0],
      [queued, "paused", 0],
    ]);
    expect(items[0]).toMatchObject({ total: 10, error: QUIT_MESSAGE, origin: { host: "web-1", profileId: "p" } });
    expect(items.some((t) => t.transferId === sync)).toBe(false);
    await settle();
    expect(after.running).toHaveLength(0); // nothing starts by itself
    expect(after.manager.getActiveSummary().count).toBe(0);
  });

  it("restores what was running when the app died without a clean quit", async () => {
    const saved = disk();
    const before = world(saved);
    const id = before.manager.start("upload", "s1", "/l/a", "/r/a");
    await settle();
    await before.manager.flush(); // the periodic write; no pauseAll
    expect(await world(saved).find(id)).toMatchObject({ status: "paused", error: RESTORED_MESSAGE });
  });

  it("stores only paths, stamps and the server, and drops entries that make no sense", async () => {
    const { manager, saved, sessions } = await failedUpload(stamp(5));
    Object.assign(sessions.get("s1")!.info, { secret: "hunter2" });
    manager.start("upload", "s1", "/l/b", "/r/b");
    await settle();
    await manager.flush();
    expect(saved.text()).not.toContain("hunter2");
    const file = JSON.parse(saved.text()) as TransferFile;
    expect(file.origins).toHaveLength(1);
    expect(Object.keys(file.origins[0]!).sort()).toEqual([
      "host",
      "jumpHost",
      "name",
      "port",
      "profileId",
      "protocol",
      "username",
    ]);

    const good = file.transfers[0]!;
    const bad = [
      { ...good, id: "1", localPath: "relative" },
      { ...good, id: "2", localPath: "/l/../../etc/x" },
      { ...good, id: "3", direction: "sideways" },
      { ...good }, // same id again
      null,
    ];
    expect(decodeTransfers({ ...file, transfers: [good, ...bad] })).toHaveLength(1);
    expect(decodeTransfers("nonsense")).toEqual([]);
    expect(encodeTransfers(decodeTransfers(file))).toEqual(file);
  });

  it("preserves a partial token and its full review path when a new source was approved", async () => {
    const saved = disk();
    const first = await failedUpload(stamp(5), saved);
    await first.manager.flush();
    const file = JSON.parse(saved.text()) as TransferFile;
    const token = testResumeToken;
    const message = `Partial needs review (local): /${"long-segment/".repeat(40)}file\nInspect it.`;
    file.transfers[0]!.resumeToken = token;
    file.transfers[0]!.resumeStagedPath = "/prior/target/.partial";
    file.transfers[0]!.message = message;
    delete file.transfers[0]!.resumeFingerprint;
    const decoded = decodeTransfers(file);
    expect(decoded[0]).toMatchObject({ resumeToken: token, resumeStagedPath: "/prior/target/.partial", message });
    expect(encodeTransfers(decoded).transfers[0]?.message).toBe(message);
  });
});

describe("retrying", () => {
  it("runs again on another session to the same server once restored", async () => {
    const saved = disk();
    const first = await failedUpload(undefined, saved);
    await first.manager.flush();

    const w = world(saved);
    w.sessions.clear();
    w.local.set("/l/a", stamp(10));
    w.connect("new");
    expect(await w.manager.retry([first.id], "new")).toEqual({ failed: [] });
    expect(w.events.find((e) => e.channel === IPC.transfer.updated)?.payload).toMatchObject({
      transferId: first.id,
      sessionId: "new",
      status: "queued",
      transferred: 0,
    });
    await settle();
    w.running[0]!.finish();
    await settle();
    expect(w.done(first.id)).toBe(true);
    expect(w.remote.get("/r/a")?.size).toBe(10);
    await w.manager.flush();
    expect((JSON.parse(saved.text()) as TransferFile).transfers).toEqual([]);
  });

  it("refuses a session to a different server", async () => {
    const w = await failedUpload();
    w.connect("elsewhere", { host: "web-2" });
    const { failed } = await w.manager.retry([w.id], "elsewhere");
    expect(failed[0]!.message).toContain("u@web-1");
    expect(await w.find(w.id)).toMatchObject({ status: "error" });
    expect(w.running).toHaveLength(1);
  });

  it("goes ahead when the destination is as it was, and a second click does nothing", async () => {
    const w = await failedUpload(stamp(5));
    await Promise.all([w.manager.retry([w.id], "s1"), w.manager.retry([w.id], "s1")]);
    await settle();
    expect(w.running).toHaveLength(2);
    w.running[1]!.finish();
    await settle();
    expect(w.done(w.id)).toBe(true);
  });

  it("keeps the session's queue limit", async () => {
    const w = world();
    w.connect("s1", { protocol: "ftp" });
    const ids = ["a", "b"].map((n) => {
      w.local.set(`/l/${n}`, stamp(1));
      return w.manager.start("upload", "s1", `/l/${n}`, `/r/${n}`);
    });
    await settle();
    w.manager.pauseForSession("s1");
    await settle();
    w.running.length = 0;
    await w.manager.retry(ids, "s1");
    await settle();
    expect(w.running).toHaveLength(1);
  });

  it("fails clearly when the source has gone", async () => {
    const w = await failedUpload();
    w.local.delete("/l/a");
    await w.manager.retry([w.id], "s1");
    await settle();
    expect(await w.find(w.id)).toMatchObject({ status: "error", error: "The source no longer exists: /l/a" });
  });

  it("can cancel a retry, and dismiss it for good", async () => {
    const w = await failedUpload();
    await w.manager.dismiss([w.id]);
    expect(await w.find(w.id)).toBeUndefined();
    expect((await w.manager.retry([w.id], "s1")).failed).toHaveLength(1);

    const again = await failedUpload(stamp(5));
    await again.manager.retry([again.id], "s1");
    await settle();
    again.manager.cancel(again.id);
    await settle();
    expect(await again.find(again.id)).toMatchObject({ status: "canceled" });
    expect(again.remote.get("/r/a")).toEqual(stamp(5));
    expect(again.done(again.id)).toBe(false);
  });

  it("cancels while the destination is still being checked", async () => {
    const w = await failedUpload();
    w.sessions.get("s1")!.stat = () => new Promise(() => {}); // a server that never answers
    await w.manager.retry([w.id], "s1");
    await settle();
    w.manager.cancel(w.id);
    await settle();
    expect(await w.find(w.id)).toMatchObject({ status: "canceled" });
  });

  it("calls a dropped connection paused, not failed", async () => {
    const w = world();
    const id = w.manager.start("upload", "s1", "/l/a", "/r/a");
    await settle();
    w.running[0]!.fail("read ECONNRESET");
    await settle();
    expect(await w.find(id)).toMatchObject({ status: "paused" });
  });
});

describe("conflicts on retry", () => {
  const conflictOf = async (w: Awaited<ReturnType<typeof failedUpload>>) => (await w.find(w.id))?.conflict;

  it("stops instead of replacing a destination that changed, then replaces it once told to", async () => {
    const w = await failedUpload(stamp(5));
    w.remote.set("/r/a", stamp(7, 2000));
    await w.manager.retry([w.id], "s1");
    await settle();
    expect(await w.find(w.id)).toMatchObject({
      status: "conflict",
      conflict: { reason: "destination-changed", destination: stamp(7, 2000), source: stamp(10) },
    });
    expect(w.running).toHaveLength(1);
    // Retrying without an answer asks again.
    await w.manager.retry([w.id], "s1");
    await settle();
    expect(await conflictOf(w)).toMatchObject({ reason: "destination-changed" });

    await w.manager.retry([w.id], "s1", "replace");
    await settle();
    w.running[1]!.finish();
    await settle();
    expect(w.done(w.id)).toBe(true);
    expect(w.remote.get("/r/a")?.size).toBe(10);
  });

  it("'Replace' covers only the version that was shown", async () => {
    const w = await failedUpload(stamp(5));
    w.remote.set("/r/a", stamp(7, 2000));
    await w.manager.retry([w.id], "s1");
    await settle();
    w.remote.set("/r/a", stamp(8, 3000));
    await w.manager.retry([w.id], "s1", "replace");
    await settle();
    expect(await conflictOf(w)).toMatchObject({ reason: "destination-changed", destination: stamp(8, 3000) });
    expect(w.remote.get("/r/a")).toEqual(stamp(8, 3000));
  });

  it("notices a change made while the retry was copying", async () => {
    const w = await failedUpload(stamp(5));
    await w.manager.retry([w.id], "s1");
    await settle();
    w.remote.set("/r/a", stamp(6, 4000));
    w.running[1]!.finish();
    await settle();
    expect(await conflictOf(w)).toMatchObject({ reason: "destination-changed" });
    expect(w.remote.get("/r/a")).toEqual(stamp(6, 4000));
    expect(w.done(w.id)).toBe(false);
  });

  it("still knows the destination after a restart, including one that finished unrecorded", async () => {
    const saved = disk();
    const before = await failedUpload(undefined, saved);
    await before.manager.flush();
    const w = world(saved);
    w.local.set("/l/a", stamp(10));
    w.remote.set("/r/a", stamp(10, 5000)); // appeared since
    await w.manager.retry([before.id], "s1");
    await settle();
    expect(await w.find(before.id)).toMatchObject({ status: "conflict", conflict: { reason: "destination-exists" } });
  });

  it("asks about an existing destination when the transfer never got to look at it", async () => {
    const w = world();
    w.connect("s1", { protocol: "ftp" });
    w.manager.start("upload", "s1", "/l/first", "/r/first");
    const id = w.manager.start("upload", "s1", "/l/a", "/r/a");
    w.local.set("/l/a", stamp(1));
    w.remote.set("/r/a", stamp(5));
    await settle();
    w.manager.pauseForSession("s1");
    await settle();
    await w.manager.retry([id], "s1");
    await settle();
    expect(await w.find(id)).toMatchObject({ status: "conflict", conflict: { reason: "destination-exists" } });
  });

  it("asks when the server won't say, and an answer covers one attempt", async () => {
    const w = await failedUpload(stamp(5));
    w.refuseStat();
    await w.manager.retry([w.id], "s1");
    await settle();
    expect(await conflictOf(w)).toMatchObject({ reason: "destination-unverified" });
    await w.manager.retry([w.id], "s1", "replace");
    await settle();
    expect(w.running).toHaveLength(2);
    w.running[1]!.fail("disk full");
    await settle();
    await w.manager.retry([w.id], "s1");
    await settle();
    expect(await conflictOf(w)).toMatchObject({ reason: "destination-unverified" });
  });

  it("treats a same-sized file without a time as unverified, not unchanged", async () => {
    const w = await failedUpload(stamp(5, 0));
    await w.manager.retry([w.id], "s1");
    await settle();
    expect(await conflictOf(w)).toMatchObject({ reason: "destination-unverified" });
    await w.manager.retry([w.id], "s1", "replace");
    await settle();
    expect(w.running).toHaveLength(2);
  });

  it("asks when the source changed, then copies the new version", async () => {
    const w = await failedUpload();
    w.local.set("/l/a", stamp(11, 2000));
    await w.manager.retry([w.id], "s1");
    await settle();
    expect(await conflictOf(w)).toMatchObject({ reason: "source-changed", source: stamp(11, 2000) });
    await w.manager.retry([w.id], "s1", "replace");
    await settle();
    expect(w.running).toHaveLength(2);
  });

  it("Keep Both picks a free name and leaves the other file alone", async () => {
    const w = await failedUpload(stamp(5));
    w.remote.set("/r/a", stamp(7, 2000));
    w.remote.set("/r/a (2)", stamp(1));
    await w.manager.retry([w.id], "s1");
    await settle();
    await w.manager.retry([w.id], "s1", "keepBoth");
    await settle();
    w.running[1]!.finish();
    await settle();
    expect(w.running[1]!.target).toBe("/r/a (3)");
    expect(w.done(w.id)).toBe(true);
    expect(w.remote.get("/r/a")).toEqual(stamp(7, 2000));
  });

  it.each([undefined, null])("asks on a first attempt when the server won't say (expected: %s)", async (expected) => {
    const w = world();
    w.local.set("/l/a", stamp(10));
    w.remote.set("/r/a", stamp(5));
    w.refuseStat();
    const id = w.manager.start("upload", "s1", "/l/a", "/r/a", { expectedDestination: expected });
    await settle();
    expect(w.running).toHaveLength(0);
    expect(await w.find(id)).toMatchObject({
      status: "conflict",
      conflict: { reason: "destination-unverified", destination: null },
    });
    await w.manager.retry([id], "s1", "replace");
    await settle();
    w.running[0]!.finish();
    await settle();
    expect(w.done(id)).toBe(true);
  });

  it("asks when the server stops saying during a first attempt's copy", async () => {
    const w = world();
    w.local.set("/l/a", stamp(10));
    const id = w.manager.start("upload", "s1", "/l/a", "/r/a", { expectedDestination: null });
    await settle();
    w.refuseStat();
    w.running[0]!.finish();
    await settle();
    expect(await w.find(id)).toMatchObject({ status: "conflict", conflict: { reason: "destination-unverified" } });
    expect(w.remote.has("/r/a")).toBe(false);
  });

  it.each<["upload" | "download", TransferFileStamp | undefined, string]>([
    ["upload", undefined, "destination-exists"],
    ["download", undefined, "destination-exists"],
    ["upload", stamp(5), "destination-changed"],
  ])("rechecks a first %s nobody recorded a destination for (before: %o)", async (direction, before, reason) => {
    const w = world();
    const [from, to, target] = direction === "upload" ? [w.local, w.remote, "/r/a"] : [w.remote, w.local, "/l/a"];
    from.set(direction === "upload" ? "/l/a" : "/r/a", stamp(10));
    if (before) to.set(target, before);
    // As folder transfers queue their files.
    const { transferId, done } = w.manager.startTracked(direction, "s1", "/l/a", "/r/a", { silent: true });
    await settle();
    to.set(target, stamp(77, 7));
    w.running[0]!.finish();
    expect(await done).toMatchObject({ ok: false, conflict: reason });
    expect(to.get(target)).toEqual(stamp(77, 7));
    expect(await w.find(transferId)).toMatchObject({ status: "conflict" });
  });

  it("still replaces an existing destination that stayed as it was", async () => {
    const w = world();
    w.local.set("/l/a", stamp(10));
    w.remote.set("/r/a", stamp(5));
    const { done } = w.manager.startTracked("upload", "s1", "/l/a", "/r/a");
    await settle();
    w.running[0]!.finish();
    expect(await done).toEqual({ ok: true });
  });

  it("pauses, rather than asks, when a first attempt's check finds the connection gone", async () => {
    const w = world();
    w.local.set("/l/a", stamp(10));
    w.refuseStat("Channel closed");
    const id = w.manager.start("upload", "s1", "/l/a", "/r/a");
    await settle();
    expect(await w.find(id)).toMatchObject({ status: "paused" });
  });

  it("stops a first attempt too when the destination isn't what the user was shown", async () => {
    const w = world();
    w.local.set("/l/a", stamp(10));
    w.remote.set("/r/a", stamp(5));
    const id = w.manager.start("upload", "s1", "/l/a", "/r/a", { expectedDestination: null });
    await settle();
    expect(await w.find(id)).toMatchObject({ status: "conflict" });
    const ok = w.manager.start("upload", "s1", "/l/a", "/r/a", { expectedDestination: stamp(5) });
    await settle();
    expect(await w.find(ok)).toMatchObject({ status: "active" });
  });
});

describe("a folder's file, checked against what the plan saw", () => {
  /** Queued behind another FTP upload, so things can change while it waits. */
  async function waiting(planned: TransferFileStamp) {
    const w = world();
    w.connect("s1", { protocol: "ftp" });
    w.local.set("/l/first", stamp(1));
    w.local.set("/l/a", stamp(10));
    w.remote.set("/r/a", planned);
    w.manager.start("upload", "s1", "/l/first", "/r/first");
    const { transferId, done } = w.manager.startTracked("upload", "s1", "/l/a", "/r/a", {
      silent: true,
      expectedDestination: planned,
      expectedSource: stamp(10),
    });
    await settle();
    const proceed = async () => {
      w.running[0]!.finish();
      await settle();
    };
    return { ...w, id: transferId, result: done, proceed };
  }

  it.each<[string, TransferFileStamp, string]>([
    ["changed while it waited", stamp(5, 2000), "destination-changed"],
    ["no longer has a time to compare", stamp(5, 0), "destination-unverified"],
  ])("stops when the destination %s", async (_case, now, reason) => {
    const w = await waiting(stamp(5));
    w.remote.set("/r/a", now);
    await w.proceed();
    expect(await w.result).toMatchObject({ ok: false, conflict: reason });
    expect(w.remote.get("/r/a")).toEqual(now);
    expect(w.running).toHaveLength(1);
  });

  it.each<[string, TransferFileStamp, string]>([
    ["changed", stamp(5, 2000), "destination-changed"],
    ["lost its time", stamp(5, 0), "destination-unverified"],
  ])("stops right before replacing when the destination %s during the copy", async (_case, now, reason) => {
    const w = await waiting(stamp(5));
    await w.proceed();
    w.remote.set("/r/a", now);
    w.running[1]!.finish();
    expect(await w.result).toMatchObject({ ok: false, conflict: reason });
    expect(w.remote.get("/r/a")).toEqual(now);
  });

  it("replaces it when nothing changed", async () => {
    const w = await waiting(stamp(5));
    await w.proceed();
    w.running[1]!.finish();
    expect(await w.result).toEqual({ ok: true });
  });

  it("keeps the plan's stamps across a restart, for a file that never started", async () => {
    const saved = disk();
    const before = world(saved);
    before.sessions.clear();
    const origin = {
      profileId: "p",
      name: "web",
      protocol: "sftp" as const,
      host: "web-1",
      port: 22,
      username: "u",
      jumpHost: null,
    };
    const { transferId } = before.manager.startTracked("upload", "s1", "/l/a", "/r/a", {
      origin,
      expectedDestination: stamp(5),
      expectedSource: stamp(10),
    });
    before.manager.pauseAll();
    await before.manager.flush();

    const w = world(saved);
    w.local.set("/l/a", stamp(10, 2000)); // same size, edited since
    w.remote.set("/r/a", stamp(5));
    await w.manager.retry([transferId], "s1");
    await settle();
    expect((await w.find(transferId))?.conflict).toMatchObject({ reason: "source-changed", source: stamp(10, 2000) });
    w.local.set("/l/a", stamp(10));
    await w.manager.retry([transferId], "s1");
    await settle();
    expect(w.running).toHaveLength(1);
  });
});

describe("a source that changes", () => {
  it("stops an upload picked before the change, and an answer lets the new version through", async () => {
    const w = world();
    w.connect("s1", { protocol: "ftp" });
    w.local.set("/l/a", stamp(10));
    w.manager.start("upload", "s1", "/l/first", "/r/first");
    const id = w.manager.start("upload", "s1", "/l/a", "/r/a");
    await settle();
    w.local.set("/l/a", stamp(10, 2000));
    w.running[0]!.finish();
    await settle();
    expect(await w.find(id)).toMatchObject({ status: "conflict", conflict: { reason: "source-changed" } });
    await w.manager.retry([id], "s1", "replace");
    await settle();
    w.running[1]!.finish();
    await settle();
    expect(w.done(id)).toBe(true);
  });

  it.each([undefined, stamp(5)])(
    "stops an upload changed while it was being sent (destination: %o)",
    async (before) => {
      const w = world();
      w.local.set("/l/a", stamp(10));
      if (before) w.remote.set("/r/a", before);
      const { done } = w.manager.startTracked("upload", "s1", "/l/a", "/r/a");
      await settle();
      w.local.set("/l/a", stamp(10, 2000));
      w.running[0]!.finish();
      expect(await done).toMatchObject({ ok: false, conflict: "source-changed" });
      expect(w.remote.get("/r/a")).toEqual(before);
    },
  );

  it("stops a retry changed while it was being sent", async () => {
    const w = await failedUpload(stamp(5));
    await w.manager.retry([w.id], "s1");
    await settle();
    w.local.set("/l/a", stamp(12, 2000));
    w.running[1]!.finish();
    await settle();
    expect((await w.find(w.id))?.conflict).toMatchObject({ reason: "source-changed", source: stamp(12, 2000) });
    expect(w.remote.get("/r/a")).toEqual(stamp(5));
  });

  it("stops when it can no longer be compared", async () => {
    const w = await failedUpload(stamp(5));
    const { stampLocal } = w.deps;
    w.deps.stampLocal = async (p) => {
      if (p === "/l/a") throw new Error("Permission denied");
      return stampLocal(p);
    };
    await w.manager.retry([w.id], "s1");
    await settle();
    expect(await w.find(w.id)).toMatchObject({ status: "error", error: expect.stringMatching(/source changed/) });
    expect(w.running).toHaveLength(1);
  });

  async function download(before?: TransferFileStamp) {
    const w = world();
    w.remote.set("/r/a", stamp(10));
    if (before) w.local.set("/l/a", before);
    const { done } = w.manager.startTracked("download", "s1", "/l/a", "/r/a");
    await settle();
    return { ...w, result: done };
  }

  it("doesn't let a download replace a file with something else, or with a source that has gone", async () => {
    const changed = await download(stamp(5));
    changed.remote.set("/r/a", stamp(11, 2000));
    changed.running[0]!.finish();
    expect(await changed.result).toMatchObject({ ok: false, conflict: "source-changed" });
    expect(changed.local.get("/l/a")).toEqual(stamp(5));

    const gone = await download(stamp(5));
    gone.remote.delete("/r/a");
    gone.running[0]!.finish();
    expect(await gone.result).toMatchObject({ ok: false, message: "The source no longer exists: /r/a" });
    expect(gone.local.get("/l/a")).toEqual(stamp(5));
  });

  it("still finishes a download into an empty place, even if the log grew or the server went quiet", async () => {
    const w = await download();
    w.remote.set("/r/a", stamp(11, 2000));
    w.refuseStat("Channel closed");
    w.running[0]!.finish();
    expect(await w.result).toEqual({ ok: true });
  });
});
