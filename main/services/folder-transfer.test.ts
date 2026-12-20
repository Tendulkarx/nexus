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
import type { BaseSession } from "./sessions/base-session.js";
import type { TransferResult } from "./transfer-manager.js";
import { parseCheckConflictsRequest, parseFolderRequest } from "../handlers/transfers.js";

import { IPC } from "../../renderer/shared/ipc-contract.js";
import type { DirListing, FsEntry } from "@shared/ipc-contract";

/** A remote tree as path → entries. */
function fakeRemote(tree: Record<string, Partial<FsEntry>[]>) {
  const mkdirs: string[] = [];
  const session = {
    info: { sessionId: "s1", protocol: "sftp" },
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
  const emitted: { channel: string; payload: unknown }[] = [];
  let n = 0;
  const deps: FolderTransferDeps = {
    getSession: () => session,
    startTracked: (direction, _sessionId, local, remote) => {
      started.push({ direction, local, remote });
      return { transferId: `t${++n}`, done: Promise.resolve<TransferResult>({ ok: true }) };
    },
    emit: (channel, payload) => emitted.push({ channel, payload }),
    recordActivity: vi.fn().mockResolvedValue(undefined),
    notify: vi.fn(),
    mkdirLocal: async (d) => void (await fs.mkdir(d, { recursive: true })),
  };
  return { deps, started, emitted };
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
    });

    expect((await fs.stat(path.join(dest, "sub"))).isDirectory()).toBe(true);
    expect(started.map((s) => s.local)).toEqual([path.join(dest, "a.txt"), path.join(dest, "sub", "b.txt")]);
    expect(result.skipped).toHaveLength(1);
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
    });
    expect(started.map((s) => s.remote)).toEqual(["/srv/p/ok"]);
    expect(result.skipped).toEqual([{ path: "/srv/p/bad", reason: "Permission denied" }]);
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
    expect(parseFolderRequest({ sessionId: "s", localPath: "/l", remotePath: "/r" }, "x")).toEqual({
      sessionId: "s",
      localPath: "/l",
      remotePath: "/r",
    });
    expect(() => parseFolderRequest({ sessionId: "s", localPath: "/l" }, "x")).toThrow(/remotePath/);
  });
});
