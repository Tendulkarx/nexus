import * as fs from "fs/promises";
import { writeFileSync } from "fs";
import { createHash } from "crypto";
import * as os from "os";
import * as path from "path";
import { Readable, Writable } from "stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TransferCanceledError } from "./base-session.js";
import { localResumePartPath, remoteResumePartPath } from "./transfer-resume.js";
import {
  PART_SUFFIX,
  replaceRemote,
  resolveUploadTarget,
  sftpDownload,
  sftpUpload,
  StagedReplaceError,
  type SftpChannel,
  type TransferChannels,
} from "./sftp-transfer.js";

type Cb = (err?: Error | null, result?: unknown) => void;
const testResumeToken = ["00000000", "0000", "4000", "8000", "000000000000"].join("-");

function noSuchFile(): Error {
  return Object.assign(new Error("No such file"), { code: 2 });
}

function fakeStats(mode: number, kind: "file" | "dir" | "link" = "file") {
  return {
    mode,
    size: 10,
    isSymbolicLink: () => kind === "link",
    isDirectory: () => kind === "dir",
    isFile: () => kind === "file",
  };
}

/**
 * An in-memory SFTP channel. `files` maps remote path → contents (+ mode).
 * fastGet/fastPut behave like ssh2's: they report steps, then call back once.
 * With `hang` set, a transfer reports one step and then waits for end().
 */
class FakeChannel {
  files = new Map<string, { data: Buffer; mode: number }>();
  links = new Map<string, string>();
  posixRename = true;
  hang = false;
  ended = false;
  stepsAfterEnd = 0;
  private onEnd: (() => void) | null = null;
  calls: string[] = [];

  fastGet = vi.fn(
    (src: string, dst: string, opts: { step?: (t: number, c: number, total: number) => void }, cb: Cb) => {
      const file = this.files.get(src);
      if (!file) return cb(noSuchFile());
      opts.step?.(file.data.length / 2, file.data.length / 2, file.data.length);
      if (this.hang) {
        this.onEnd = () => {
          // ssh2 keeps delivering already-queued replies for a moment: steps after the abort must be harmless.
          opts.step?.(file.data.length, file.data.length / 2, file.data.length);
          this.stepsAfterEnd++;
          void fs.writeFile(dst, file.data.subarray(0, 3)).then(() => cb(new Error("No response from server")));
        };
        return;
      }
      void fs.writeFile(dst, file.data).then(() => {
        opts.step?.(file.data.length, file.data.length / 2, file.data.length);
        cb();
      });
    },
  );

  fastPut = vi.fn(
    (src: string, dst: string, opts: { step?: (t: number, c: number, total: number) => void }, cb: Cb) => {
      void fs.readFile(src).then((data) => {
        this.calls.push(`put ${dst}`);
        opts.step?.(data.length / 2, data.length / 2, data.length);
        if (this.hang) {
          this.files.set(dst, { data: data.subarray(0, 2), mode: 0o644 });
          this.onEnd = () => {
            opts.step?.(data.length, data.length / 2, data.length);
            this.stepsAfterEnd++;
            cb(new Error("No response from server"));
          };
          return;
        }
        this.files.set(dst, { data, mode: 0o644 });
        cb();
      });
    },
  );

  lstat = vi.fn((p: string, cb: Cb) => {
    if (this.links.has(p)) return cb(null, fakeStats(0o777, "link"));
    const f = this.files.get(p);
    if (f) return cb(null, fakeStats(f.mode));
    if (p.endsWith("/dir")) return cb(null, fakeStats(0o755, "dir"));
    cb(noSuchFile());
  });
  stat = vi.fn((p: string, cb: Cb) => {
    const f = this.files.get(this.links.get(p) ?? p);
    if (f) return cb(null, fakeStats(f.mode));
    cb(noSuchFile());
  });
  realpath = vi.fn((p: string, cb: Cb) => cb(null, this.links.get(p) ?? p));
  chmod = vi.fn((p: string, mode: number, cb: Cb) => {
    this.calls.push(`chmod ${p} ${mode.toString(8)}`);
    const f = this.files.get(p);
    if (f) f.mode = mode;
    cb();
  });
  rename = vi.fn((from: string, to: string, cb: Cb) => {
    this.calls.push(`rename ${from} -> ${to}`);
    if (this.files.has(to)) return cb(new Error("Failure")); // plain SFTP rename won't overwrite
    const f = this.files.get(from);
    if (!f) return cb(noSuchFile());
    this.files.delete(from);
    this.files.set(to, f);
    cb();
  });
  unlink = vi.fn((p: string, cb: Cb) => {
    this.calls.push(`unlink ${p}`);
    if (!this.files.delete(p)) return cb(noSuchFile());
    cb();
  });
  ext_openssh_rename = vi.fn((from: string, to: string, cb: Cb) => {
    if (!this.posixRename) throw new Error("Server does not support this extended request");
    this.calls.push(`posix-rename ${from} -> ${to}`);
    const f = this.files.get(from);
    if (!f) return cb(noSuchFile());
    this.files.delete(from);
    this.files.set(to, f);
    cb();
  });
  end = vi.fn(() => {
    this.ended = true;
    const fire = this.onEnd;
    this.onEnd = null;
    if (fire) setTimeout(fire, 5);
  });
  createReadStream = vi.fn();
  createWriteStream = vi.fn();
}

function channelsFor(dedicated: FakeChannel, shared: FakeChannel = dedicated): TransferChannels {
  return {
    openDedicated: async () => dedicated as unknown as SftpChannel,
    shared: () => shared as unknown as SftpChannel,
  };
}

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-sftp-transfer-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("sftpDownload", () => {
  it("reports a mismatched local partial without deleting it or changing its token", async () => {
    const ch = new FakeChannel();
    const data = Buffer.from("0123456789");
    ch.files.set("/r/a.txt", { data, mode: 0o644 });
    ch.createReadStream.mockImplementation(() => Readable.from([data]));
    const dest = path.join(dir, "a.txt");
    const token = testResumeToken;
    const part = localResumePartPath(dest, token);
    await fs.writeFile(part, "other file");
    const resume = {
      transferId: "test",
      fingerprint: createHash("sha256").update(data).digest("hex"),
      token,
      stagedPath: part,
      sourceStamp: null,
      destinationStamp: null,
      save: vi.fn(),
    };
    await expect(
      sftpDownload(channelsFor(ch), "/r/a.txt", dest, () => {}, new AbortController().signal, undefined, resume),
    ).rejects.toThrow(part);
    expect(await fs.readFile(part, "utf8")).toBe("other file");
    expect(resume.save).not.toHaveBeenCalled();
  });

  it("does not truncate a file that appears at a new resumable staging path", async () => {
    const ch = new FakeChannel();
    ch.files.set("/r/a.txt", { data: Buffer.from("0123456789"), mode: 0o644 });
    const dest = path.join(dir, "a.txt");
    let part = "";
    let reads = 0;
    ch.createReadStream.mockImplementation(() => {
      if (++reads === 2) writeFileSync(part, "do not overwrite");
      return Readable.from([Buffer.from("0123456789")]);
    });
    const resume = {
      transferId: "test",
      sourceStamp: null,
      destinationStamp: null,
      save: async (_fingerprint: string, token: string) => {
        part = localResumePartPath(dest, token);
      },
    };
    await expect(
      sftpDownload(channelsFor(ch), "/r/a.txt", dest, () => {}, new AbortController().signal, undefined, resume),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(part, "utf8")).toBe("do not overwrite");
    await expect(fs.stat(dest)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("writes to <dest>.nexus-part and renames into place on success, closing its channel", async () => {
    const ch = new FakeChannel();
    ch.files.set("/r/a.txt", { data: Buffer.from("hello world"), mode: 0o644 });
    const dest = path.join(dir, "a.txt");
    const progress = vi.fn();

    await sftpDownload(channelsFor(ch), "/r/a.txt", dest, progress, new AbortController().signal);

    expect(await fs.readFile(dest, "utf-8")).toBe("hello world");
    expect(ch.fastGet.mock.calls[0]![1]).toBe(dest + PART_SUFFIX);
    await expect(fs.access(dest + PART_SUFFIX)).rejects.toThrow();
    expect(progress).toHaveBeenCalled();
    expect(ch.ended).toBe(true);
  });

  it("cancel ends the channel, settles with TransferCanceledError, removes the part file and leaves an existing file alone", async () => {
    const ch = new FakeChannel();
    ch.hang = true;
    ch.files.set("/r/big.bin", { data: Buffer.from("0123456789"), mode: 0o644 });
    const dest = path.join(dir, "big.bin");
    await fs.writeFile(dest, "original");
    const controller = new AbortController();
    const progress = vi.fn();

    const done = sftpDownload(channelsFor(ch), "/r/big.bin", dest, progress, controller.signal);
    await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(done).rejects.toBeInstanceOf(TransferCanceledError);
    expect(ch.ended).toBe(true);
    // A step that arrived after the abort neither threw nor reported progress.
    expect(ch.stepsAfterEnd).toBe(1);
    expect(progress).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(dest, "utf-8")).toBe("original");
    await expect(fs.access(dest + PART_SUFFIX)).rejects.toThrow();
  });

  it("still settles if the channel never calls back after a cancel", async () => {
    vi.useFakeTimers();
    try {
      const ch = new FakeChannel();
      ch.files.set("/r/x", { data: Buffer.from("abcd"), mode: 0o644 });
      ch.fastGet.mockImplementation(() => undefined); // never calls back
      const controller = new AbortController();
      const done = sftpDownload(channelsFor(ch), "/r/x", path.join(dir, "x"), () => {}, controller.signal);
      const settled = expect(done).rejects.toBeInstanceOf(TransferCanceledError);
      await vi.advanceTimersByTimeAsync(10);
      controller.abort();
      await vi.advanceTimersByTimeAsync(5_000);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects straight away (without opening a channel) when already aborted", async () => {
    const ch = new FakeChannel();
    const controller = new AbortController();
    controller.abort();
    await expect(
      sftpDownload(channelsFor(ch), "/r/a", path.join(dir, "a"), () => {}, controller.signal),
    ).rejects.toBeInstanceOf(TransferCanceledError);
    expect(ch.fastGet).not.toHaveBeenCalled();
  });
});

describe("sftpUpload", () => {
  it("does not guess where a legacy upload staged a partial through a symlink", async () => {
    const ch = new FakeChannel();
    const data = Buffer.from("source content");
    const src = path.join(dir, "source");
    await fs.writeFile(src, data);
    ch.links.set("/srv/link", "/new/target");
    const resume = {
      transferId: "legacy",
      fingerprint: createHash("sha256").update(data).digest("hex"),
      token: testResumeToken,
      sourceStamp: null,
      destinationStamp: null,
      save: vi.fn(),
    };
    await expect(
      sftpUpload(channelsFor(ch), src, "/srv/link", () => {}, new AbortController().signal, undefined, resume),
    ).rejects.toThrow("original staging location was not recorded");
    expect(ch.createWriteStream).not.toHaveBeenCalled();
  });

  it("reports the original staging path when a destination symlink changes", async () => {
    const ch = new FakeChannel();
    const data = Buffer.from("source content");
    const src = path.join(dir, "source");
    await fs.writeFile(src, data);
    const token = testResumeToken;
    const oldPart = remoteResumePartPath("/old/target", token);
    ch.files.set(oldPart, { data: data.subarray(0, 3), mode: 0o644 });
    ch.links.set("/srv/link", "/new/target");
    const resume = {
      transferId: "symlink-changed",
      fingerprint: createHash("sha256").update(data).digest("hex"),
      token,
      stagedPath: oldPart,
      sourceStamp: null,
      destinationStamp: null,
      save: vi.fn(),
    };

    await expect(
      sftpUpload(channelsFor(ch), src, "/srv/link", () => {}, new AbortController().signal, undefined, resume),
    ).rejects.toThrow(oldPart);
    expect(ch.files.get(oldPart)?.data).toEqual(data.subarray(0, 3));
    expect(ch.createWriteStream).not.toHaveBeenCalled();
  });

  it("reports a mismatched remote partial without deleting it or changing its token", async () => {
    const ch = new FakeChannel();
    const data = Buffer.from("0123456789");
    const source = path.join(dir, "source");
    await fs.writeFile(source, data);
    const token = testResumeToken;
    const part = remoteResumePartPath("/r/a.txt", token);
    ch.files.set(part, { data: Buffer.from("other file"), mode: 0o644 });
    ch.createReadStream.mockImplementation((p: string) => Readable.from([ch.files.get(p)!.data]));
    const resume = {
      transferId: "test",
      fingerprint: createHash("sha256").update(data).digest("hex"),
      token,
      sourceStamp: null,
      destinationStamp: null,
      save: vi.fn(),
    };
    await expect(
      sftpUpload(channelsFor(ch), source, "/r/a.txt", () => {}, new AbortController().signal, undefined, resume),
    ).rejects.toThrow(part);
    expect(ch.files.get(part)?.data.toString()).toBe("other file");
    expect(resume.save).not.toHaveBeenCalled();
  });

  it("uploads to a hidden temp name, copies the old file's permissions, then posix-renames over the target", async () => {
    const ch = new FakeChannel();
    ch.files.set("/srv/run.sh", { data: Buffer.from("old"), mode: 0o755 });
    const src = path.join(dir, "run.sh");
    await fs.writeFile(src, "new script");

    await sftpUpload(channelsFor(ch), src, "/srv/run.sh", () => {}, new AbortController().signal);

    expect(ch.files.get("/srv/run.sh")).toEqual({ data: Buffer.from("new script"), mode: 0o755 });
    const tempPut = ch.calls.find((c) => c.startsWith("put "))!;
    expect(tempPut).toMatch(/^put \/srv\/\.run\.sh\.[0-9a-f]{8}\.nexus-part$/);
    expect(ch.calls.some((c) => c.startsWith("posix-rename"))).toBe(true);
    expect([...ch.files.keys()]).toEqual(["/srv/run.sh"]);
  });

  it("falls back to backup-and-swap when posix-rename isn't offered, removing the backup afterwards", async () => {
    const ch = new FakeChannel();
    ch.posixRename = false;
    ch.files.set("/srv/a.conf", { data: Buffer.from("old"), mode: 0o600 });
    const src = path.join(dir, "a.conf");
    await fs.writeFile(src, "new");

    await sftpUpload(channelsFor(ch), src, "/srv/a.conf", () => {}, new AbortController().signal);

    expect(ch.files.get("/srv/a.conf")?.data.toString()).toBe("new");
    expect(ch.files.get("/srv/a.conf")?.mode).toBe(0o600);
    expect([...ch.files.keys()]).toEqual(["/srv/a.conf"]);
  });

  it("writes through a symlinked target so the link survives", async () => {
    const ch = new FakeChannel();
    ch.files.set("/real/target.txt", { data: Buffer.from("old"), mode: 0o640 });
    ch.links.set("/srv/link.txt", "/real/target.txt");
    const src = path.join(dir, "t.txt");
    await fs.writeFile(src, "new");

    await sftpUpload(channelsFor(ch), src, "/srv/link.txt", () => {}, new AbortController().signal);

    expect(ch.files.get("/real/target.txt")?.data.toString()).toBe("new");
    expect(ch.links.get("/srv/link.txt")).toBe("/real/target.txt");
  });

  describe("over an existing file, in a folder that takes no temp file", () => {
    const upload = async (ch: FakeChannel, dedicated: boolean, remotePath = "/etc/app.conf") => {
      ch.files.set("/etc/app.conf", { data: Buffer.from("old"), mode: 0o664 });
      const src = path.join(dir, "app.conf");
      await fs.writeFile(src, "new");
      const channels: TransferChannels = {
        openDedicated: async () => (dedicated ? (ch as unknown as SftpChannel) : null),
        shared: () => ch as unknown as SftpChannel,
      };
      return sftpUpload(channels, src, remotePath, () => {}, new AbortController().signal);
    };

    it.each([
      ["permission denied", 3],
      ["a plain failure, as for a read-only disk", 4],
    ])("fails and never opens the file for writing (%s)", async (_name, code) => {
      const ch = new FakeChannel();
      ch.fastPut.mockImplementation((_src, _dst, _opts, cb) => cb(Object.assign(new Error("Refused"), { code })));
      const failure = await upload(ch, true).catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(StagedReplaceError);
      expect((failure as Error).message).toMatch(/server's copy is unchanged.*Get write access to that folder/);
      expect(ch.fastPut.mock.calls.map((c) => c[1])).toEqual([expect.stringContaining(".nexus-part")]);
      expect([...ch.files].map(([p, f]) => [p, f.data.toString()])).toEqual([["/etc/app.conf", "old"]]);
    });

    it("does the same on the shared channel, and through a symlink", async () => {
      const ch = new FakeChannel();
      ch.links.set("/srv/link.conf", "/etc/app.conf");
      const opened: string[] = [];
      const createWriteStream = (dst: string) => {
        opened.push(dst);
        return new Writable({
          construct: (cb) => cb(Object.assign(new Error("Permission denied"), { code: 3 })),
          write: (_chunk, _enc, cb) => cb(),
        });
      };
      Object.assign(ch, { createWriteStream });
      await expect(upload(ch, false, "/srv/link.conf")).rejects.toBeInstanceOf(StagedReplaceError);
      expect(opened).toEqual([expect.stringMatching(/^\/etc\/\.app\.conf\..*\.nexus-part$/)]);
      expect(ch.files.get("/etc/app.conf")?.data.toString()).toBe("old");
    });

    it("passes on the server's own error when the upload broke off after the temp file was made", async () => {
      const ch = new FakeChannel();
      ch.fastPut.mockImplementation((_src, dst, _opts, cb) => {
        ch.files.set(dst, { data: Buffer.from("n"), mode: 0o644 });
        cb(Object.assign(new Error("Failure"), { code: 4 }));
      });
      await expect(upload(ch, true)).rejects.toThrow(/^Failure$/);
      expect([...ch.files].map(([p, f]) => [p, f.data.toString()])).toEqual([["/etc/app.conf", "old"]]);
    });
  });

  it("refuses to upload over a folder", async () => {
    const ch = new FakeChannel();
    const src = path.join(dir, "f");
    await fs.writeFile(src, "x");
    await expect(sftpUpload(channelsFor(ch), src, "/srv/dir", () => {}, new AbortController().signal)).rejects.toThrow(
      /folder/,
    );
  });

  it("cancel settles with TransferCanceledError, keeps the original and deletes the partial temp over the shared channel", async () => {
    const dedicated = new FakeChannel();
    const shared = dedicated; // same backing store; the cleanup must go through shared()
    dedicated.hang = true;
    dedicated.files.set("/srv/data.bin", { data: Buffer.from("original"), mode: 0o644 });
    const src = path.join(dir, "data.bin");
    await fs.writeFile(src, "0123456789");
    const controller = new AbortController();
    const progress = vi.fn();
    const sharedUnlink = vi.spyOn(shared, "unlink");

    const done = sftpUpload(channelsFor(dedicated, shared), src, "/srv/data.bin", progress, controller.signal);
    await vi.waitFor(() => expect(progress).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(done).rejects.toBeInstanceOf(TransferCanceledError);
    expect(dedicated.ended).toBe(true);
    expect(dedicated.files.get("/srv/data.bin")?.data.toString()).toBe("original");
    expect([...dedicated.files.keys()]).toEqual(["/srv/data.bin"]);
    expect(sharedUnlink).toHaveBeenCalled();
  });
});

describe("replaceRemote / resolveUploadTarget", () => {
  it("restores the original when the swap's second rename fails", async () => {
    const ch = new FakeChannel();
    ch.posixRename = false;
    ch.files.set("/srv/t", { data: Buffer.from("orig"), mode: 0o644 });
    // No temp file exists, so renaming it into place fails after the original was moved aside.
    await expect(
      replaceRemote(ch as unknown as SftpChannel, "/srv/.t.missing.nexus-part", "/srv/t", true),
    ).rejects.toThrow();
    expect(ch.files.get("/srv/t")?.data.toString()).toBe("orig");
  });

  it("treats a missing target as new", async () => {
    const ch = new FakeChannel();
    expect(await resolveUploadTarget(ch as unknown as SftpChannel, "/srv/new")).toEqual({
      path: "/srv/new",
      mode: null,
      existed: false,
    });
  });
});
