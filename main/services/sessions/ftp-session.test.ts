import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";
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
  static hasMdtm = true;
  static hangOn: string | null = null;
  /** Whether listings include "." and ".." (and so dotfiles), as most answers to LIST -a do. */
  static listsDots = true;
  static supportsRest = true;
  static supportsAppe = true;
  static unreadableDir: string | null = null;
  static rnfrRefusal = "550 RNFR command failed.";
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
  parseList = (raw: string) =>
    raw
      .split("\n")
      .map((line) => line.split(" "))
      .filter(([, name]) => name && name !== "." && name !== "..")
      .map(([size, name]) => ({
        name: name!,
        type: 1,
        size: Number(size),
        permissions: { user: 7, group: 5, world: 5 },
      }));
  list = vi.fn((dir: string) =>
    this.task(() => {
      const { listsDots, unreadableDir } = FakeFtpClient;
      if (dir === unreadableDir) return this.parseList(""); // like vsftpd: no error, nothing listed
      const files = [...remote.keys()]
        .filter((p) => path.posix.dirname(p) === dir)
        .map((p) => `${remote.get(p)!.length} ${path.posix.basename(p)}`)
        .filter((line) => listsDots || !line.includes(" ."));
      return this.parseList([...(listsDots ? ["0 .", "0 .."] : []), ...files].join("\n"));
    }),
  );
  lastMod = vi.fn((p: string) =>
    this.task(() => {
      if (!FakeFtpClient.hasMdtm) throw Object.assign(new Error("502 not implemented"), { code: 502 });
      return new Date(remote.has(p) ? 1_700_000_001_000 : NaN);
    }),
  );
  size = vi.fn((p: string) =>
    this.task(() => {
      const data = remote.get(p);
      if (!data) throw Object.assign(new Error("550 No such file"), { code: 550 });
      return data.length;
    }),
  );
  downloadTo = vi.fn((dest: string | Writable, from: string, startAt = 0) =>
    this.task(async () => {
      if (startAt > 0 && !FakeFtpClient.supportsRest) {
        throw Object.assign(new Error("502 REST is not supported"), { code: 502 });
      }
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
      const remainder = data.subarray(startAt);
      this.progress?.({ bytes: remainder.length });
      if (typeof dest === "string") {
        const handle = await fs.open(dest, startAt > 0 ? "r+" : "w");
        try {
          await handle.write(remainder, 0, remainder.length, startAt);
        } finally {
          await handle.close();
        }
      } else dest.write(remainder);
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
  appendFrom = vi.fn((src: string, to: string, options: { localStart?: number } = {}) =>
    this.task(async () => {
      if (!FakeFtpClient.supportsAppe) {
        throw Object.assign(new Error("502 APPE is not supported"), { code: 502 });
      }
      const data = await fs.readFile(src);
      const offset = options.localStart ?? 0;
      const existing = remote.get(to) ?? Buffer.alloc(0);
      remote.set(to, Buffer.concat([existing, data.subarray(offset)]));
      this.progress?.({ bytes: data.length - offset });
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
  send = vi.fn((cmd: string) =>
    this.task(() => {
      if (cmd.startsWith("RNFR ") && remote.has(cmd.slice(5))) return { code: 350 };
      throw Object.assign(new Error(FakeFtpClient.rnfrRefusal), {
        code: Number(FakeFtpClient.rnfrRefusal.slice(0, 3)),
      });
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

const { FtpSession, permissionsToOctal, provesAbsence } = await import("./ftp-session.js");
const { TransferCanceledError } = await import("./base-session.js");
const { localResumePartPath, remoteResumePartPath } = await import("./transfer-resume.js");
const { TransferConflictError } = await import("../transfer-checks.js");

const fingerprint = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const testResumeToken = ["00000000", "0000", "4000", "8000", "000000000000"].join("-");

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
  FakeFtpClient.listsDots = true;
  FakeFtpClient.supportsRest = true;
  FakeFtpClient.supportsAppe = true;
  FakeFtpClient.unreadableDir = null;
  FakeFtpClient.rnfrRefusal = "550 RNFR command failed.";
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

  it("resumes a verified FTP upload suffix with APPE", async () => {
    const data = Buffer.from("verified-upload-content");
    const offset = 8;
    const src = path.join(dir, "resume-upload.bin");
    await fs.writeFile(src, data);
    const token = testResumeToken;
    const temp = remoteResumePartPath("/home/resume-upload.bin", token);
    remote.set(temp, data.subarray(0, offset));
    const session = await FtpSession.connect("s", profile, "pw");
    const resume = {
      transferId: "resume-upload",
      fingerprint: fingerprint(data),
      token,
      sourceStamp: { size: data.length, mtime: 1, isDir: false },
      destinationStamp: null,
      save: vi.fn(),
    };

    await session.upload(src, "/home/resume-upload.bin", () => {}, new AbortController().signal, undefined, resume);

    expect(transferClients()[0]!.appendFrom).toHaveBeenCalledWith(src, temp, { localStart: offset });
    expect(remote.get("/home/resume-upload.bin")).toEqual(data);
    expect(remote.has(temp)).toBe(false);
  });

  it("reports the retained remote partial when APPE is unsupported", async () => {
    const data = Buffer.from("verified-upload-content");
    const src = path.join(dir, "unsupported-appe.bin");
    await fs.writeFile(src, data);
    const token = testResumeToken;
    const oldTemp = remoteResumePartPath("/home/unsupported-appe.bin", token);
    const partial = data.subarray(0, 7);
    remote.set(oldTemp, partial);
    FakeFtpClient.supportsAppe = false;
    const session = await FtpSession.connect("s", profile, "pw");
    const resume = {
      transferId: "unsupported-appe",
      fingerprint: fingerprint(data),
      token,
      stagedPath: oldTemp,
      sourceStamp: { size: data.length, mtime: 1, isDir: false },
      destinationStamp: null,
      save: vi.fn(),
    };

    await expect(
      session.upload(src, "/home/unsupported-appe.bin", () => {}, new AbortController().signal, undefined, resume),
    ).rejects.toThrow(oldTemp);

    const client = transferClients()[0]!;
    expect(client.appendFrom).toHaveBeenCalledOnce();
    expect(client.uploadFrom).not.toHaveBeenCalled();
    expect(resume.save).not.toHaveBeenCalled();
    expect(remote.get(oldTemp)).toEqual(partial);
    expect(remote.has("/home/unsupported-appe.bin")).toBe(false);
  });

  it("reports a mismatched FTP partial without appending or abandoning it", async () => {
    const data = Buffer.from("verified-upload-content");
    const src = path.join(dir, "tampered-upload.bin");
    await fs.writeFile(src, data);
    const token = testResumeToken;
    const oldTemp = remoteResumePartPath("/home/tampered-upload.bin", token);
    const tampered = Buffer.from("bad-prefix");
    remote.set(oldTemp, tampered);
    const session = await FtpSession.connect("s", profile, "pw");
    const resume = {
      transferId: "tampered-upload",
      fingerprint: fingerprint(data),
      token,
      stagedPath: oldTemp,
      sourceStamp: { size: data.length, mtime: 1, isDir: false },
      destinationStamp: null,
      save: vi.fn(),
    };

    await expect(
      session.upload(src, "/home/tampered-upload.bin", () => {}, new AbortController().signal, undefined, resume),
    ).rejects.toThrow(oldTemp);

    const client = transferClients()[0]!;
    expect(client.appendFrom).not.toHaveBeenCalled();
    expect(resume.save).not.toHaveBeenCalled();
    expect(remote.has("/home/tampered-upload.bin")).toBe(false);
    expect(remote.get(oldTemp)).toEqual(tampered);
  });

  it("reports FTP partials hidden from server listings without deleting them", async () => {
    const data = Buffer.from("verified-upload-content");
    const src = path.join(dir, "hidden-upload.bin");
    await fs.writeFile(src, data);
    const token = testResumeToken;
    const oldTemp = remoteResumePartPath("/home/hidden-upload.bin", token);
    const partial = data.subarray(0, 7);
    remote.set(oldTemp, partial);
    FakeFtpClient.listsDots = false;
    const session = await FtpSession.connect("s", profile, "pw");
    const resume = {
      transferId: "hidden-upload",
      fingerprint: fingerprint(data),
      token,
      sourceStamp: { size: data.length, mtime: 1, isDir: false },
      destinationStamp: null,
      save: vi.fn(),
    };

    await expect(
      session.upload(src, "/home/hidden-upload.bin", () => {}, new AbortController().signal, undefined, resume),
    ).rejects.toThrow(oldTemp);

    expect(transferClients()[0]!.appendFrom).not.toHaveBeenCalled();
    expect(remote.get(oldTemp)).toEqual(partial);
    expect(remote.has("/home/hidden-upload.bin")).toBe(false);
  });

  it("resumes FTP downloads only when source fingerprint and local prefix match", async () => {
    const data = Buffer.from("download-source-content");
    const remotePath = "/home/resume-download.bin";
    const localPath = path.join(dir, "resume-download.bin");
    const token = testResumeToken;
    const offset = 9;
    remote.set(remotePath, data);
    await fs.writeFile(localPath, "old destination");
    await fs.writeFile(localResumePartPath(localPath, token), data.subarray(0, offset));
    const session = await FtpSession.connect("s", profile, "pw");
    const resume = {
      transferId: "resume-download",
      fingerprint: fingerprint(data),
      token,
      sourceStamp: { size: data.length, mtime: 1, isDir: false },
      destinationStamp: { size: 15, mtime: 2, isDir: false },
      save: vi.fn(),
    };

    await session.download(remotePath, localPath, () => {}, new AbortController().signal, undefined, resume);

    const transfer = transferClients()[0]!;
    expect(transfer.downloadTo).toHaveBeenCalledWith(localResumePartPath(localPath, token), remotePath, offset);
    expect(await fs.readFile(localPath)).toEqual(data);
  });

  it("reports the retained local partial when REST is unsupported", async () => {
    const data = Buffer.from("download-source-content");
    const remotePath = "/home/unsupported-rest.bin";
    const localPath = path.join(dir, "unsupported-rest.bin");
    const token = testResumeToken;
    const offset = 8;
    remote.set(remotePath, data);
    await fs.writeFile(localPath, "old destination");
    const oldPart = localResumePartPath(localPath, token);
    const partial = data.subarray(0, offset);
    await fs.writeFile(oldPart, partial);
    FakeFtpClient.supportsRest = false;
    const session = await FtpSession.connect("s", profile, "pw");
    const resume = {
      transferId: "unsupported-rest",
      fingerprint: fingerprint(data),
      token,
      stagedPath: oldPart,
      sourceStamp: { size: data.length, mtime: 1, isDir: false },
      destinationStamp: { size: 15, mtime: 2, isDir: false },
      save: vi.fn(),
    };

    await expect(
      session.download(remotePath, localPath, () => {}, new AbortController().signal, undefined, resume),
    ).rejects.toThrow(oldPart);

    const client = transferClients()[0]!;
    expect(client.downloadTo).toHaveBeenCalledWith(oldPart, remotePath, offset);
    expect(resume.save).not.toHaveBeenCalled();
    expect(await fs.readFile(oldPart)).toEqual(partial);
    expect(await fs.readFile(localPath, "utf8")).toBe("old destination");
  });

  it("refuses an FTP resume when the source fingerprint changed", async () => {
    const remotePath = "/home/changed-resume.bin";
    const localPath = path.join(dir, "changed-resume.bin");
    const token = testResumeToken;
    const old = Buffer.from("old source contents");
    remote.set(remotePath, Buffer.from("new source contents"));
    await fs.writeFile(localPath, "keep destination");
    const partPath = localResumePartPath(localPath, token);
    await fs.writeFile(partPath, old.subarray(0, 5));
    const session = await FtpSession.connect("s", profile, "pw");
    const resume = {
      transferId: "changed-resume",
      fingerprint: fingerprint(old),
      token,
      sourceStamp: { size: old.length, mtime: 1, isDir: false },
      destinationStamp: { size: 16, mtime: 2, isDir: false },
      save: vi.fn(),
    };

    await expect(
      session.download(remotePath, localPath, () => {}, new AbortController().signal, undefined, resume),
    ).rejects.toBeInstanceOf(TransferConflictError);
    expect(await fs.readFile(localPath, "utf8")).toBe("keep destination");
    expect(await fs.readFile(partPath)).toEqual(old.subarray(0, 5));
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

  it("stats through SIZE and MDTM, or the listing when the server lacks them", async () => {
    remote.set("/home/a.txt", Buffer.from("aaa"));
    const session = await FtpSession.connect("s", profile, "pw");
    expect(await session.stat("/home/a.txt")).toEqual({ size: 3, mtime: 1_700_000_001_000, isDir: false });
    expect(await session.stat("/home/none")).toBeNull();
    FakeFtpClient.hasMdtm = false;
    try {
      // Time unknown is 0, never a guess.
      expect(await session.stat("/home/a.txt")).toEqual({ size: 3, mtime: 0, isDir: false });
    } finally {
      FakeFtpClient.hasMdtm = true;
    }
  });

  it("doesn't take an unlisted dotfile for a missing one", async () => {
    FakeFtpClient.listsDots = false;
    remote.set("/home/a.txt", Buffer.from("aaa"));
    const session = await FtpSession.connect("s", profile, "pw");
    const browse = FakeFtpClient.instances[0]!;
    browse.size.mockRejectedValueOnce(Object.assign(new Error("500 unknown command"), { code: 500 }));
    await expect(session.stat("/home/.env")).rejects.toThrow(/doesn't say/);
    browse.size.mockRejectedValueOnce(Object.assign(new Error("550 no such file"), { code: 550 }));
    expect(await session.stat("/home/.env")).toBeNull();
    browse.size.mockRejectedValueOnce(Object.assign(new Error("550 Could not get file size."), { code: 550 }));
    await expect(session.stat("/home/.env")).rejects.toThrow(/doesn't say/);
  });

  it("doesn't take a refused SIZE and an empty listing of an unreadable folder for a missing file", async () => {
    remote.set("/home/private/a.txt", Buffer.from("aaa"));
    FakeFtpClient.unreadableDir = "/home/private";
    const session = await FtpSession.connect("s", profile, "pw");
    const browse = FakeFtpClient.instances[0]!;
    browse.size.mockRejectedValueOnce(Object.assign(new Error("550 Could not get file size."), { code: 550 }));
    await expect(session.stat("/home/private/a.txt")).rejects.toThrow(/doesn't say/);
  });

  /** A listing with a.txt in it but not b.txt, as from a server that hides b.txt or stopped early. */
  async function incompleteListing(sizeError: [number, string]) {
    remote.set("/home/a.txt", Buffer.from("aaa"));
    const session = await FtpSession.connect("s", profile, "pw");
    const browse = FakeFtpClient.instances[0]!;
    browse.size.mockRejectedValue(Object.assign(new Error(sizeError.join(" ")), { code: sizeError[0] }));
    browse.list.mockImplementation(async () => browse.parseList("0 .\n0 ..\n3 a.txt"));
    return session;
  }

  it.each<[string, [number, string]]>([
    ["SIZE is vague", [550, "Could not get file size."]],
    ["there's no SIZE", [502, "not implemented"]],
  ])("doesn't take an incomplete listing for a missing file when %s", async (_case, sizeError) => {
    const session = await incompleteListing(sizeError);
    // Really missing, but nothing the server says shows it.
    await expect(session.stat("/home/b.txt")).rejects.toThrow(/doesn't say/);
    FakeFtpClient.rnfrRefusal = "550 Sorry, but that file doesn't exist";
    expect(await session.stat("/home/b.txt")).toBeNull();
    remote.set("/home/b.txt", Buffer.from("hidden"));
    await expect(session.stat("/home/b.txt")).rejects.toThrow(/doesn't say/);
  });

  it.each(["500 what?", "550 Permission denied"])(
    "needs a clear refusal of the path itself, not %s",
    async (refusal) => {
      const session = await incompleteListing([502, "not implemented"]);
      FakeFtpClient.rnfrRefusal = refusal;
      await expect(session.stat("/home/b.txt")).rejects.toThrow(/doesn't say/);
    },
  );

  it("doesn't move aside a file that turns up where nothing was", async () => {
    const session = await FtpSession.connect("s", profile, "pw");
    const src = path.join(dir, "a");
    await fs.writeFile(src, "new");
    const upload = (found: "absent" | undefined) =>
      session.upload(
        src,
        "/home/a",
        () => {},
        new AbortController().signal,
        async () => {
          remote.set("/home/a", Buffer.from("theirs"));
          // A server that won't rename onto an existing file.
          transferClients()[0]!.rename.mockRejectedValueOnce(new Error("553 File exists"));
          return found;
        },
      );
    await expect(upload("absent")).rejects.toMatchObject({ conflict: { reason: "destination-unverified" } });
    expect([...remote].map(([k, v]) => [k, v.toString()])).toEqual([["/home/a", "theirs"]]);
    await upload(undefined); // agreed to: swapped as before
    expect([...remote].map(([k, v]) => [k, v.toString()])).toEqual([["/home/a", "new"]]);
  });

  it.each<[string, string, string[], boolean]>([
    ["only vague 550s", "/srv/a", ["550 Could not get file size.", "550 RNFR command failed."], false],
    ["no 550 at all", "/srv/a", [], false],
    ["said to be missing", "/srv/a", ["550 /srv/a: No such file or directory"], true],
    ["one reply vague, the other clear", "/srv/a", ["550 Can't check for file existence", "550 File not found"], true],
    ["one reply missing, the other denied", "/srv/a", ["550 File not found", "550 Permission denied"], false],
    ["missing or refused, the server won't say which", "/srv/a", ["550 Unavailable (not found, no access)."], false],
    ["a path that reads like a refusal", "/srv/access/a", ["550 /srv/access/a: No such file"], true],
    ["a path that reads like absence", "/srv/not found/a", ["550 /srv/not found/a: failed"], false],
    ["a repeated name that reads like absence", "/srv/not found", ["550 not found: failed"], false],
  ])("proof of absence: %s", (_case, remotePath, refusals, proven) => {
    expect(provesAbsence(remotePath, refusals)).toBe(proven);
  });

  it("lets a save check the file's contents once uploaded, without deadlocking, and stops if it refuses", async () => {
    remote.set("/home/a", Buffer.from("old"));
    const session = await FtpSession.connect("s", profile, "pw");
    const src = path.join(dir, "a");
    await fs.writeFile(src, "new");
    const seen: string[] = [];
    const save = session.putFile(src, "/home/a", async (reader) => {
      expect([...remote.keys()].some((k) => k.endsWith(".nexus-part"))).toBe(true);
      remote.set("/home/a", Buffer.from("theirs"));
      seen.push((await reader.readFile("/home/a", 1024)).toString());
      await reader.fetch("/home/a", path.join(dir, "check"));
      seen.push(await fs.readFile(path.join(dir, "check"), "utf-8"));
      throw new Error("changed");
    });
    await expect(save).rejects.toThrow("changed");
    expect(seen).toEqual(["theirs", "theirs"]);
    expect([...remote].map(([k, v]) => [k, v.toString()])).toEqual([["/home/a", "theirs"]]);
  });

  it("still finishes an agreed save when the check stopped reading part-way", async () => {
    remote.set("/home/a", Buffer.from("a much longer file"));
    const session = await FtpSession.connect("s", profile, "pw");
    const src = path.join(dir, "a");
    await fs.writeFile(src, "new");
    await session.putFile(src, "/home/a", async (reader) => void (await reader.readFile("/home/a", 4)));
    expect([...remote].map(([k, v]) => [k, v.toString()])).toEqual([["/home/a", "new"]]);
    expect(transferClients()).toHaveLength(2);
  });

  it("checks right before replacing: a refusal keeps the old file and removes the temp one", async () => {
    remote.set("/home/a", Buffer.from("old"));
    const session = await FtpSession.connect("s", profile, "pw");
    const src = path.join(dir, "a");
    await fs.writeFile(src, "new");
    const refuse = async () => {
      expect(await session.stat("/home/a")).toMatchObject({ size: 3 }); // must not deadlock with the transfer
      throw new Error("changed");
    };
    const signal = new AbortController().signal;
    await expect(session.upload(src, "/home/a", () => {}, signal, refuse)).rejects.toThrow("changed");
    expect([...remote].map(([k, v]) => [k, v.toString()])).toEqual([["/home/a", "old"]]);
    await expect(session.download("/home/a", src, () => {}, signal, refuse)).rejects.toThrow("changed");
    expect(await fs.readFile(src, "utf-8")).toBe("new");
    expect(await fs.readdir(dir)).toEqual(["a"]);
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
