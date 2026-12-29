import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock("./ipc-emitter.js", () => ({ emitToRenderer: vi.fn() }));
vi.mock("./session-manager.js", () => ({ sessionManager: { get: vi.fn() } }));
vi.mock("./activity-log.js", () => ({ activityLog: { record: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("./notification-service.js", () => ({ notify: vi.fn() }));

import { FolderTransferService, walkLocalTree, walkRemoteTree, type FolderTransferDeps } from "./folder-transfer.js";
import { checkLocalConflicts, checkRemoteConflicts, checkTransferConflicts } from "./transfer-conflicts.js";
import { stampLocal } from "./transfer-checks.js";
import type { BaseSession } from "./sessions/base-session.js";
import type { StartOptions, TransferResult } from "./transfer-manager.js";
import {
  parseCheckConflictsRequest,
  parseExpectedDestination,
  parseFolderRequest,
  parseRetryRequest,
  parseTransferScheduleCreateRequest,
} from "../handlers/transfers.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { DirListing, FsEntry } from "@shared/ipc-contract";

/** A remote tree as path → entries. */
function fakeRemote(tree: Record<string, Partial<FsEntry>[]>) {
  const mkdirs: string[] = [];
  const session = {
    info: { sessionId: "s1", profileId: "p1", name: "web", protocol: "sftp", host: "web-1", port: 22, username: "deploy" },
    list: vi.fn(async (dir: string): Promise<DirListing> => {
      const entries = tree[dir];
      if (!entries) throw new Error(`No such folder ${dir}`);
      return {
        path: dir,
        entries: entries.map((e) => ({
          name: e.name!,
          path: path.posix.join(dir, e.name!),
          isDir: e.isDir ?? false,
          size: e.size ?? 1,
          mtime: e.mtime ?? 0,
          symlink: e.symlink ?? false,
        })),
      };
    }),
    stat: vi.fn(async (p: string) => {
      const e = tree[path.posix.dirname(p)]?.find((entry) => entry.name === path.posix.basename(p));
      return e ? { size: e.size ?? 1, mtime: e.mtime ?? 0, isDir: e.isDir ?? false } : null;
    }),
    mkdir: vi.fn(async (p: string) => void mkdirs.push(p)),
  };
  return { session: session as unknown as BaseSession, mkdirs, raw: session };
}

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-folder-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("walkLocalTree", () => {
  it("lists folders and files, follows symlinks only to files inside the folder", async () => {
    const root = path.join(dir, "site");
    await fs.mkdir(path.join(root, "css/deep"), { recursive: true });
    await fs.writeFile(path.join(root, "index.html"), "x");
    await fs.writeFile(path.join(root, "css/deep/a.css"), "yy");
    await fs.writeFile(path.join(dir, "secret.txt"), "s");
    await fs.symlink(path.join(root, "index.html"), path.join(root, "home.html"));
    await fs.symlink(path.join(dir, "secret.txt"), path.join(root, "leak.txt"));
    await fs.symlink(path.join(root, "css"), path.join(root, "css-link"));

    const tree = await walkLocalTree(root);

    expect(tree.dirs).toEqual(["css", "css/deep"]);
    expect(tree.files.map((f) => f.relPath)).toEqual(["css/deep/a.css", "home.html", "index.html"]);
    expect(tree.skipped.map((s) => path.basename(s.path)).sort()).toEqual(["css-link", "leak.txt"]);
  });
});

describe("walkRemoteTree", () => {
  it("skips server-supplied names that would escape, and symlinked folders", async () => {
    const { session } = fakeRemote({
      "/r": [
        { name: "a.txt" },
        { name: "../../etc/passwd" },
        { name: "sub", isDir: true },
        { name: "loop", isDir: true, symlink: true },
        { name: "..", isDir: true },
      ],
      "/r/sub": [{ name: "b.txt", size: 7 }],
    });
    const tree = await walkRemoteTree(session, "/r");
    expect(tree.files).toEqual([
      { relPath: "a.txt", size: 1 },
      { relPath: "sub/b.txt", size: 7 },
    ]);
    expect(tree.dirs).toEqual(["sub"]);
    expect(tree.skipped.map((s) => s.reason)).toEqual([
      "Unsupported file name",
      "Symbolic link to a folder (not followed)",
    ]);
  });

  it("records an unreadable subfolder as skipped instead of failing", async () => {
    const { session } = fakeRemote({ "/r": [{ name: "gone", isDir: true }, { name: "ok.txt" }] });
    const tree = await walkRemoteTree(session, "/r");
    expect(tree.files.map((f) => f.relPath)).toEqual(["ok.txt"]);
    expect(tree.skipped).toHaveLength(1);
  });
});

function serviceDeps(session: BaseSession) {
  const started: { direction: string; local: string; remote: string }[] = [];
  const options: StartOptions[] = [];
  const emitted: { channel: string; payload: unknown }[] = [];
  let n = 0;
  const deps: FolderTransferDeps = {
    getSession: () => session,
    startTracked: (direction, _sessionId, local, remote, opts) => {
      options.push(opts);
      started.push({ direction, local, remote });
      return { transferId: `t${++n}`, done: Promise.resolve<TransferResult>({ ok: true }) };
    },
    emit: (channel, payload) => emitted.push({ channel, payload }),
    recordActivity: vi.fn().mockResolvedValue(undefined),
    notify: vi.fn(),
    mkdirLocal: async (d) => void (await fs.mkdir(d, { recursive: true })),
  };
  return { deps, started, options, emitted };
}

describe("FolderTransferService", () => {
  it("uploadFolder creates remote folders parents-first and queues each file with transfer:queued", async () => {
    const root = path.join(dir, "proj");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.writeFile(path.join(root, "README.md"), "r");
    await fs.writeFile(path.join(root, "src/main.ts"), "m");
    const { session, mkdirs } = fakeRemote({});
    const { deps, started, emitted } = serviceDeps(session);

    const result = await new FolderTransferService(deps).upload({
      sessionId: "s1",
      localPath: root,
      remotePath: "/srv/proj",
      replaceExisting: false,
    });

    expect(mkdirs).toEqual(["/srv/proj", "/srv/proj/src"]);
    expect(started).toEqual([
      { direction: "upload", local: path.join(root, "README.md"), remote: "/srv/proj/README.md" },
      { direction: "upload", local: path.join(root, "src", "main.ts"), remote: "/srv/proj/src/main.ts" },
    ]);
    expect(result.transferIds).toEqual(["t1", "t2"]);
    expect(emitted.filter((e) => e.channel === IPC.transfer.queued)).toHaveLength(2);
    expect(emitted[0]!.payload).toMatchObject({
      transferId: "t1",
      status: "queued",
      direction: "upload",
      name: "README.md",
    });
    // One group, named after the destination folder, on every file.
    expect(emitted[0]!.payload).toMatchObject({ groupId: result.groupId, groupName: "proj" });
    await vi.waitFor(() =>
      expect(deps.notify).toHaveBeenCalledWith("Folder transfer complete", expect.stringContaining("2 file")),
    );
  });

  it("downloadFolder creates local folders and queues downloads inside the chosen folder only", async () => {
    const { session } = fakeRemote({
      "/r": [{ name: "a.txt" }, { name: "sub", isDir: true }, { name: "..\\evil" }],
      "/r/sub": [{ name: "b.txt" }],
    });
    const { deps, started } = serviceDeps(session);
    const dest = path.join(dir, "out");

    const result = await new FolderTransferService(deps).download({
      sessionId: "s1",
      localPath: dest,
      remotePath: "/r",
      replaceExisting: false,
    });

    expect((await fs.stat(path.join(dest, "sub"))).isDirectory()).toBe(true);
    expect(started.map((s) => s.local)).toEqual([path.join(dest, "a.txt"), path.join(dest, "sub", "b.txt")]);
    expect(result.skipped).toHaveLength(1);
  });

  it("says which server each file is for, even when the session closes during the walk", async () => {
    const { session, raw } = fakeRemote({ "/r": [{ name: "a.txt" }] });
    const { deps, options, emitted } = serviceDeps(session);
    let open = true;
    deps.getSession = () => {
      if (!open) throw new Error("No active session: s1");
      return session;
    };
    const { list } = raw;
    raw.list = vi.fn(async (dir: string) => {
      const listing = await list(dir);
      open = false;
      return listing;
    });
    await new FolderTransferService(deps).download({
      sessionId: "s1",
      localPath: path.join(dir, "o"),
      remotePath: "/r",
      replaceExisting: false,
    });
    const origin = {
      profileId: "p1",
      name: "web",
      protocol: "sftp",
      host: "web-1",
      port: 22,
      username: "deploy",
      jumpHost: null,
    };
    expect(options).toMatchObject([{ origin }]);
    expect(emitted.map((e) => e.payload)).toMatchObject([{ sessionId: "s1", origin }]);
  });

  it("skips the files of a folder that couldn't be created", async () => {
    const root = path.join(dir, "p");
    await fs.mkdir(path.join(root, "bad"), { recursive: true });
    await fs.writeFile(path.join(root, "bad/x"), "x");
    await fs.writeFile(path.join(root, "ok"), "o");
    const { session, raw } = fakeRemote({});
    raw.mkdir.mockImplementation(async (p: string) => {
      if (p.endsWith("/bad")) throw new Error("Permission denied");
    });
    const { deps, started } = serviceDeps(session);
    const result = await new FolderTransferService(deps).upload({
      sessionId: "s1",
      localPath: root,
      remotePath: "/srv/p",
      replaceExisting: false,
    });
    expect(started.map((s) => s.remote)).toEqual(["/srv/p/ok"]);
    expect(result.skipped).toEqual([{ path: "/srv/p/bad", reason: "Permission denied" }]);
  });
});

describe("what a folder transfer may replace", () => {
  const expectations = (started: { local: string }[], options: StartOptions[]) =>
    Object.fromEntries(started.map((s, i) => [path.basename(s.local), options[i]!.expectedDestination]));

  async function upload(replaceExisting: boolean, listed: Record<string, Partial<FsEntry>[]>) {
    const root = path.join(dir, "p");
    await fs.mkdir(path.join(root, "sub"), { recursive: true });
    for (const name of ["old", "new", "sub/deep"]) await fs.writeFile(path.join(root, name), "x");
    const { session } = fakeRemote(listed);
    const { deps, started, options } = serviceDeps(session);
    await new FolderTransferService(deps).upload({ sessionId: "s1", localPath: root, remotePath: "/p", replaceExisting });
    for (const [i, s] of started.entries()) expect(options[i]!.expectedSource).toEqual(await stampLocal(s.local));
    return expectations(started, options);
  }
  const seen = { size: 5, mtime: 1000, isDir: false };

  it("covers only the files that were there when it was queued, as they were then", async () => {
    const listed = { "/p": [{ name: "old", ...seen }], "/p/sub": [{ name: "deep", ...seen, size: 6 }] };
    expect(await upload(true, listed)).toEqual({ old: seen, new: null, deep: { ...seen, size: 6 } });
  });

  it("leaves out a file with no time to notice a change by, or that can't be looked at", async () => {
    expect(await upload(true, { "/p": [{ name: "old", ...seen, mtime: 0 }] })).toMatchObject({ old: null });
    const { session, raw } = fakeRemote({ "/p": [{ name: "old", ...seen }] });
    raw.stat.mockRejectedValue(new Error("The server doesn't say"));
    const { deps, started, options } = serviceDeps(session);
    const root = path.join(dir, "p");
    await new FolderTransferService(deps).upload({
      sessionId: "s1",
      localPath: root,
      remotePath: "/p",
      replaceExisting: true,
    });
    expect(expectations(started, options)).toMatchObject({ old: null });
  });

  it("is nothing when the user wasn't asked, or the folder can't be listed", async () => {
    expect(await upload(false, { "/p": [{ name: "old", ...seen }] })).toEqual({ old: null, new: null, deep: null });
    expect(await upload(true, { "/p": [{ name: "old", ...seen }] })).toEqual({ old: seen, new: null, deep: null });
  });

  it("works the same for downloads", async () => {
    const { session } = fakeRemote({ "/r": [{ name: "old" }, { name: "new" }] });
    const { deps, started, options } = serviceDeps(session);
    await fs.writeFile(path.join(dir, "old"), "x");
    const service = new FolderTransferService(deps);
    await service.download({ sessionId: "s1", localPath: dir, remotePath: "/r", replaceExisting: true });
    expect(expectations(started, options)).toEqual({ old: await stampLocal(path.join(dir, "old")), new: null });
  });
});

describe("transfer conflict check", () => {
  it("finds existing remote targets by listing each parent once", async () => {
    const { session, raw } = fakeRemote({
      "/srv": [
        { name: "a.txt", size: 3, mtime: 1000 },
        { name: "docs", isDir: true },
      ],
    });
    const conflicts = await checkRemoteConflicts(session, ["/srv/a.txt", "/srv/new.txt", "/srv/docs", "/missing/x"]);
    expect(conflicts).toEqual([
      { target: "/srv/a.txt", size: 3, mtime: 1000, isDir: false },
      { target: "/srv/docs", size: 1, mtime: 0, isDir: true },
    ]);
    expect(raw.list).toHaveBeenCalledTimes(2);
  });

  it("stats local targets", async () => {
    await fs.writeFile(path.join(dir, "exists.txt"), "abc");
    const conflicts = await checkLocalConflicts([path.join(dir, "exists.txt"), path.join(dir, "nope.txt")]);
    expect(conflicts).toEqual([
      expect.objectContaining({ target: path.join(dir, "exists.txt"), size: 3, isDir: false }),
    ]);
  });

  it("checks the destination side for the direction", async () => {
    const { session } = fakeRemote({ "/srv": [{ name: "a" }] });
    const upload = await checkTransferConflicts(
      { sessionId: "s1", direction: "upload", items: [{ source: "/l/a", target: "/srv/a" }] },
      () => session,
    );
    expect(upload.conflicts).toHaveLength(1);
    const download = await checkTransferConflicts(
      { sessionId: "s1", direction: "download", items: [{ source: "/srv/a", target: path.join(dir, "a") }] },
      () => session,
    );
    expect(download.conflicts).toEqual([]);
  });
});

describe("transfer handler payload parsing", () => {
  it("keeps 'not checked' apart from 'nothing there', and refuses half a stamp", () => {
    expect(parseExpectedDestination(undefined, "x")).toBeUndefined();
    expect(parseExpectedDestination(null, "x")).toBeNull();
    const stamp = { size: 1, mtime: 2, isDir: false };
    expect(parseExpectedDestination(stamp, "x")).toEqual(stamp);
    expect(() => parseExpectedDestination({ size: 1 }, "x")).toThrow(/mtime/);
  });

  it("validates transfer:retry", () => {
    const request = { transferIds: ["a"], sessionId: "s", resolution: "keepBoth" };
    expect(parseRetryRequest(request)).toEqual(request);
    expect(() => parseRetryRequest({ ...request, resolution: "overwrite" })).toThrow(/resolution/);
    expect(() => parseRetryRequest({ ...request, transferIds: [1] })).toThrow(/transferIds/);
  });

  it("validates scheduled transfer requests at the IPC boundary", () => {
    const request = {
      profileId: "profile",
      direction: "upload",
      localPath: "/tmp/file",
      remotePath: "/remote/file",
      runAt: 123,
    };
    expect(parseTransferScheduleCreateRequest(request)).toEqual(request);
    expect(() => parseTransferScheduleCreateRequest({ ...request, direction: "copy" })).toThrow(/direction/);
  });

  it("validates transfer:checkConflicts", () => {
    expect(
      parseCheckConflictsRequest({ sessionId: "s", direction: "upload", items: [{ source: "a", target: "b" }] }),
    ).toEqual({ sessionId: "s", direction: "upload", items: [{ source: "a", target: "b" }] });
    expect(() => parseCheckConflictsRequest({ sessionId: "s", direction: "sideways", items: [] })).toThrow(/direction/);
    expect(() =>
      parseCheckConflictsRequest({ sessionId: "s", direction: "upload", items: [{ source: "a" }] }),
    ).toThrow();
  });

  it("validates folder transfer requests", () => {
    const request = { sessionId: "s", localPath: "/l", remotePath: "/r", replaceExisting: true };
    expect(parseFolderRequest(request, "x")).toEqual(request);
    expect(() => parseFolderRequest({ ...request, replaceExisting: undefined }, "x")).toThrow(/replaceExisting/);
    expect(() => parseFolderRequest({ sessionId: "s", localPath: "/l" }, "x")).toThrow(/remotePath/);
  });
});
