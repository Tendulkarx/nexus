import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import type { Writable } from "stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectionProfile } from "@shared/ipc-contract";

/** Remote files shared by every fake client (one "server"). */
const remote = new Map<string, Buffer>();

/** Stand-in for basic-ftp's Client: throws, like the real one, if a second task starts while one runs. */
class FakeFtpClient {
  static instances: FakeFtpClient[] = [];
  static taskDelayMs = 5;
  /** A download of this path waits until its client is closed (i.e. it's cancelled). */
  static hangOn: string | null = null;
  closed = false;
  busy = false;
  maxBusy = 0;
  progress: ((info: { bytes: number }) => void) | undefined;

  constructor() {
    FakeFtpClient.instances.push(this);
  }

  private async task<R>(run: () => Promise<R> | R): Promise<R> {
    if (this.closed) throw new Error("Client is closed");
    if (this.busy) throw new Error("User launched a task while another one is still running.");
    this.busy = true;
    try {
      await new Promise((r) => setTimeout(r, FakeFtpClient.taskDelayMs));
      if (this.closed) throw new Error("Client is closed because the user closed it");
      return await run();
    } finally {
      this.busy = false;
    }
  }

  access = vi.fn(() => this.task(() => ({ code: 230 })));
  pwd = vi.fn(() => this.task(() => "/home"));
  list = vi.fn((dir: string) =>
    this.task(() =>
      [...remote.keys()]
        .filter((p) => path.posix.dirname(p) === dir)
        .map((p) => ({
          name: path.posix.basename(p),
          type: 1,
          size: remote.get(p)!.length,
          permissions: { user: 7, group: 5, world: 5 },
        })),
    ),
  );
  size = vi.fn((p: string) => this.task(() => remote.get(p)?.length ?? 0));
  downloadTo = vi.fn((dest: string | Writable, from: string) =>
    this.task(async () => {
      const data = remote.get(from);
      if (!data) throw new Error("550 No such file");
      if (FakeFtpClient.hangOn === from) {
        await new Promise<void>((resolve) => {
          const timer = setInterval(() => {
            if (!this.closed) return;
            clearInterval(timer);
            resolve();
          }, 2);
        });
        throw new Error("Client is closed because the user closed it");
      }
      this.progress?.({ bytes: data.length });
      if (typeof dest === "string") await fs.writeFile(dest, data);
      else dest.write(data);
      return { code: 226 };
    }),
  );
  uploadFrom = vi.fn((src: string, to: string) =>
    this.task(async () => {
      const data = await fs.readFile(src);
      remote.set(to, data);
      this.progress?.({ bytes: data.length });
      return { code: 226 };
    }),
  );
  rename = vi.fn((from: string, to: string) =>
    this.task(() => {
      const data = remote.get(from);
      if (!data) throw new Error("550 RNFR failed");
      remote.delete(from);
      remote.set(to, data);
      return { code: 250 };
    }),
  );
  remove = vi.fn((p: string) => this.task(() => (remote.delete(p), { code: 250 })));
  sendIgnoringError = vi.fn((cmd: string) => this.task(() => ({ code: 200, message: cmd })));
  ensureDir = vi.fn(() => this.task(() => undefined));
  removeDir = vi.fn(() => this.task(() => undefined));
  trackProgress = vi.fn((handler?: (info: { bytes: number }) => void) => {
    this.progress = handler;
  });
  close = vi.fn(() => {
    this.closed = true;
  });
}

vi.mock("basic-ftp", () => ({
  Client: FakeFtpClient,
  FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 3 },
}));

const { FtpSession, permissionsToOctal } = await import("./ftp-session.js");
const { TransferCanceledError } = await import("./base-session.js");

const profile: ConnectionProfile = {
  id: "p",
  name: "ftp",
  protocol: "ftp",
  host: "ftp.example.com",
  port: 21,
  username: "u",
  authType: "password",
  tags: [],
  secret: null,
};

let dir: string;
beforeEach(async () => {
  FakeFtpClient.instances = [];
  remote.clear();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-ftp-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const transferClients = () => FakeFtpClient.instances.slice(1);

describe("FtpSession", () => {
  it("serialises downloads, readFile and putFile on one lazily created transfer client", async () => {
    remote.set("/home/a.txt", Buffer.from("aaa"));
    remote.set("/home/b.txt", Buffer.from("bbb"));
    const session = await FtpSession.connect("s", profile, "pw");
    const src = path.join(dir, "c.txt");
    await fs.writeFile(src, "ccc");
    const signal = new AbortController().signal;

    await Promise.all([
      session.download("/home/a.txt", path.join(dir, "a.txt"), () => {}, signal),
      session.readFile("/home/b.txt", 1024),
      session.putFile(src, "/home/c.txt"),
      session.download("/home/b.txt", path.join(dir, "b.txt"), () => {}, signal),
    ]);

    expect(transferClients()).toHaveLength(1);
    expect(await fs.readFile(path.join(dir, "a.txt"), "utf-8")).toBe("aaa");
    expect(remote.get("/home/c.txt")?.toString()).toBe("ccc");
  });

  it("browse operations queue on the browse client instead of colliding", async () => {
    remote.set("/home/x", Buffer.from("x"));
    const session = await FtpSession.connect("s", profile, "pw");
    const listings = await Promise.all([session.list("/home"), session.list("/home"), session.mkdir("/home/d")]);
    expect(listings[0]).toMatchObject({ entries: [expect.objectContaining({ name: "x" })] });
  });

  it("downloads to <dest>.nexus-part and renames on success", async () => {
    remote.set("/home/a.txt", Buffer.from("hello"));
    const session = await FtpSession.connect("s", profile, "pw");
    const dest = path.join(dir, "a.txt");
    await session.download("/home/a.txt", dest, () => {}, new AbortController().signal);
    expect(transferClients()[0]!.downloadTo.mock.calls[0]![0]).toBe(`${dest}.nexus-part`);
    expect(await fs.readdir(dir)).toEqual(["a.txt"]);
  });

  it("uploads to a temp name, restores the permissions with SITE CHMOD, and renames over the target", async () => {
    remote.set("/home/run.sh", Buffer.from("old"));
    const session = await FtpSession.connect("s", profile, "pw");
    const src = path.join(dir, "run.sh");
    await fs.writeFile(src, "new");

    await session.upload(src, "/home/run.sh", () => {}, new AbortController().signal);

    const client = transferClients()[0]!;
    expect(client.uploadFrom.mock.calls[0]![1]).toMatch(/^\/home\/\.run\.sh\.[0-9a-f]{8}\.nexus-part$/);
    expect(client.sendIgnoringError.mock.calls[0]![0]).toMatch(/^SITE CHMOD 755 /);
    expect(remote.get("/home/run.sh")?.toString()).toBe("new");
    expect([...remote.keys()]).toEqual(["/home/run.sh"]);
  });

  it("cancelling a queued transfer never runs it, and the running one is unaffected", async () => {
    remote.set("/home/a", Buffer.from("a"));
    remote.set("/home/b", Buffer.from("b"));
    const session = await FtpSession.connect("s", profile, "pw");
    const queued = new AbortController();
    const first = session.download("/home/a", path.join(dir, "a"), () => {}, new AbortController().signal);
    const second = session.download("/home/b", path.join(dir, "b"), () => {}, queued.signal);
    queued.abort();

    await expect(second).rejects.toBeInstanceOf(TransferCanceledError);
    await expect(first).resolves.toBeUndefined();
    expect(transferClients()[0]!.closed).toBe(false);
    await expect(fs.access(path.join(dir, "b"))).rejects.toThrow();
  });

  it("cancelling the running transfer closes only its client; the next transfer gets a fresh one", async () => {
    remote.set("/home/a", Buffer.from("a"));
    remote.set("/home/b", Buffer.from("b"));
    FakeFtpClient.hangOn = "/home/a";
    try {
      const session = await FtpSession.connect("s", profile, "pw");
      const running = new AbortController();
      const first = session.download("/home/a", path.join(dir, "a"), () => {}, running.signal);
      const second = session.download("/home/b", path.join(dir, "b"), () => {}, new AbortController().signal);
      await vi.waitFor(() => expect(transferClients()[0]?.downloadTo).toHaveBeenCalled(), {
        timeout: 2000,
        interval: 2,
      });
      running.abort();

      await expect(first).rejects.toBeInstanceOf(TransferCanceledError);
      await expect(second).resolves.toBeUndefined();
      expect(transferClients()).toHaveLength(2);
      expect(transferClients()[0]!.closed).toBe(true);
      await expect(fs.access(path.join(dir, "a.nexus-part"))).rejects.toThrow();
    } finally {
      FakeFtpClient.hangOn = null;
    }
  });

  it("closes the browse client when connecting fails", async () => {
    const session = FtpSession.connect("s", profile, "pw");
    FakeFtpClient.instances[0]!.pwd.mockRejectedValueOnce(new Error("530 Login incorrect"));
    await expect(session).rejects.toThrow(/530/);
    expect(FakeFtpClient.instances[0]!.close).toHaveBeenCalled();
  });

  it("formats listing permissions as an octal mode", () => {
    expect(permissionsToOctal({ user: 7, group: 5, world: 4 })).toBe("754");
    expect(permissionsToOctal(undefined)).toBeNull();
  });
});
