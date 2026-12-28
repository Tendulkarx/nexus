import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { confirmLoss } from "../quit-flow.js";

import type { BeforeSave } from "./sessions/base-session.js";

const session = {
  info: { sessionId: "s1" },
  download: vi.fn(async (remotePath: string, localPath: string) => {
    await fsp.writeFile(localPath, `contents of ${remotePath}`);
  }),
  putFile: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn(async (_path: string, _max: number): Promise<Buffer> => Buffer.from("")),
};

vi.mock("electron", () => ({ shell: { openPath: vi.fn(async () => "") }, dialog: { showMessageBox: vi.fn() } }));
vi.mock("./ipc-emitter.js", () => ({ emitToRenderer: vi.fn() }));
vi.mock("./session-manager.js", () => ({ sessionManager: { get: vi.fn(() => session) } }));
vi.mock("./safe-open.js", () => ({
  openDownloadedFile: vi.fn(async () => undefined),
  markQuarantined: vi.fn(async () => undefined),
}));

const { EditManager, localNameFor } = await import("./edit-manager.js");
const { contentVersion, MISSING_VERSION } = await import("./remote-version.js");
const { sessionManager } = await import("./session-manager.js");
const { emitToRenderer } = await import("./ipc-emitter.js");
const safeOpen = await import("./safe-open.js");
const { chooseOpenMethod } = await vi.importActual<typeof import("./safe-open.js")>("./safe-open.js");

beforeEach(() => vi.clearAllMocks());

describe("EditManager", () => {
  // Never reports anything: a late event from the real watcher would make an untouched copy look changed.
  const newManager = () =>
    new EditManager(undefined, () => ({ on: vi.fn(), close: vi.fn() }) as unknown as fs.FSWatcher);

  it("gives files with the same name their own temp folders, quarantines and opens them safely", async () => {
    const manager = newManager();
    await manager.open("s1", "/etc/a/default.conf");
    await manager.open("s1", "/etc/b/default.conf");

    const [first, second] = manager.openTempPaths();
    expect(first).not.toBe(second);
    expect(fs.readFileSync(first!, "utf-8")).toBe("contents of /etc/a/default.conf");
    expect(fs.readFileSync(second!, "utf-8")).toBe("contents of /etc/b/default.conf");
    expect(safeOpen.markQuarantined).toHaveBeenCalledTimes(2);
    expect(safeOpen.openDownloadedFile).toHaveBeenCalledWith(first);
    manager.closeForSession("s1");
  });

  it("deletes temp files when the session closes", async () => {
    const manager = newManager();
    await manager.open("s1", "/srv/x.txt");
    const [temp] = manager.openTempPaths();
    expect(fs.existsSync(temp!)).toBe(true);
    manager.closeForSession("s1");
    expect(fs.existsSync(temp!)).toBe(false);
    expect(manager.openTempPaths()).toEqual([]);
  });

  it("deletes the temp folder if the download fails", async () => {
    session.download.mockRejectedValueOnce(new Error("Permission denied"));
    const manager = newManager();
    await expect(manager.open("s1", "/root/secret")).rejects.toThrow(/Permission denied/);
    expect(manager.openTempPaths()).toEqual([]);
  });

  it("never uses a server name that isn't a plain file name", () => {
    expect(localNameFor("/srv/notes.txt")).toBe("notes.txt");
    expect(localNameFor("/")).toBe("file");
    expect(localNameFor("/srv/..")).toBe("file");
  });
});

describe("chooseOpenMethod", () => {
  it.each([
    "run.command",
    "x.terminal",
    "Thing.app",
    "a.tool",
    "f.fileloc",
    "l.webloc",
    "i.inetloc",
    "w.workflow",
    "s.scpt",
    "s.applescript",
    "p.pkg",
    "j.jar",
    "page.html",
    "script.py",
    "feed.xml",
    "noext",
  ])("sends %s to the text editor", (name) => {
    expect(chooseOpenMethod(name)).toBe("text-editor");
  });

  it.each(["notes.txt", "README.md", "photo.JPG", "doc.pdf", "config.yaml"])(
    "opens %s with its default app",
    (name) => {
      expect(chooseOpenMethod(name)).toBe("default-app");
    },
  );
});

describe("quickOpen", () => {
  const open = (data: Buffer) => {
    session.readFile.mockResolvedValueOnce(data);
    return new EditManager().quickOpen("s1", "/f");
  };

  it("returns the text with its version", async () => {
    expect(await open(Buffer.from("a\r\nb"))).toEqual({
      status: "ok",
      text: "a\r\nb",
      version: contentVersion(Buffer.from("a\r\nb")),
    });
  });

  it("refuses files a text round trip would damage", async () => {
    expect(await open(Buffer.from([0x61, 0]))).toEqual({ status: "unsupported", reason: "binary" });
    expect(await open(Buffer.from([0x63, 0x61, 0x66, 0xe9]))).toEqual({ status: "unsupported", reason: "encoding" });
    expect(await open(Buffer.alloc(256 * 1024, "a"))).toEqual({ status: "unsupported", reason: "too-large" });
  });
});

describe("quickSave", () => {
  const manager = new EditManager();
  const base = contentVersion(Buffer.from("old"));
  const save = (content: string, expected = base, unverified = false) =>
    manager.quickSave("s1", "/srv/app.conf", content, expected, unverified);

  it("uploads through putFile when the server still has the expected version, and removes its scratch file", async () => {
    session.readFile.mockResolvedValueOnce(Buffer.from("old"));
    let uploaded = "";
    session.putFile.mockImplementationOnce(async (local: string) => {
      uploaded = local;
      expect(fs.readFileSync(local, "utf-8")).toBe("new text");
    });
    expect(await save("new text")).toEqual({ status: "saved", version: contentVersion(Buffer.from("new text")) });
    expect(session.putFile).toHaveBeenCalledWith(uploaded, "/srv/app.conf", expect.any(Function));
    expect(fs.existsSync(uploaded)).toBe(false);
  });

  it("uploads nothing when the file changed, and a confirmed overwrite covers only the version that was shown", async () => {
    const theirs = contentVersion(Buffer.from("theirs"));
    session.readFile.mockResolvedValueOnce(Buffer.from("theirs"));
    expect(await save("mine")).toEqual({
      status: "conflict",
      conflict: { reason: "changed", currentVersion: theirs },
    });

    session.readFile.mockResolvedValueOnce(Buffer.from("theirs again"));
    expect((await save("mine", theirs)).status).toBe("conflict");
    expect(session.putFile).not.toHaveBeenCalled();

    session.readFile.mockResolvedValueOnce(Buffer.from("theirs"));
    expect((await save("mine", theirs)).status).toBe("saved");
    expect(session.putFile).toHaveBeenCalledTimes(1);
  });

  /** An upload during which the server's copy becomes `now`; like the sessions, it replaces only if the check passes. */
  function uploadWhile(now: () => Promise<Buffer>) {
    const replaced = vi.fn();
    session.putFile.mockImplementationOnce(async (_local: string, _remote: string, check: BeforeSave) => {
      await check({ readFile: now, fetch: vi.fn() });
      replaced();
    });
    return replaced;
  }

  it("doesn't replace a file that changed while the save was uploading", async () => {
    session.readFile.mockResolvedValueOnce(Buffer.from("old"));
    const replaced = uploadWhile(async () => Buffer.from("theirs"));
    expect(await save("mine")).toEqual({
      status: "conflict",
      conflict: { reason: "changed", currentVersion: contentVersion(Buffer.from("theirs")) },
    });
    expect(replaced).not.toHaveBeenCalled();
  });

  it("doesn't replace a file that can't be checked again after uploading, unless that was agreed to", async () => {
    const refused = async () => {
      throw Object.assign(new Error("550 Failed to open file."), { code: 550 });
    };
    session.readFile.mockResolvedValueOnce(Buffer.from("old"));
    const replaced = uploadWhile(refused);
    expect(await save("mine")).toMatchObject({ status: "conflict", conflict: { reason: "unverified" } });
    expect(replaced).not.toHaveBeenCalled();

    session.readFile.mockImplementationOnce(refused);
    const agreed = uploadWhile(refused);
    expect((await save("mine", base, true)).status).toBe("saved");
    expect(agreed).toHaveBeenCalled();
  });

  it("asks before recreating a deleted file", async () => {
    const gone = Object.assign(new Error("No such file"), { code: 2 });
    session.readFile.mockRejectedValueOnce(gone);
    expect(await save("mine")).toEqual({
      status: "conflict",
      conflict: { reason: "missing", currentVersion: MISSING_VERSION },
    });
    session.readFile.mockRejectedValueOnce(gone);
    expect((await save("mine", MISSING_VERSION)).status).toBe("saved");
  });

  it("asks when the version can't be read (FTP's 550), and that answer never covers a version that can", async () => {
    const refused = Object.assign(new Error("550 Failed to open file."), { code: 550 });
    session.readFile.mockRejectedValueOnce(refused);
    expect(await save("mine")).toEqual({
      status: "conflict",
      conflict: { reason: "unverified", currentVersion: null, detail: "550 Failed to open file." },
    });
    session.readFile.mockResolvedValueOnce(Buffer.from("theirs"));
    expect((await save("mine", base, true)).status).toBe("conflict");
    expect(session.putFile).not.toHaveBeenCalled();

    session.readFile.mockRejectedValueOnce(refused);
    expect((await save("mine", base, true)).status).toBe("saved");
  });

  it("treats a file that outgrew the check as changed", async () => {
    session.readFile.mockImplementationOnce(async (_p, max) => Buffer.alloc(max, "x"));
    expect(await save("mine")).toEqual({ status: "conflict", conflict: { reason: "changed", currentVersion: null } });
  });

  it("reports success without uploading when an earlier save had already landed", async () => {
    session.readFile.mockResolvedValueOnce(Buffer.from("mine"));
    expect((await save("mine")).status).toBe("saved");
    expect(session.putFile).not.toHaveBeenCalled();
  });

  it("fails, rather than offering to overwrite, when the connection dropped during the check", async () => {
    session.readFile.mockRejectedValueOnce(new Error("socket closed"));
    vi.mocked(sessionManager.get)
      .mockImplementationOnce(() => session as never)
      .mockImplementationOnce(() => {
        throw new Error("No active session");
      });
    await expect(save("mine")).rejects.toThrow("No active session");
  });
});

/**
 * Nothing here waits on the OS or the clock: the file watcher is a stand-in the test fires itself (real file events come
 * late, or never in a sandbox, which used to time these tests out), the save debounce runs on a fake timer, and uploads
 * are awaited.
 */
describe("external editor saves", () => {
  const prompts = { confirmOverwrite: vi.fn(async () => false), reportKept: vi.fn() };
  const DEBOUNCE_MS = 400;
  let server = "";
  let kept: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    prompts.confirmOverwrite.mockReset().mockResolvedValue(false);
    session.putFile.mockReset().mockResolvedValue(undefined);
    kept = [];
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const temp of kept) await fsp.rm(path.dirname(temp), { recursive: true, force: true });
  });

  async function editExternally() {
    server = "original";
    session.download.mockImplementation(async (_remote, local) => fsp.writeFile(local, server));
    const listeners = new Map<string, (event: string, filename: string | null) => void>();
    const manager = new EditManager(prompts, (dir, listener) => {
      listeners.set(dir, listener);
      return { on: vi.fn(), close: () => listeners.delete(dir) } as unknown as fs.FSWatcher;
    });
    await manager.open("s1", "/srv/app.conf");
    const temp = manager.openTempPaths()[0]!;
    kept.push(temp);
    /** The editor has written the file; Nexus hasn't heard yet. */
    const write = (text: string) => fsp.writeFile(temp, text);
    const report = () => listeners.get(path.dirname(temp))?.("change", "app.conf");
    /** Starts the upload of a reported save. */
    const startUpload = () => vi.advanceTimersByTime(DEBOUNCE_MS);
    const save = async (text: string) => {
      await write(text);
      report();
      startUpload();
      await manager.uploadsSettled();
    };
    return { manager, temp, write, report, startUpload, save };
  }

  it("uploads without asking while the server's copy is unchanged", async () => {
    const { manager, save } = await editExternally();
    await save("mine");
    expect(session.putFile).toHaveBeenCalledTimes(1);
    expect(prompts.confirmOverwrite).not.toHaveBeenCalled();
    expect(manager.reviewUnsynced().size).toBe(0);
  });

  it("uploads nothing over a remote change unless the user agrees, and keeps the copy when the session ends", async () => {
    const { manager, temp, save } = await editExternally();
    server = "theirs";
    await save("mine");
    expect(emitToRenderer).toHaveBeenCalledWith("edit:error", expect.anything());
    expect(prompts.confirmOverwrite).toHaveBeenCalledWith(
      "app.conf",
      "/srv/app.conf",
      expect.objectContaining({ reason: "changed" }),
    );
    expect(session.putFile).not.toHaveBeenCalled();
    expect(manager.reviewUnsynced().size).toBe(1);

    manager.closeForSession("s1");
    expect(prompts.reportKept).toHaveBeenCalledWith("app.conf", temp);
    expect(fs.readFileSync(temp, "utf-8")).toBe("mine");
  });

  it("asks before replacing a file that changed, or became unreadable, during the upload", async () => {
    const { save } = await editExternally();
    const replaced = vi.fn();
    const uploadThen = (fetch: (remote: string, local: string) => Promise<void>) =>
      session.putFile.mockImplementationOnce(async (_l: string, _r: string, check: BeforeSave) => {
        await check({ readFile: vi.fn(), fetch });
        replaced();
      });
    const fetchServer = (_remote: string, local: string) => fsp.writeFile(local, server);
    uploadThen(async (remote, local) => {
      server = "theirs";
      await fetchServer(remote, local);
    });
    uploadThen(async () => {
      throw new Error("550 Failed to open file.");
    });
    uploadThen(fetchServer);
    const replacedWhenAsked: number[] = [];
    prompts.confirmOverwrite.mockImplementation(async () => {
      replacedWhenAsked.push(replaced.mock.calls.length);
      return true;
    });
    await save("mine");
    expect(replacedWhenAsked).toEqual([0, 0]);
    expect(replaced).toHaveBeenCalledTimes(1);
    expect(prompts.confirmOverwrite.mock.calls.map((c) => (c as unknown[])[2])).toEqual([
      expect.objectContaining({ reason: "changed" }),
      expect.objectContaining({ reason: "unverified" }),
    ]);
  });

  it("asks again if the server's copy changes while the question is open", async () => {
    const { save } = await editExternally();
    server = "theirs";
    prompts.confirmOverwrite.mockImplementationOnce(async () => {
      server = "theirs again";
      return true;
    });
    prompts.confirmOverwrite.mockImplementationOnce(async () => true);
    await save("mine");
    expect(session.putFile).toHaveBeenCalledTimes(1);
    expect(prompts.confirmOverwrite).toHaveBeenCalledTimes(2);
  });

  it("uploads a save made during an upload afterwards, never at the same time", async () => {
    const { manager, write, report, startUpload, save } = await editExternally();
    const uploads: string[] = [];
    let running = 0;
    session.putFile.mockImplementation(async (local: string) => {
      expect(++running).toBe(1);
      const text = await fsp.readFile(local, "utf-8");
      if (uploads.length === 0) {
        await write("second save");
        report();
        startUpload();
      }
      uploads.push(text);
      server = text;
      running--;
    });
    await save("first");
    expect(uploads).toEqual(["first", "second save"]);
    expect(manager.reviewUnsynced().size).toBe(0);
  });

  it("keeps the copy when the session ends before the save was even noticed", async () => {
    const { manager, temp, write } = await editExternally();
    await write("mine");
    manager.closeForSession("s1");
    expect(prompts.reportKept).toHaveBeenCalledWith("app.conf", temp);
    expect(fs.readFileSync(temp, "utf-8")).toBe("mine");
  });

  /** The moment in a save by rename when the original is gone and only `suffixes` of it are there. */
  async function catchMidRename(temp: string, ...suffixes: string[]) {
    for (const suffix of suffixes) await fsp.writeFile(temp + suffix, `mine${suffix}`);
    await fsp.rm(temp);
  }

  it("keeps a save by rename that's caught half-way when the session ends, and says where it is", async () => {
    const { manager, temp } = await editExternally();
    await catchMidRename(temp, ".new");
    manager.closeForSession("s1");
    expect(fs.readFileSync(`${temp}.new`, "utf-8")).toBe("mine.new");
    expect(prompts.reportKept.mock.calls).toEqual([["app.conf", `${temp}.new`]]);
    await fsp.rename(`${temp}.new`, temp); // the editor can still finish
  });

  it("points at the folder when both a replacement and a backup are there", async () => {
    const { manager, temp } = await editExternally();
    await catchMidRename(temp, ".new", "~");
    manager.closeForSession("s1");
    expect(fs.readdirSync(path.dirname(temp)).sort()).toEqual(["app.conf.new", "app.conf~"]);
    expect(prompts.reportKept.mock.calls).toEqual([["app.conf", path.dirname(temp)]]);
  });

  it.each([
    ["an untouched copy", false],
    ["an uploaded copy", true],
  ])("keeps a replacement written beside %s when the session ends, and says where it is", async (_name, upload) => {
    const { manager, temp, save } = await editExternally();
    if (upload) await save("uploaded");
    await fsp.writeFile(`${temp}.new`, "mine");
    manager.closeForSession("s1");
    expect(prompts.reportKept.mock.calls).toEqual([["app.conf", `${temp}.new`]]);
    expect(fs.readFileSync(`${temp}.new`, "utf-8")).toBe("mine");
    expect(fs.existsSync(temp)).toBe(true); // left in place for the editor to replace
  });

  it("points at the folder when the copy and a file beside it both have changes", async () => {
    const { manager, temp, write } = await editExternally();
    await write("mine");
    await fsp.writeFile(`${temp}.new`, "mine, and more");
    manager.closeForSession("s1");
    expect(prompts.reportKept.mock.calls).toEqual([["app.conf", path.dirname(temp)]]);
    expect(fs.readFileSync(temp, "utf-8")).toBe("mine");
    expect(fs.readFileSync(`${temp}.new`, "utf-8")).toBe("mine, and more");
  });

  it("doesn't keep a synced copy for Finder's .DS_Store", async () => {
    const { manager, temp } = await editExternally();
    await fsp.writeFile(path.join(path.dirname(temp), ".DS_Store"), "");
    manager.closeForSession("s1");
    expect(fs.existsSync(path.dirname(temp))).toBe(false);
    expect(prompts.reportKept).not.toHaveBeenCalled();
  });

  it("removes the folder when the session ends after an upload, or with nothing left in it", async () => {
    const uploaded = await editExternally();
    await uploaded.save("mine");
    uploaded.manager.closeForSession("s1");
    expect(fs.existsSync(path.dirname(uploaded.temp))).toBe(false);

    const emptied = await editExternally();
    await fsp.rm(emptied.temp);
    emptied.manager.closeForSession("s1");
    expect(fs.existsSync(path.dirname(emptied.temp))).toBe(false);
    expect(prompts.reportKept).not.toHaveBeenCalled();
  });

  describe("when quitting", () => {
    /** The quit question with the given answers; each can do something while it's open. */
    async function quit(manager: InstanceType<typeof EditManager>, ...answers: (() => Promise<boolean>)[]) {
      const asked: number[] = [];
      const confirmed = await confirmLoss({
        look: () => manager.reviewUnsynced(),
        ask: async (review) => {
          asked.push(review.size);
          return answers.shift()!();
        },
        commit: (review) => manager.beginQuit(review),
      });
      return { asked, confirmed };
    }
    const yes = async () => true;

    it("asks again about a save that arrived while the question was open, before its file event did", async () => {
      const { manager, temp, write } = await editExternally();
      const saveThenAgree = async () => {
        await write("mine");
        return true;
      };
      const cancel = async () => {
        expect(fs.readFileSync(temp, "utf-8")).toBe("mine");
        return false;
      };
      expect(await quit(manager, saveThenAgree, cancel)).toEqual({ asked: [0, 1], confirmed: false });
      expect(fs.readFileSync(temp, "utf-8")).toBe("mine");
      expect(manager.openTempPaths()).toEqual([temp]); // still watched after cancelling

      expect(await quit(manager, yes)).toEqual({ asked: [1], confirmed: true });
      expect(manager.finishQuit()).toEqual([]);
      expect(fs.existsSync(temp)).toBe(false);
    });

    it("asks again when a copy the user agreed to lose is saved once more", async () => {
      const { manager, temp, write } = await editExternally();
      await write("mine");
      const saveMore = async () => {
        await write("mine, and more");
        return true;
      };
      expect(await quit(manager, saveMore, yes)).toEqual({ asked: [1, 1], confirmed: true });
      expect(manager.finishQuit()).toEqual([]);
      expect(fs.existsSync(temp)).toBe(false);
    });

    it("closes none of the edits if one has changes nobody was asked about", async () => {
      const { manager, temp, write } = await editExternally();
      await manager.open("s1", "/srv/other.conf");
      const other = manager.openTempPaths()[1]!;
      kept.push(other);
      const review = manager.reviewUnsynced();
      await write("mine");
      expect(manager.beginQuit(review)).toBe(false);
      expect([temp, other].map((p) => fs.existsSync(p))).toEqual([true, true]);
    });

    it("needs no second question when the upload finished meanwhile", async () => {
      const { manager, write, report, startUpload } = await editExternally();
      await write("mine");
      const upload = async () => {
        report();
        startUpload();
        await manager.uploadsSettled();
        return true;
      };
      expect(await quit(manager, upload)).toEqual({ asked: [1], confirmed: true });
    });

    it.each([
      ["a copy the user agreed to lose", "mine"],
      ["a copy that had no changes", null],
    ])("keeps %s when it's saved after the answer, and says where", async (_name, before) => {
      const { manager, temp, write, report, startUpload } = await editExternally();
      if (before) await write(before);
      expect((await quit(manager, yes)).confirmed).toBe(true);
      expect(fs.existsSync(temp)).toBe(true); // an editor can still save while connections close

      await write("saved after the answer");
      report();
      startUpload();
      manager.closeForSession("s1"); // as closing the connections does
      expect(session.putFile).not.toHaveBeenCalled();
      expect(prompts.reportKept).not.toHaveBeenCalled();

      expect(manager.finishQuit()).toEqual([{ name: "app.conf", path: temp }]);
      expect(fs.readFileSync(temp, "utf-8")).toBe("saved after the answer");
      expect(manager.finishQuit()).toEqual([]); // the second will-quit, once that's been read
      expect(fs.existsSync(temp)).toBe(true);
    });

    it.each([
      ["after the answer", yes],
      ["when nobody was asked", null],
    ])("keeps a save by rename that's caught half-way %s, and reports the file that's there", async (_name, answer) => {
      const { manager, temp } = await editExternally();
      if (answer) await quit(manager, answer);
      await catchMidRename(temp, ".new");
      if (!answer) manager.beginQuit(null);
      expect(manager.finishQuit()).toEqual([{ name: "app.conf", path: `${temp}.new` }]);
      expect(fs.readFileSync(`${temp}.new`, "utf-8")).toBe("mine.new");
    });

    it.each([
      ["after the answer", yes],
      ["when nobody was asked", null],
    ])("keeps a replacement beside a synced copy %s, and reports it", async (_name, answer) => {
      const { manager, temp } = await editExternally();
      if (answer) await quit(manager, answer);
      await fsp.writeFile(`${temp}.new`, "mine");
      if (!answer) manager.beginQuit(null);
      expect(manager.finishQuit()).toEqual([{ name: "app.conf", path: `${temp}.new` }]);
      expect(fs.readFileSync(`${temp}.new`, "utf-8")).toBe("mine");
    });

    it("asks about a replacement beside a synced copy, and again if it changes, then deletes what was agreed", async () => {
      const { manager, temp } = await editExternally();
      // In a folder of its own, as macOS apps do: writing to the file doesn't touch that folder's stamp.
      const replacement = path.join(`${temp}.sb-1`, "app.conf");
      await fsp.mkdir(path.dirname(replacement));
      await fsp.writeFile(replacement, "mine");
      const saveMore = async () => {
        await fsp.writeFile(replacement, "mine, and more");
        return true;
      };
      expect(await quit(manager, saveMore, yes)).toEqual({ asked: [1, 1], confirmed: true });
      expect(manager.finishQuit()).toEqual([]);
      expect(fs.existsSync(path.dirname(temp))).toBe(false);
    });

    it("opens nothing more once the quit is confirmed, even a download already under way", async () => {
      const { manager, temp } = await editExternally();
      session.download.mockImplementationOnce(async (_remote, local) => {
        await fsp.writeFile(local, "late");
        manager.beginQuit(manager.reviewUnsynced());
      });
      await expect(manager.open("s1", "/srv/late.conf")).rejects.toThrow(/quitting/);
      await expect(manager.open("s1", "/srv/later.conf")).rejects.toThrow(/quitting/);
      expect(manager.openTempPaths()).toEqual([temp]);
    });

    it("keeps changed copies and says where when the quit is called off after the answer", async () => {
      const { manager, temp, write } = await editExternally();
      await write("mine");
      await quit(manager, yes);
      manager.closeForSession("s1");
      manager.cancelQuit();
      expect(prompts.reportKept).toHaveBeenCalledWith("app.conf", temp);
      expect(fs.readFileSync(temp, "utf-8")).toBe("mine");
      expect(manager.finishQuit()).toEqual([]);
    });

    it("quitting without an answer deletes unchanged copies and keeps changed ones", async () => {
      const { manager, temp, write } = await editExternally();
      await manager.open("s1", "/srv/other.conf");
      const other = manager.openTempPaths()[1]!;
      await write("mine");
      manager.beginQuit(null);
      expect(manager.finishQuit()).toEqual([{ name: "app.conf", path: temp }]);
      expect(fs.readFileSync(temp, "utf-8")).toBe("mine");
      expect(fs.existsSync(other)).toBe(false);
    });
  });
});
