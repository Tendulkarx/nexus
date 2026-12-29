/**
 * Drives a real SshSession against Nexus's own local SFTP server (servers/sftp-server.ts) over
 * 127.0.0.1: uploads, downloads, replacing an existing file, quick-edit saves, and cancelling
 * mid-transfer. That server has no posix-rename extension, so replacing a file exercises the
 * backup-and-swap fallback in sftp-transfer.ts.
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let tmp = "";

vi.mock("electron", () => ({
  app: { getPath: () => tmp, on: vi.fn(), isPackaged: false },
  dialog: { showMessageBox: vi.fn() },
  shell: {},
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
}));
vi.mock("../app-settings-store.js", () => ({
  appSettingsStore: { getPreferences: vi.fn(async () => ({ sessions: { keepaliveSeconds: 0 } })) },
}));
vi.mock("./ssh-connect.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ssh-connect.js")>()),
  verifyHostKey: vi.fn(async () => true),
}));

import { TransferJournal, type TransferFile } from "../transfer-journal.js";
import { TransferManager, type TransferManagerDeps } from "../transfer-manager.js";
import { stampLocal } from "../transfer-checks.js";
import { startSftpServer } from "../servers/sftp-server.js";
import { TransferCanceledError } from "./base-session.js";
import { CANCEL_SETTLE_MS } from "./sftp-transfer.js";
import { SshSession } from "./ssh-session.js";

import type { ConnectionProfile } from "@shared/ipc-contract";
import type { RunningServer } from "../servers/types.js";

const PORT = 41_000 + Math.floor(Math.random() * 10_000);
let root = "";
let local = "";
let server: RunningServer;
let session: SshSession;
let profile: ConnectionProfile;

const noProgress = () => {};
const signal = () => new AbortController().signal;

async function leftovers(dir: string): Promise<string[]> {
  return (await fs.readdir(dir)).filter((name) => name.includes("nexus-part") || name.includes("nexus-backup"));
}

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nexus-sftp-it-")));
  root = path.join(tmp, "share");
  local = path.join(tmp, "local");
  await fs.mkdir(root);
  await fs.mkdir(local);
  server = await startSftpServer({
    config: {
      kind: "sftp",
      port: PORT,
      rootDir: root,
      lan: false,
      allowWrites: true,
      username: "tester",
      password: "s3cret",
    },
    host: "127.0.0.1",
    dataDir: tmp,
    log: () => {},
    onFatal: () => {},
  });
  profile = {
    id: "it",
    name: "it",
    protocol: "sftp",
    host: "127.0.0.1",
    port: PORT,
    username: "tester",
    authType: "password",
  } as ConnectionProfile;
  session = await SshSession.connect("it-session", profile, "s3cret");
}, 20_000);

afterAll(async () => {
  await session?.close();
  await server?.stop();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("SshSession transfers against a real SFTP server", () => {
  it("uploads and downloads byte for byte, leaving no part files", async () => {
    const data = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < data.length; i++) data[i] = (i * 31) % 251;
    await fs.writeFile(path.join(local, "big.bin"), data);

    await session.upload(path.join(local, "big.bin"), "/big.bin", noProgress, signal());
    expect((await fs.readFile(path.join(root, "big.bin"))).equals(data)).toBe(true);
    expect(await leftovers(root)).toEqual([]);

    await session.download("/big.bin", path.join(local, "back.bin"), noProgress, signal());
    expect((await fs.readFile(path.join(local, "back.bin"))).equals(data)).toBe(true);
    expect(await leftovers(local)).toEqual([]);
  });

  it("lists a file with the size and time a stat gives, which folder sync compares", async () => {
    await fs.writeFile(path.join(root, "listed.txt"), "12345");
    await fs.utimes(path.join(root, "listed.txt"), 1_700_000_000.75, 1_700_000_000.75);
    const listed = (await session.list("/")).entries.find((e) => e.name === "listed.txt")!;
    expect(await session.stat("/listed.txt")).toEqual({ size: listed.size, mtime: listed.mtime, isDir: false });
    expect(listed.mtime).toBeGreaterThan(0);
  });

  it("replaces an existing remote file (backup-and-swap path) and saves quick edits", async () => {
    await fs.writeFile(path.join(root, "conf.txt"), "old contents");
    await fs.writeFile(path.join(local, "conf.txt"), "new contents");
    await session.upload(path.join(local, "conf.txt"), "/conf.txt", noProgress, signal());
    expect(await fs.readFile(path.join(root, "conf.txt"), "utf8")).toBe("new contents");

    await fs.writeFile(path.join(local, "edit.txt"), "edited");
    await session.putFile(path.join(local, "edit.txt"), "/conf.txt");
    expect(await fs.readFile(path.join(root, "conf.txt"), "utf8")).toBe("edited");
    expect(await leftovers(root)).toEqual([]);
  });

  it("cancels a download mid-way without killing the session or leaving a part file", async () => {
    await fs.writeFile(path.join(root, "huge.bin"), Buffer.alloc(64 * 1024 * 1024, 1));
    await fs.writeFile(path.join(local, "keep.bin"), "original");
    const controller = new AbortController();
    const done = session.download(
      "/huge.bin",
      path.join(local, "keep.bin"),
      (transferred) => {
        if (transferred > 0) controller.abort();
      },
      controller.signal,
    );
    const started = Date.now();
    await expect(done).rejects.toBeInstanceOf(TransferCanceledError);
    // Well under CANCEL_SETTLE_MS: the server answers the channel close, so no safety timeout.
    expect(Date.now() - started).toBeLessThan(CANCEL_SETTLE_MS / 2);
    expect(await fs.readFile(path.join(local, "keep.bin"), "utf8")).toBe("original");
    expect(await leftovers(local)).toEqual([]);

    const listing = await session.list("/");
    expect(listing.entries.map((e) => e.name)).toContain("huge.bin");
  });

  it("cancels an upload mid-way, keeps the old remote file and the session", async () => {
    await fs.writeFile(path.join(local, "huge-up.bin"), Buffer.alloc(64 * 1024 * 1024, 2));
    await fs.writeFile(path.join(root, "target.bin"), "remote original");
    const controller = new AbortController();
    const done = session.upload(
      path.join(local, "huge-up.bin"),
      "/target.bin",
      (transferred) => {
        if (transferred > 0) controller.abort();
      },
      controller.signal,
    );
    const started = Date.now();
    await expect(done).rejects.toBeInstanceOf(TransferCanceledError);
    expect(Date.now() - started).toBeLessThan(CANCEL_SETTLE_MS / 2);
    expect(await fs.readFile(path.join(root, "target.bin"), "utf8")).toBe("remote original");
    // Removing the temp file is the last step of the cancel and can land a little after the
    // rejection, more so on a busy machine: poll for it rather than waiting a fixed time.
    let left = await leftovers(root);
    for (let i = 0; i < 40 && left.length > 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
      left = await leftovers(root);
    }
    expect(left).toEqual([]);

    await session.upload(path.join(local, "conf.txt"), "/after-cancel.txt", noProgress, signal());
    expect(await fs.readFile(path.join(root, "after-cancel.txt"), "utf8")).toBe("new contents");
  }, 20_000);

  // Root can write anywhere, so there's nothing to refuse.
  it.skipIf(process.getuid?.() === 0)("leaves an existing file alone in a folder that takes no new files", async () => {
    const folder = path.join(root, "locked");
    const file = path.join(folder, "app.conf");
    await fs.mkdir(folder);
    await fs.writeFile(file, "original");
    const { ino, mtimeMs } = await fs.stat(file);
    const src = path.join(local, "app.conf");
    await fs.writeFile(src, "mine");
    await fs.chmod(folder, 0o555);
    try {
      await expect(session.upload(src, "/locked/app.conf", noProgress, signal())).rejects.toThrow(
        /server's copy is unchanged/,
      );
      expect(await fs.readFile(file, "utf8")).toBe("original");
      expect(await fs.stat(file)).toMatchObject({ ino, mtimeMs });
    } finally {
      await fs.chmod(folder, 0o755);
    }
  });

  it("stats files, folders and absences", async () => {
    await fs.writeFile(path.join(root, "stat.txt"), "12345");
    const found = await session.stat("/stat.txt");
    expect(found).toMatchObject({ size: 5, isDir: false });
    expect(Math.abs(found!.mtime - Date.now())).toBeLessThan(60_000);
    expect(await session.stat("/")).toMatchObject({ isDir: true });
    expect(await session.stat("/not-there")).toBeNull();
  });
});

describe("recovering an interrupted transfer over a real connection", () => {
  it("restores and retries a download after restart without exposing the partial file", async () => {
    const data = Buffer.alloc(32 * 1024 * 1024, 4);
    const remotePath = "/recover-download.bin";
    const localPath = path.join(local, "recover-download.bin");
    await fs.writeFile(path.join(root, remotePath.slice(1)), data);
    await fs.writeFile(localPath, "original local file");
    const expectedDestination = await stampLocal(localPath);
    let saved: TransferFile = { version: 1, origins: [], transfers: [] };
    const store = {
      load: async () => structuredClone(saved),
      save: async (file: TransferFile) => void (saved = structuredClone(file)),
    };
    const sessions = new Map<string, SshSession>();
    const deps = (): TransferManagerDeps => ({
      getSession: (id) => {
        const found = sessions.get(id);
        if (!found) throw new Error(`No active session: ${id}`);
        return found;
      },
      emit: () => {},
      recordActivity: async () => {},
      notify: () => {},
      defer: (fn) => setImmediate(fn),
      stampLocal,
      journal: new TransferJournal(store),
    });
    const statusOf = async (manager: TransferManager) => (await manager.list())[0];

    sessions.set("download-before", await SshSession.connect("download-before", profile, "s3cret"));
    const first = new TransferManager(deps());
    const id = first.start("download", "download-before", localPath, remotePath, { expectedDestination });
    await vi.waitFor(async () => expect((await statusOf(first))!.transferred).toBeGreaterThan(0), {
      interval: 1,
      timeout: 10_000,
    });
    first.pauseForSession("download-before");
    await vi.waitFor(async () => expect(await statusOf(first)).toMatchObject({ status: "paused" }), { timeout: 8000 });
    await sessions.get("download-before")!.close();
    sessions.clear();
    await first.flush();

    expect(await fs.readFile(localPath, "utf8")).toBe("original local file");
    const partials = await leftovers(local);
    expect(partials).toHaveLength(1);
    const partialSize = (await fs.stat(path.join(local, partials[0]!))).size;
    expect(partialSize).toBeGreaterThan(0);
    expect(partialSize).toBeLessThan(data.length);
    expect(await fs.readFile(path.join(local, partials[0]!))).toEqual(data.subarray(0, partialSize));

    const second = new TransferManager(deps());
    expect(await statusOf(second)).toMatchObject({ transferId: id, status: "paused" });
    sessions.set("download-after", await SshSession.connect("download-after", profile, "s3cret"));
    try {
      expect(await second.retry([id], "download-after")).toEqual({ failed: [] });
      await vi.waitFor(async () => expect((await statusOf(second))!.transferred).toBeGreaterThan(partialSize), {
        timeout: 10_000,
      });
      await vi.waitFor(async () => expect(await second.list()).toEqual([]), { timeout: 10_000 });
      expect((await fs.readFile(localPath)).equals(data)).toBe(true);
      expect(await leftovers(local)).toEqual([]);
    } finally {
      await sessions.get("download-after")!.close();
    }
  }, 30_000);

  it("keeps a changed-source partial tracked until it is reviewed and removed", async () => {
    const original = Buffer.alloc(24 * 1024 * 1024, 5);
    const changed = Buffer.alloc(original.length, 6);
    const remotePath = "/changed-download.bin";
    const localPath = path.join(local, "changed-download.bin");
    const remoteFile = path.join(root, remotePath.slice(1));
    await fs.writeFile(remoteFile, original);
    const originalStat = await fs.stat(remoteFile);
    const originalRemoteStamp = await session.stat(remotePath);
    await fs.writeFile(localPath, "keep local version");
    const expectedDestination = await stampLocal(localPath);
    let saved: TransferFile = { version: 1, origins: [], transfers: [] };
    const store = {
      load: async () => structuredClone(saved),
      save: async (file: TransferFile) => void (saved = structuredClone(file)),
    };
    const sessions = new Map<string, SshSession>();
    const deps = (): TransferManagerDeps => ({
      getSession: (id) => {
        const found = sessions.get(id);
        if (!found) throw new Error(`No active session: ${id}`);
        return found;
      },
      emit: () => {},
      recordActivity: async () => {},
      notify: () => {},
      defer: (fn) => setImmediate(fn),
      stampLocal,
      journal: new TransferJournal(store),
    });
    const statusOf = async (manager: TransferManager) => (await manager.list())[0];

    sessions.set("changed-before", await SshSession.connect("changed-before", profile, "s3cret"));
    const first = new TransferManager(deps());
    const id = first.start("download", "changed-before", localPath, remotePath, { expectedDestination });
    await vi.waitFor(async () => expect((await statusOf(first))!.transferred).toBeGreaterThan(0), {
      interval: 1,
      timeout: 10_000,
    });
    first.pauseForSession("changed-before");
    await vi.waitFor(async () => expect(await statusOf(first)).toMatchObject({ status: "paused" }), { timeout: 8000 });
    await sessions.get("changed-before")!.close();
    sessions.clear();
    await first.flush();
    const partial = (await fs.readdir(local)).find((name) => name.startsWith(".changed-download.bin."));
    expect(partial).toBeDefined();
    const partialPath = path.join(local, partial!);
    const partialSize = (await fs.stat(partialPath)).size;
    expect(partialSize).toBeGreaterThan(0);
    expect(partialSize).toBeLessThan(original.length);

    await fs.writeFile(remoteFile, changed);
    await fs.utimes(remoteFile, originalStat.atime, originalStat.mtime);
    expect(await session.stat(remotePath)).toEqual(originalRemoteStamp);

    const second = new TransferManager(deps());
    sessions.set("changed-after", await SshSession.connect("changed-after", profile, "s3cret"));
    try {
      expect(await second.retry([id], "changed-after")).toEqual({ failed: [] });
      // Both retries hash the entire remote source over SFTP before settling.
      await vi.waitFor(
        async () =>
          expect(await statusOf(second)).toMatchObject({ status: "conflict", conflict: { reason: "source-changed" } }),
        { timeout: 20_000 },
      );
      expect(await fs.readFile(localPath, "utf8")).toBe("keep local version");

      expect(await second.retry([id], "changed-after", "replace")).toEqual({ failed: [] });
      await vi.waitFor(
        async () =>
          expect(await statusOf(second)).toMatchObject({ status: "error", error: expect.stringContaining(partialPath) }),
        { timeout: 20_000 },
      );
      await second.flush();
      expect(saved.transfers[0]?.resumeToken).toBeTruthy();
      expect(await fs.stat(partialPath)).toBeDefined();
      await fs.rm(partialPath);
      const afterRestart = new TransferManager(deps());
      expect(await afterRestart.retry([id], "changed-after")).toEqual({ failed: [] });
      await vi.waitFor(async () => expect(await afterRestart.list()).toEqual([]), { timeout: 10_000 });
      expect((await fs.readFile(localPath)).equals(changed)).toBe(true);
    } finally {
      await sessions.get("changed-after")!.close();
    }
  }, 90_000);

  it("pauses when the connection closes, restores after a restart, and asks before replacing a changed file", async () => {
    const big = path.join(local, "recover.bin");
    await fs.writeFile(big, Buffer.alloc(32 * 1024 * 1024, 3));
    await fs.writeFile(path.join(root, "recover.bin"), "version one");
    let saved: TransferFile = { version: 1, origins: [], transfers: [] };
    const store = {
      load: async () => structuredClone(saved),
      save: async (f: TransferFile) => void (saved = structuredClone(f)),
    };
    const sessions = new Map<string, SshSession>();
    const deps = (): TransferManagerDeps => ({
      getSession: (id) => {
        const found = sessions.get(id);
        if (!found) throw new Error(`No active session: ${id}`);
        return found;
      },
      emit: () => {},
      recordActivity: async () => {},
      notify: () => {},
      defer: (fn) => setImmediate(fn),
      stampLocal,
      journal: new TransferJournal(store),
    });
    const statusOf = async (manager: TransferManager) => (await manager.list())[0];

    sessions.set("one", await SshSession.connect("one", profile, "s3cret"));
    const first = new TransferManager(deps());
    const id = first.start("upload", "one", big, "/recover.bin");
    await vi.waitFor(async () => expect((await statusOf(first))!.transferred).toBeGreaterThan(0), {
      interval: 1,
      timeout: 10_000,
    });
    first.pauseForSession("one");
    await vi.waitFor(async () => expect(await statusOf(first)).toMatchObject({ status: "paused" }), { timeout: 8000 });
    await sessions.get("one")!.close();
    sessions.clear();
    await first.flush();
    expect(await fs.readFile(path.join(root, "recover.bin"), "utf8")).toBe("version one");
    expect(JSON.stringify(saved)).not.toContain("s3cret");
    expect(saved.transfers[0]).toMatchObject({
      resumeFingerprint: expect.any(String),
      resumeToken: expect.any(String),
    });
    const partial = (await fs.readdir(root)).find(
      (name) => name.startsWith(".recover.bin.") && name.endsWith(".nexus-part"),
    );
    expect(partial).toBeDefined();
    const partialPath = path.join(root, partial!);
    const partialSize = (await fs.stat(partialPath)).size;
    expect(partialSize).toBeGreaterThan(0);
    expect(partialSize).toBeLessThan(32 * 1024 * 1024);
    expect((await fs.readFile(partialPath)).equals((await fs.readFile(big)).subarray(0, partialSize))).toBe(true);

    // Someone else changes the file; Nexus restarts and reconnects.
    await fs.writeFile(path.join(root, "recover.bin"), "version two, longer");
    const second = new TransferManager(deps());
    expect(await statusOf(second)).toMatchObject({ transferId: id, status: "paused" });
    sessions.set("two", await SshSession.connect("two", profile, "s3cret"));
    try {
      expect(await second.retry([id], "two")).toEqual({ failed: [] });
      await vi.waitFor(async () => expect(await statusOf(second)).toMatchObject({ status: "conflict" }));
      expect(await fs.readFile(path.join(root, "recover.bin"), "utf8")).toBe("version two, longer");
      expect((await fs.stat(partialPath)).size).toBe(partialSize);

      await second.retry([id], "two", "replace");
      await vi.waitFor(async () => expect((await statusOf(second))!.transferred).toBeGreaterThan(partialSize), {
        timeout: 10_000,
      });
      await vi.waitFor(async () => expect(await second.list()).toEqual([]), { timeout: 10_000 });
      expect((await fs.stat(path.join(root, "recover.bin"))).size).toBe(32 * 1024 * 1024);
    } finally {
      await sessions.get("two")!.close();
    }
  }, 30_000);
});
