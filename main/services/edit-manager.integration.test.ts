/**
 * Editor saves against a real SFTP server (servers/sftp-server.ts) on 127.0.0.1: remote changes that keep the size and
 * mtime, changes made during the upload, deleted files, folders that take no new files, and one external-editor save
 * through the real file watcher (edit-manager.test.ts uses a stand-in; macOS sandboxes block the real one).
 */
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let tmp = "";
let session: SshSession;

vi.mock("electron", () => ({
  app: { getPath: () => tmp, on: vi.fn(), isPackaged: false },
  dialog: { showMessageBox: vi.fn() },
  shell: {},
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
}));
vi.mock("./app-settings-store.js", () => ({
  appSettingsStore: { getPreferences: vi.fn(async () => ({ sessions: { keepaliveSeconds: 0 } })) },
}));
vi.mock("./sessions/ssh-connect.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sessions/ssh-connect.js")>()),
  verifyHostKey: vi.fn(async () => true),
}));
vi.mock("./safe-open.js", () => ({ openDownloadedFile: vi.fn(), markQuarantined: vi.fn() }));
vi.mock("./session-manager.js", () => ({ sessionManager: { get: () => session } }));

import { EditManager } from "./edit-manager.js";
import { startSftpServer } from "./servers/sftp-server.js";
import { SshSession } from "./sessions/ssh-session.js";

import type { RunningServer } from "./servers/types.js";
import type { ConnectionProfile } from "@shared/ipc-contract";

const PORT = 52_000 + Math.floor(Math.random() * 8_000);
let root = "";
let server: RunningServer;
const manager = new EditManager();

async function open(name: string): Promise<string> {
  const result = await manager.quickOpen("s", `/${name}`);
  if (result.status !== "ok") throw new Error(result.reason);
  return result.version;
}

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nexus-edit-it-")));
  root = path.join(tmp, "share");
  await fs.mkdir(root);
  const login = { username: "tester", password: "s3cret" };
  server = await startSftpServer({
    config: { kind: "sftp", port: PORT, rootDir: root, lan: false, allowWrites: true, ...login },
    host: "127.0.0.1",
    dataDir: tmp,
    log: () => {},
    onFatal: () => {},
  });
  session = await SshSession.connect(
    "s",
    {
      id: "it",
      name: "it",
      protocol: "sftp",
      host: "127.0.0.1",
      port: PORT,
      username: login.username,
      authType: "password",
    } as ConnectionProfile,
    login.password,
  );
}, 20_000);

afterAll(async () => {
  await session?.close();
  await server?.stop();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("in-app editor saves over SFTP", () => {
  it("saves repeatedly from the version each save returns", async () => {
    const file = path.join(root, "a.conf");
    await fs.writeFile(file, "one\r\ntwo\r\n");
    const first = await manager.quickSave("s", "/a.conf", "one\r\n2\r\n", await open("a.conf"));
    if (first.status !== "saved") throw new Error("expected a save");
    expect((await manager.quickSave("s", "/a.conf", "1\r\n2\r\n", first.version)).status).toBe("saved");
    expect(await fs.readFile(file, "utf8")).toBe("1\r\n2\r\n");
  });

  it("catches a change that kept the file's size and modification time", async () => {
    const file = path.join(root, "b.conf");
    await fs.writeFile(file, "port=80");
    const { mtime } = await fs.stat(file);
    const version = await open("b.conf");
    await fs.writeFile(file, "port=81");
    await fs.utimes(file, mtime, mtime);

    const result = await manager.quickSave("s", "/b.conf", "port=99", version);
    expect(result).toMatchObject({ status: "conflict", conflict: { reason: "changed" } });
    expect(await fs.readFile(file, "utf8")).toBe("port=81");
  });

  it("catches a change made while the save was uploading, and leaves nothing behind", async () => {
    const file = path.join(root, "slow.conf");
    await fs.writeFile(file, "original");
    const version = await open("slow.conf");
    const putFile = session.putFile.bind(session);
    const slow = vi.spyOn(session, "putFile").mockImplementationOnce((local, remote, check) =>
      putFile(local, remote, async (reader) => {
        // The upload is complete by now, and the check is about to run.
        expect((await fs.readdir(root)).some((n) => n.endsWith(".nexus-part"))).toBe(true);
        await fs.writeFile(file, "theirs");
        await check!(reader);
      }),
    );
    try {
      const result = await manager.quickSave("s", "/slow.conf", "mine", version);
      expect(result).toMatchObject({ status: "conflict", conflict: { reason: "changed" } });
      expect(await fs.readFile(file, "utf8")).toBe("theirs");
      expect((await fs.readdir(root)).filter((n) => n.includes(".nexus-"))).toEqual([]);
      if (result.status !== "conflict") throw new Error("expected a conflict");
      const agreed = await manager.quickSave("s", "/slow.conf", "mine", result.conflict.currentVersion!);
      expect(agreed.status).toBe("saved");
      expect(await fs.readFile(file, "utf8")).toBe("mine");
    } finally {
      slow.mockRestore();
    }
  });

  // Root can write anywhere, so there's nothing to refuse.
  it.skipIf(process.getuid?.() === 0)("refuses to write in place where it can't stage the save", async () => {
    const folder = path.join(root, "locked");
    const file = path.join(folder, "app.conf");
    await fs.mkdir(folder);
    await fs.writeFile(file, "original");
    const version = await open("locked/app.conf");
    await fs.chmod(folder, 0o555);
    try {
      await expect(manager.quickSave("s", "/locked/app.conf", "mine", version)).rejects.toThrow(
        /server's copy is unchanged/,
      );
      expect(await fs.readFile(file, "utf8")).toBe("original");
    } finally {
      await fs.chmod(folder, 0o755);
    }
    expect((await manager.quickSave("s", "/locked/app.conf", "mine", version)).status).toBe("saved");
  });

  it("reports a deleted file as missing and doesn't recreate it", async () => {
    const file = path.join(root, "c.conf");
    await fs.writeFile(file, "x");
    const version = await open("c.conf");
    await fs.rm(file);
    const result = await manager.quickSave("s", "/c.conf", "y", version);
    expect(result).toMatchObject({ status: "conflict", conflict: { reason: "missing" } });
    await expect(fs.stat(file)).rejects.toThrow();
  });
});

describe("external-editor saves over SFTP", () => {
  it("notices a save made by renaming a new file into place, and uploads it", async () => {
    const file = path.join(root, "ext.conf");
    await fs.writeFile(file, "original");
    await manager.open("s", "/ext.conf");
    const temp = manager.openTempPaths()[0]!;
    await fs.writeFile(`${temp}.new`, "mine");
    await fs.rename(`${temp}.new`, temp);
    await vi.waitFor(async () => expect(await fs.readFile(file, "utf8")).toBe("mine"), { timeout: 4000 });
    await manager.uploadsSettled();
    expect(manager.reviewUnsynced().size).toBe(0);
    manager.closeForSession("s");
  });
});
