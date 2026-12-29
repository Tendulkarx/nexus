import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { WebContents } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getSsh: vi.fn(), emitToOwner: vi.fn() }));
vi.mock("../session-manager.js", () => ({ sessionManager: { getSsh: mocks.getSsh } }));
vi.mock("../ipc-emitter.js", () => ({ emitToOwner: mocks.emitToOwner }));

import { RemoteLogService } from "./remote-log.js";
import { IPC } from "../../../renderer/shared/ipc-contract.js";

class Owner extends EventEmitter {
  constructor(readonly id: number) {
    super();
  }
  isDestroyed() {
    return false;
  }
}

class Channel extends PassThrough {
  stderr = new PassThrough();
  close = vi.fn(() => this.destroy());
}

const webContents = (owner: Owner) => owner as unknown as WebContents;

beforeEach(() => vi.clearAllMocks());

describe("remote log lifecycle", () => {
  it("sends output only to the owner, decodes split UTF-8, and rejects other owners' controls", async () => {
    const channel = new Channel();
    const owner = new Owner(1);
    mocks.getSsh.mockReturnValue({
      info: { protocol: "ssh", host: "server", username: "user" },
      execStream: vi.fn(async () => channel),
    });
    const service = new RemoteLogService();
    await service.start({ kind: "session", sessionId: "s" }, "/tmp/a'b", "follow-1", webContents(owner));
    const utf8 = Buffer.from("é\n");
    channel.write(utf8.subarray(0, 1));
    channel.write(utf8.subarray(1));
    expect(mocks.emitToOwner).toHaveBeenCalledWith(owner, IPC.tools.logData, { followId: "follow-1", chunk: "é\n" });
    service.cancel("follow-1", 2);
    expect(channel.close).not.toHaveBeenCalled();
    service.cancel("follow-1", 1);
    expect(channel.close).toHaveBeenCalledOnce();
    expect(owner.listenerCount("destroyed")).toBe(0);
  });

  it("cancels a pending connection when its owner navigates away", async () => {
    const owner = new Owner(1);
    const channel = new Channel();
    let resolve!: (channel: Channel) => void;
    mocks.getSsh.mockReturnValue({
      info: { protocol: "sftp", host: "server", username: "user" },
      execStream: () =>
        new Promise<Channel>((done) => {
          resolve = done;
        }),
    });
    const service = new RemoteLogService();
    const starting = service.start({ kind: "session", sessionId: "s" }, "/log", "follow-2", webContents(owner));
    owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    resolve(channel);
    await expect(starting).rejects.toThrow(/stopped/);
    expect(channel.close).toHaveBeenCalledOnce();
    expect(owner.listenerCount("did-start-navigation")).toBe(0);
  });

  it("cleans up failed starts and does not let an old failure remove a newer follower", async () => {
    const owner = new Owner(1);
    let reject!: (error: Error) => void;
    const channel = new Channel();
    const execStream = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, fail) => {
            reject = fail;
          }),
      )
      .mockResolvedValueOnce(channel);
    mocks.getSsh.mockReturnValue({ info: { protocol: "ssh", host: "server", username: "user" }, execStream });
    const service = new RemoteLogService();
    const first = service.start({ kind: "session", sessionId: "s" }, "/log", "same", webContents(owner));
    service.cancel("same", owner.id);
    await service.start({ kind: "session", sessionId: "s" }, "/log", "same", webContents(owner));
    reject(new Error("open failed"));
    await expect(first).rejects.toThrow("open failed");
    service.cancel("same", owner.id);
    expect(channel.close).toHaveBeenCalledOnce();
    expect(owner.listenerCount("destroyed")).toBe(0);
  });

  it("follows a local file and stops its process when the owner closes", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-log-"));
    const service = new RemoteLogService();
    const owner = new Owner(1);
    try {
      const file = path.join(dir, "a log;file.txt");
      await fs.writeFile(file, "initial line\n");
      await service.start({ kind: "local" }, file, "local-follow", webContents(owner));
      await vi.waitFor(() => {
        expect(mocks.emitToOwner).toHaveBeenCalledWith(
          owner,
          IPC.tools.logData,
          expect.objectContaining({ followId: "local-follow", chunk: expect.stringContaining("initial line") }),
        );
      });
      owner.emit("destroyed");
      expect(mocks.emitToOwner).toHaveBeenCalledWith(
        owner,
        IPC.tools.logDone,
        expect.objectContaining({ followId: "local-follow", canceled: true }),
      );
      expect(owner.listenerCount("render-process-gone")).toBe(0);
    } finally {
      service.cancelAll();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
