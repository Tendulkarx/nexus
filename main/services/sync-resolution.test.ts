/**
 * Folder sync end to end below the UI: SyncManager and the real TransferManager over two real folders, one of them
 * standing in for the server. Covers conflict choices and what happens when a file changes after the preview.
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let tmp = "";

vi.mock("electron", () => ({
  app: { on: vi.fn(), getPath: () => tmp },
  BrowserWindow: {},
  shell: { trashItem: (p: string) => fs.rm(p) }, // local deletes go to the Bin
}));
vi.mock("./ipc-emitter.js", () => ({ emitToRenderer: vi.fn() }));
vi.mock("./session-manager.js", () => ({ sessionManager: { get: vi.fn() } }));
vi.mock("./activity-log.js", () => ({ activityLog: { record: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("./notification-service.js", () => ({ notify: vi.fn() }));
vi.mock("./transfer-journal.js", () => ({
  TransferJournal: class {
    load = async () => [];
    schedule = () => {};
    flush = async () => {};
  },
}));

import { sessionManager } from "./session-manager.js";
import { FTP_DELETE_MESSAGE, STALE_MESSAGE, SyncManager, UNVERIFIED_MESSAGE } from "./sync-manager.js";
import { stampLocal } from "./transfer-checks.js";

import type { BeforeReplace } from "./sessions/base-session.js";
import type { Protocol, SyncMode, SyncPlanEntry, SyncResolution, TransferFileStamp } from "@shared/ipc-contract";

let localRoot = "";
let remoteRoot = "";
/** Runs after the data is copied, before the check that precedes replacing the destination. */
let duringCopy: (() => Promise<void>) | null = null;
let failCopy: string | null = null;
let adjustStat: ((stamp: TransferFileStamp | null) => TransferFileStamp | null) | null = null;
const manager = new SyncManager();

async function copy(from: string, to: string, beforeReplace?: BeforeReplace): Promise<void> {
  const data = await fs.readFile(from);
  if (failCopy) throw new Error(failCopy);
  await duringCopy?.();
  await beforeReplace?.();
  await fs.writeFile(to, data);
}

function connect(protocol: Protocol = "sftp", listedMtime = (mtime: number) => mtime): void {
  vi.mocked(sessionManager.get).mockReturnValue({
    info: { sessionId: "s", protocol, host: "h", port: 1, username: "u", name: "n", profileId: null },
    list: async (dir: string) => ({
      path: dir,
      entries: await Promise.all(
        (await fs.readdir(dir, { withFileTypes: true })).map(async (d) => {
          const st = await fs.lstat(path.join(dir, d.name));
          return {
            name: d.name,
            path: path.join(dir, d.name),
            isDir: d.isDirectory(),
            size: st.size,
            mtime: listedMtime(st.mtimeMs),
            symlink: d.isSymbolicLink(),
          };
        }),
      ),
    }),
    stat: async (p: string) => {
      const stamp = await stampLocal(p);
      return adjustStat ? adjustStat(stamp) : stamp;
    },
    mkdir: (p: string) => fs.mkdir(p, { recursive: true }),
    delete: (p: string) => fs.rm(p),
    upload: (l: string, r: string, _p: unknown, _s: unknown, guard?: BeforeReplace) => copy(l, r, guard),
    download: (r: string, l: string, _p: unknown, _s: unknown, guard?: BeforeReplace) => copy(r, l, guard),
  } as never);
}

/** Writes a file `age` minutes old. */
async function put(root: string, name: string, text: string, age = 0): Promise<void> {
  const file = path.join(root, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
  const when = new Date(Date.UTC(2026, 0, 10, 12) - age * 60_000);
  await fs.utimes(file, when, when);
}
const read = (root: string, name: string) => fs.readFile(path.join(root, name), "utf8").catch(() => null);
const both = async (name: string) => [await read(localRoot, name), await read(remoteRoot, name)];

const preview = async (mode: SyncMode = "two-way", deleteOrphans = false) =>
  (await manager.plan({ sessionId: "s", localRoot, remoteRoot, mode, deleteOrphans })).entries;
const run = (entries: SyncPlanEntry[], choices: Record<string, SyncResolution> = {}) =>
  manager.execute({
    sessionId: "s",
    localRoot,
    remoteRoot,
    entries: entries.map((e) => (choices[e.relPath] ? { ...e, resolution: choices[e.relPath] } : e)),
  });

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-sync-res-"));
  localRoot = path.join(tmp, "local");
  remoteRoot = path.join(tmp, "remote");
  await fs.mkdir(localRoot);
  await fs.mkdir(remoteRoot);
  duringCopy = null;
  failCopy = null;
  adjustStat = null;
  connect();
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

async function conflict(name = "a.txt"): Promise<void> {
  await put(localRoot, name, "local", 5);
  await put(remoteRoot, name, "remote!", 9);
}

describe("choosing per file", () => {
  it("keeps the local copy, the remote copy or neither, file by file", async () => {
    for (const name of ["l.txt", "sub/r.txt", "s.txt", "none.txt"]) await conflict(name);
    await put(localRoot, "new.txt", "new");
    const result = await run(await preview(), { "l.txt": "local", "sub/r.txt": "remote", "s.txt": "skip" });

    expect(await both("l.txt")).toEqual(["local", "local"]);
    expect(await both("sub/r.txt")).toEqual(["remote!", "remote!"]);
    expect(await both("s.txt")).toEqual(["local", "remote!"]);
    expect(await both("none.txt")).toEqual(["local", "remote!"]);
    expect(await both("new.txt")).toEqual(["new", "new"]);
    expect(result).toMatchObject({ completed: 3, total: 3, failed: [] });
    expect(result.skipped.sort((a, b) => a.relPath.localeCompare(b.relPath))).toEqual([
      { relPath: "none.txt", reason: "chosen" },
      { relPath: "s.txt", reason: "chosen" },
    ]);
  });

  it("refuses a chosen path that leaves the folder", async () => {
    await conflict();
    const [entry] = await preview();
    const result = await run([{ ...entry!, relPath: "../a.txt" }], { "../a.txt": "remote" });
    expect(result.failed).toEqual([{ relPath: "../a.txt", message: expect.stringMatching(/unsafe/) }]);
    expect(await fs.readdir(tmp)).toEqual(["local", "remote"]);
  });
});

describe("a file that changed after the preview", () => {
  const stale = [{ relPath: "a.txt", message: STALE_MESSAGE, stale: true }];

  it.each<[SyncResolution, "local" | "remote"]>([
    ["local", "local"],
    ["local", "remote"],
    ["remote", "local"],
    ["remote", "remote"],
  ])("isn't touched: choosing %s when the %s side changed", async (choice, side) => {
    await conflict();
    const plan = await preview();
    await put(side === "local" ? localRoot : remoteRoot, "a.txt", "edited since");
    const before = await both("a.txt");
    expect((await run(plan, { "a.txt": choice })).failed).toEqual(stale);
    expect(await both("a.txt")).toEqual(before);
  });

  it.each(["local", "remote"] as const)("isn't recreated or replaced when the %s side is gone", async (side) => {
    await conflict();
    const plan = await preview();
    await fs.rm(path.join(side === "local" ? localRoot : remoteRoot, "a.txt"));
    const before = await both("a.txt");
    expect((await run(plan, { "a.txt": "local" })).failed).toEqual(stale);
    expect(await both("a.txt")).toEqual(before);
  });

  it.each(["local", "remote"] as const)("is caught when the %s side changes during the copy", async (side) => {
    await conflict();
    const plan = await preview();
    duringCopy = () => put(side === "local" ? localRoot : remoteRoot, "a.txt", "edited meanwhile");
    expect((await run(plan, { "a.txt": "local" })).failed).toEqual(stale);
    expect(await read(remoteRoot, "a.txt")).toBe(side === "local" ? "remote!" : "edited meanwhile");
  });

  it("doesn't stop the other files", async () => {
    await conflict("a.txt");
    await conflict("b.txt");
    const plan = await preview();
    await put(remoteRoot, "a.txt", "edited since");
    const result = await run(plan, { "a.txt": "local", "b.txt": "local" });
    expect(result.failed).toEqual(stale);
    expect(await both("b.txt")).toEqual(["local", "local"]);
  });

  it("isn't overwritten by a plain upload whose name has since been taken", async () => {
    await put(localRoot, "a.txt", "mine");
    const plan = await preview("upload");
    await put(remoteRoot, "a.txt", "theirs");
    expect((await run(plan)).failed).toEqual(stale);
    expect(await read(remoteRoot, "a.txt")).toBe("theirs");
  });

  it.each(["upload", "download"] as const)("isn't deleted by a mirroring %s", async (mode) => {
    const [doomed, other] = mode === "upload" ? [remoteRoot, localRoot] : [localRoot, remoteRoot];
    await put(doomed, "a.txt", "old");
    await put(doomed, "copied.txt", "x");
    await put(doomed, "gone.txt", "x");
    const plan = await preview(mode, true);
    await put(doomed, "a.txt", "edited since");
    await put(other, "copied.txt", "x");
    const result = await run(plan);
    expect(result.failed.map((f) => [f.relPath, f.stale]).sort()).toEqual([
      ["a.txt", true],
      ["copied.txt", true],
    ]);
    expect(await read(doomed, "a.txt")).toBe("edited since");
    expect(await read(doomed, "copied.txt")).toBe("x");
    expect(await read(doomed, "gone.txt")).toBeNull();
  });
});

describe("what the server can and can't tell", () => {
  it("works over FTP, whose listed times differ from the ones it reports per file", async () => {
    connect("ftp", (mtime) => mtime - 3_600_000);
    await conflict();
    const result = await run(await preview(), { "a.txt": "remote" });
    expect(result.failed).toEqual([]);
    expect(await both("a.txt")).toEqual(["remote!", "remote!"]);
  });

  /** Edits a.txt on the server, keeping its size, between the listing and the look at the file itself. */
  function editedAfterListing(age: number): void {
    let edited = false;
    const session = sessionManager.get("s");
    const { stat } = session;
    session.stat = async (p) => {
      if (!edited) await put(remoteRoot, "a.txt", "REMOTE!", age);
      edited = true;
      return stat(p);
    };
  }

  it("decides again when a same-sized FTP file changed after it was listed", async () => {
    connect("ftp");
    await conflict(); // local is 5 minutes old, the server's copy 9: "local is newer"
    editedAfterListing(1);
    expect(await preview("upload")).toEqual([]); // not any more
    expect(await read(remoteRoot, "a.txt")).toBe("REMOTE!");
  });

  it("shows the version it looked up, and rejects one that changed after that at the same size", async () => {
    connect("ftp", () => 0); // LIST gives no usable times
    await conflict();
    editedAfterListing(8);
    const plan = await preview();
    expect(plan[0]!.remote).toEqual(await stampLocal(path.join(remoteRoot, "a.txt")));
    await put(remoteRoot, "a.txt", "remote?", 7);
    expect((await run(plan, { "a.txt": "local" })).failed).toMatchObject([{ message: STALE_MESSAGE }]);
    expect(await read(remoteRoot, "a.txt")).toBe("remote?");
  });

  it("leaves out files that turn out the same once an FTP server gives their times", async () => {
    connect("ftp", () => 0);
    await put(localRoot, "a.txt", "same", 5);
    await put(remoteRoot, "a.txt", "same", 5);
    expect(await preview()).toEqual([]);
  });

  it("rejects a file whose size changed after the listing on a server without times", async () => {
    connect("ftp");
    adjustStat = (stamp) => stamp && { ...stamp, size: stamp.size + 1, mtime: 0 };
    await put(remoteRoot, "a.txt", "remote!");
    expect((await run(await preview())).failed).toMatchObject([{ relPath: "a.txt", stale: true }]);
    expect(await read(localRoot, "a.txt")).toBeNull();
  });

  it("follows a symlink the same way before and after", async () => {
    await conflict();
    await put(remoteRoot, "real.txt", "remote!", 9);
    await fs.rm(path.join(remoteRoot, "a.txt"));
    await fs.symlink("real.txt", path.join(remoteRoot, "a.txt"));
    const plan = (await preview()).filter((e) => e.relPath === "a.txt");
    expect((await run(plan, { "a.txt": "remote" })).failed).toEqual([]);
    expect(await read(localRoot, "a.txt")).toBe("remote!");
  });

  it("does not include a local symlink that leaves the sync folder", async () => {
    const outside = path.join(tmp, "outside.txt");
    await fs.writeFile(outside, "outside");
    await fs.symlink(outside, path.join(localRoot, "linked.txt"));
    expect(await preview("upload")).toEqual([]);
  });

  it.each<SyncResolution>(["local", "remote"])("replaces nothing when it reports no times (choosing %s)", async (choice) => {
    connect("ftp");
    adjustStat = (stamp) => stamp && { ...stamp, mtime: 0 };
    await conflict();
    const result = await run(await preview(), { "a.txt": choice });
    expect(result.failed).toEqual([{ relPath: "a.txt", message: UNVERIFIED_MESSAGE, stale: true }]);
    expect(await both("a.txt")).toEqual(["local", "remote!"]);
  });

  it("neither deletes nor overwrites when the server won't say whether its copy exists", async () => {
    connect("ftp");
    adjustStat = () => {
      throw new Error("The server doesn't say whether /a.txt exists");
    };
    await put(localRoot, "a.txt", "only here");
    for (const [protocol, mode] of [["sftp", "download"], ["ftp", "upload"]] as const) {
      connect(protocol);
      const plan = await preview(mode, true);
      expect(plan.map((e) => e.action)).toEqual([mode === "download" ? "delete-local" : "upload"]);
      expect((await run(plan)).failed).toEqual([{ relPath: "a.txt", message: UNVERIFIED_MESSAGE, stale: true }]);
      expect(await both("a.txt")).toEqual(["only here", null]);
    }
  });

  it.each<Protocol>(["ftp", "ftps"])("deletes nothing here because a %s listing lacks it", async (protocol) => {
    await put(localRoot, "hidden.txt", "only here?");
    await put(remoteRoot, "new.txt", "new");
    const forged = (await preview("download", true)).filter((e) => e.action === "delete-local");
    expect(forged).toHaveLength(1);
    connect(protocol); // even though every check says the server doesn't have it
    const plan = await manager.plan({ sessionId: "s", localRoot, remoteRoot, mode: "download", deleteOrphans: true });
    expect(plan.keptLocal).toBe(1);
    expect(plan.entries.map((e) => [e.relPath, e.action])).toEqual([["new.txt", "download"]]);
    expect((await run(plan.entries)).failed).toEqual([]);
    expect(await read(localRoot, "new.txt")).toBe("new");
    expect((await run(forged)).failed).toEqual([{ relPath: "hidden.txt", message: FTP_DELETE_MESSAGE }]);
    expect(await read(localRoot, "hidden.txt")).toBe("only here?");
  });

  it("still mirrors deletions to an FTP server", async () => {
    connect("ftp");
    await put(remoteRoot, "gone.txt", "x");
    expect((await run(await preview("upload", true))).failed).toEqual([]);
    expect(await read(remoteRoot, "gone.txt")).toBeNull();
  });

  it("still downloads new files when it reports no times", async () => {
    connect("ftp");
    adjustStat = (stamp) => stamp && { ...stamp, mtime: 0 };
    await put(remoteRoot, "a.txt", "remote!");
    expect((await run(await preview())).failed).toEqual([]);
    expect(await read(localRoot, "a.txt")).toBe("remote!");
  });
});

describe("a failed operation", () => {
  it("is reported by file, isn't called stale, and leaves both copies", async () => {
    await conflict();
    await conflict("skipped.txt");
    failCopy = "disk full";
    const result = await run(await preview(), { "a.txt": "local" });
    expect(result).toEqual({
      completed: 1,
      total: 1,
      failed: [{ relPath: "a.txt", message: "disk full" }],
      skipped: [{ relPath: "skipped.txt", reason: "chosen" }],
    });
    expect(await both("a.txt")).toEqual(["local", "remote!"]);
  });
});
