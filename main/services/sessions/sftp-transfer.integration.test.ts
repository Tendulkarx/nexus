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
  const profile = {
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
});
