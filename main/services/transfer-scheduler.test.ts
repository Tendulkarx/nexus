import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { on: vi.fn(), getPath: () => "/tmp" } }));
vi.mock("./connection-store.js", () => ({ connectionStore: {} }));
vi.mock("./session-manager.js", () => ({ sessionManager: {} }));
vi.mock("./sign-in.js", () => ({ signInFactoryFor: vi.fn() }));
vi.mock("./transfer-manager.js", () => ({ transferManager: {} }));
vi.mock("./ipc-emitter.js", () => ({ emitToRenderer: vi.fn() }));

import type { ConnectionProfile, TransferSchedule } from "@shared/ipc-contract";
import type { BaseSession } from "./sessions/base-session.js";
import { decodeTransferSchedules, TransferScheduler, type TransferSchedulerDeps } from "./transfer-scheduler.js";

const source = { size: 12, mtime: 20, isDir: false };
const profile = {
  id: "profile",
  name: "server",
  protocol: "sftp",
  host: "host",
  port: 22,
  username: "user",
  jumpHost: null,
} as ConnectionProfile;

function storedSchedule(patch: Partial<TransferSchedule> = {}): TransferSchedule {
  return {
    id: "scheduled-1",
    profileId: "profile",
    direction: "download",
    localPath: "/tmp/download",
    remotePath: "/remote/file",
    origin: {
      profileId: "profile",
      name: "server",
      protocol: "sftp",
      host: "host",
      port: 22,
      username: "user",
      jumpHost: null,
    },
    runAt: 200,
    createdAt: 100,
    status: "scheduled",
    ...patch,
  };
}

function setup(schedules: TransferSchedule[] = []) {
  let now = 100;
  let file = { version: 1 as const, schedules };
  let fireTimer: (() => void) | null = null;
  const timer = { unref: vi.fn() } as unknown as NodeJS.Timeout;
  const session = {
    info: { sessionId: "session", profileId: "profile", protocol: "sftp", host: "host", port: 22, username: "user" },
    stat: vi.fn(async () => source),
  } as unknown as BaseSession;
  const deps: TransferSchedulerDeps = {
    store: {
      load: async () => file,
      save: async (value) => {
        file = value;
      },
    },
    now: () => now,
    getProfile: vi.fn(async () => profile),
    listSessions: () => [],
    getSession: () => session,
    isReusableSession: () => true,
    connect: async () => "session",
    disconnect: vi.fn(async () => {}),
    startTracked: vi.fn(() => ({ transferId: "transfer-1", done: Promise.resolve({ ok: true }) })),
    cancelTransfer: vi.fn(),
    emit: vi.fn(),
    stampLocal: async () => source,
    setTimer: (fn) => {
      fireTimer = fn;
      return timer;
    },
    clearTimer: vi.fn(),
  };
  return {
    scheduler: new TransferScheduler(deps),
    deps,
    timer: () => fireTimer,
    setNow: (value: number) => {
      now = value;
    },
    saved: () => file.schedules,
  };
}

describe("TransferScheduler", () => {
  it("marks overdue schedules missed at startup and never starts them", async () => {
    const { scheduler, deps, setNow } = setup([storedSchedule()]);
    setNow(300);
    await scheduler.init();

    expect(await scheduler.list()).toMatchObject([
      { status: "missed", message: "Nexus was closed at the scheduled time." },
    ]);
    expect(deps.startTracked).not.toHaveBeenCalled();
  });

  it("does not replay a schedule left running by a prior process", async () => {
    const { scheduler, deps } = setup([storedSchedule({ status: "running" })]);
    await scheduler.init();

    expect(await scheduler.list()).toMatchObject([{ status: "failed" }]);
    expect(deps.startTracked).not.toHaveBeenCalled();
  });

  it("refuses a scheduled run if its saved profile now points to a different server", async () => {
    const { scheduler, deps, timer, setNow } = setup([storedSchedule()]);
    vi.mocked(deps.getProfile).mockResolvedValue({ ...profile, host: "other-host" });
    await scheduler.init();
    setNow(200);
    timer()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.startTracked).not.toHaveBeenCalled();
    expect(await scheduler.list()).toMatchObject([
      { status: "failed", message: expect.stringContaining("saved connection changed") },
    ]);
  });

  it("runs a due one-time transfer with strict empty-destination and source checks", async () => {
    const { scheduler, deps, timer, setNow } = setup([storedSchedule()]);
    await scheduler.init();
    setNow(200);
    timer()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.startTracked).toHaveBeenCalledWith("download", "session", "/tmp/download", "/remote/file", {
      strict: true,
      expectedDestination: null,
      expectedSource: source,
    });
    expect(await scheduler.list()).toMatchObject([{ status: "done", transferId: "transfer-1" }]);
    expect(deps.disconnect).toHaveBeenCalledWith("session");
  });

  it("does not reuse a session to a different server after a profile was edited", async () => {
    const { scheduler, deps, timer, setNow } = setup([storedSchedule()]);
    const old = {
      info: {
        sessionId: "old",
        profileId: "profile",
        protocol: "sftp",
        host: "old-host",
        port: 22,
        username: "user",
      },
    } as BaseSession;
    const fresh = deps.getSession("session");
    deps.listSessions = () => [old.info];
    deps.getSession = (id) => (id === "old" ? old : fresh);
    deps.connect = vi.fn(async () => "session");
    await scheduler.init();
    setNow(200);
    timer()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.connect).toHaveBeenCalledOnce();
    expect(deps.startTracked).toHaveBeenCalledWith(
      "download",
      "session",
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(deps.disconnect).not.toHaveBeenCalledWith("old");
  });

  it("reuses a matching live session without disconnecting it", async () => {
    const { scheduler, deps, timer, setNow } = setup([storedSchedule()]);
    deps.listSessions = () => [deps.getSession("session").info];
    deps.connect = vi.fn(async () => "new");
    await scheduler.init();
    setNow(200);
    timer()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.startTracked).toHaveBeenCalledOnce();
    expect(deps.connect).not.toHaveBeenCalled();
    expect(deps.disconnect).not.toHaveBeenCalled();
  });

  it("does not reuse another schedule's unowned temporary session", async () => {
    const { scheduler, deps, timer, setNow } = setup([storedSchedule()]);
    deps.listSessions = () => [deps.getSession("session").info];
    deps.isReusableSession = () => false;
    deps.connect = vi.fn(async () => "new");
    await scheduler.init();
    setNow(200);
    timer()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.connect).toHaveBeenCalledOnce();
    expect(deps.disconnect).toHaveBeenCalledWith("new");
    expect(deps.disconnect).not.toHaveBeenCalledWith("session");
  });

  it("announces and cancels a queued transfer if recording its id fails", async () => {
    const { scheduler, deps, timer, setNow } = setup([storedSchedule()]);
    const save = deps.store.save;
    deps.store.save = async (value) => {
      if (value.schedules.some((schedule) => schedule.transferId)) throw new Error("disk unavailable");
      await save(value);
    };
    await scheduler.init();
    setNow(200);
    timer()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.cancelTransfer).toHaveBeenCalledWith("transfer-1");
    expect(vi.mocked(deps.emit).mock.calls.some(([channel]) => channel === "transfer:queued")).toBe(true);
    expect(await scheduler.list()).toMatchObject([{ status: "failed" }]);
  });

  it("refuses a run if its jump host port or account changed", async () => {
    const original = {
      ...profile,
      jumpHost: { host: "jump", port: 22, username: "alice", authType: "agent" as const },
    };
    for (const jumpHost of [
      { ...original.jumpHost, port: 2222 },
      { ...original.jumpHost, username: "bob" },
    ]) {
      const { scheduler, deps, timer, setNow } = setup([
        storedSchedule({ origin: { ...storedSchedule().origin, jumpHost: "jump:22" }, jumpUsername: "alice" }),
      ]);
      vi.mocked(deps.getProfile).mockResolvedValue({ ...original, jumpHost });
      await scheduler.init();
      setNow(200);
      timer()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(deps.startTracked).not.toHaveBeenCalled();
      expect(await scheduler.list()).toMatchObject([{ status: "failed" }]);
    }
  });

  it("does not run canceled or duplicate schedules when timers fire during an earlier transfer", async () => {
    const { scheduler, deps, timer, setNow } = setup([storedSchedule(), storedSchedule({ id: "second", runAt: 300 })]);
    let finish!: (value: { ok: true }) => void;
    const first = new Promise<{ ok: true }>((resolve) => {
      finish = resolve;
    });
    vi.mocked(deps.startTracked).mockReturnValueOnce({ transferId: "first", done: first });
    await scheduler.init();
    setNow(200);
    const fire = timer();
    fire?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fire?.();
    await scheduler.cancel("second");
    setNow(300);
    fire?.();
    finish({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.startTracked).toHaveBeenCalledTimes(1);
    expect(await scheduler.list()).toMatchObject([{ status: "done" }, { status: "canceled" }]);
  });

  it("starts other due schedules without waiting for a long-running transfer", async () => {
    const { scheduler, deps, timer, setNow } = setup([storedSchedule(), storedSchedule({ id: "second" })]);
    let finish!: (value: { ok: true }) => void;
    const first = new Promise<{ ok: true }>((resolve) => {
      finish = resolve;
    });
    vi.mocked(deps.startTracked).mockReturnValueOnce({ transferId: "first", done: first });
    await scheduler.init();
    setNow(200);
    timer()?.();
    await vi.waitFor(() => expect(deps.startTracked).toHaveBeenCalledTimes(2));
    finish({ ok: true });
    await vi.waitFor(async () => expect((await scheduler.list()).every((item) => item.status === "done")).toBe(true));
  });

  it("cancels a running scheduled transfer and reports the confirmed outcome", async () => {
    const { scheduler, deps, timer, setNow } = setup([storedSchedule()]);
    let finish!: (value: { ok: false; canceled: true; message: string }) => void;
    const done = new Promise<{ ok: false; canceled: true; message: string }>((resolve) => {
      finish = resolve;
    });
    vi.mocked(deps.startTracked).mockReturnValue({ transferId: "transfer-1", done });
    vi.mocked(deps.cancelTransfer).mockImplementation(() =>
      finish({ ok: false, canceled: true, message: "Transfer canceled" }),
    );
    await scheduler.init();
    setNow(200);
    timer()?.();
    await vi.waitFor(() => expect(deps.startTracked).toHaveBeenCalledOnce());
    await scheduler.cancel("scheduled-1");
    expect(deps.cancelTransfer).toHaveBeenCalledWith("transfer-1");
    await vi.waitFor(async () => expect(await scheduler.list()).toMatchObject([{ status: "canceled" }]));
  });

  it("reports cancellation initiated through the regular transfer queue", async () => {
    const { scheduler, deps, timer, setNow } = setup([storedSchedule()]);
    vi.mocked(deps.startTracked).mockReturnValue({
      transferId: "transfer-1",
      done: Promise.resolve({ ok: false, canceled: true, message: "Transfer canceled" }),
    });
    await scheduler.init();
    setNow(200);
    timer()?.();
    await vi.waitFor(async () => expect(await scheduler.list()).toMatchObject([{ status: "canceled" }]));
  });

  it("does not start a transfer canceled while its connection is being opened", async () => {
    const { scheduler, deps, timer, setNow } = setup([storedSchedule()]);
    let connect!: (id: string) => void;
    deps.connect = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          connect = resolve;
        }),
    );
    await scheduler.init();
    setNow(200);
    timer()?.();
    await vi.waitFor(() => expect(deps.connect).toHaveBeenCalledOnce());
    await scheduler.cancel("scheduled-1");
    expect(await scheduler.list()).toMatchObject([{ status: "running", message: "Canceling..." }]);
    connect("session");
    await vi.waitFor(async () => expect(await scheduler.list()).toMatchObject([{ status: "canceled" }]));
    expect(deps.startTracked).not.toHaveBeenCalled();
    expect(deps.disconnect).toHaveBeenCalledWith("session");
  });

  it("reports completion when a cancel request loses the race with a successful transfer", async () => {
    const { scheduler, deps, timer, setNow } = setup([storedSchedule()]);
    let finish!: (value: { ok: true }) => void;
    const done = new Promise<{ ok: true }>((resolve) => {
      finish = resolve;
    });
    vi.mocked(deps.startTracked).mockReturnValue({ transferId: "transfer-1", done });
    vi.mocked(deps.cancelTransfer).mockImplementation(() => finish({ ok: true }));
    await scheduler.init();
    setNow(200);
    timer()?.();
    await vi.waitFor(() => expect(deps.startTracked).toHaveBeenCalledOnce());
    await scheduler.cancel("scheduled-1");
    await vi.waitFor(async () => expect(await scheduler.list()).toMatchObject([{ status: "done" }]));
  });

  it("drops malformed or traversal paths rather than restoring them", () => {
    const valid = storedSchedule();
    const unsafe = storedSchedule({ id: "unsafe", remotePath: "/remote/../outside" });

    expect(decodeTransferSchedules({ version: 1, schedules: [valid, unsafe] })).toEqual([valid]);
  });

  it("captures an upload source stamp and persists no credentials", async () => {
    const { scheduler, saved } = setup();
    const created = await scheduler.create({
      profileId: "profile",
      direction: "upload",
      localPath: "/tmp/source",
      remotePath: "/remote/source",
      runAt: 300,
    });

    expect(created).toMatchObject({ status: "scheduled", expectedSource: source });
    expect(saved()[0]).not.toHaveProperty("secret");
  });

  it("rolls back a failed schedule write, including the store's cached snapshot", async () => {
    const { scheduler, deps } = setup();
    let cached: TransferSchedule[] = [];
    let fail = true;
    deps.store.save = async (value) => {
      cached = value.schedules;
      if (fail) {
        fail = false;
        throw new Error("disk unavailable");
      }
    };
    await expect(
      scheduler.create({
        profileId: "profile",
        direction: "upload",
        localPath: "/tmp/source",
        remotePath: "/remote/source",
        runAt: 300,
      }),
    ).rejects.toThrow("disk unavailable");
    expect(await scheduler.list()).toEqual([]);
    expect(cached).toEqual([]);
  });

  it("rejects a schedule whose saved connection is not a file protocol", async () => {
    const { scheduler, deps } = setup();
    vi.mocked(deps.getProfile).mockResolvedValue({ ...profile, protocol: "rdp" });
    await expect(
      scheduler.create({
        profileId: "profile",
        direction: "upload",
        localPath: "/tmp/source",
        remotePath: "/remote/source",
        runAt: 300,
      }),
    ).rejects.toThrow("Scheduled transfers require a saved SFTP, SSH, FTP, or FTPS connection.");
  });
});
