import * as fs from "fs";
import * as fsp from "fs/promises";

import { beforeEach, describe, expect, it, vi } from "vitest";

const session = {
  info: { sessionId: "s1" },
  download: vi.fn(async (remotePath: string, localPath: string) => {
    await fsp.writeFile(localPath, `contents of ${remotePath}`);
  }),
  putFile: vi.fn().mockResolvedValue(undefined),
};

vi.mock("electron", () => ({ shell: { openPath: vi.fn(async () => "") } }));
vi.mock("./ipc-emitter.js", () => ({ emitToRenderer: vi.fn() }));
vi.mock("./session-manager.js", () => ({ sessionManager: { get: vi.fn(() => session) } }));
vi.mock("./safe-open.js", () => ({
  openDownloadedFile: vi.fn(async () => undefined),
  markQuarantined: vi.fn(async () => undefined),
}));

const { EditManager, localNameFor } = await import("./edit-manager.js");
const safeOpen = await import("./safe-open.js");
const { chooseOpenMethod } = await vi.importActual<typeof import("./safe-open.js")>("./safe-open.js");

beforeEach(() => vi.clearAllMocks());

describe("EditManager", () => {
  it("gives files with the same name their own temp folders, quarantines and opens them safely", async () => {
    const manager = new EditManager();
    await manager.open("s1", "/etc/a/default.conf");
    await manager.open("s1", "/etc/b/default.conf");

    const [first, second] = manager.openTempPaths();
    expect(first).not.toBe(second);
    expect(fs.readFileSync(first!, "utf-8")).toBe("contents of /etc/a/default.conf");
    expect(fs.readFileSync(second!, "utf-8")).toBe("contents of /etc/b/default.conf");
    expect(safeOpen.markQuarantined).toHaveBeenCalledTimes(2);
    expect(safeOpen.openDownloadedFile).toHaveBeenCalledWith(first);
    manager.closeAll();
  });

  it("deletes temp files when the session closes", async () => {
    const manager = new EditManager();
    await manager.open("s1", "/srv/x.txt");
    const [temp] = manager.openTempPaths();
    expect(fs.existsSync(temp!)).toBe(true);
    manager.closeForSession("s1");
    expect(fs.existsSync(temp!)).toBe(false);
    expect(manager.openTempPaths()).toEqual([]);
  });

  it("deletes the temp folder if the download fails", async () => {
    session.download.mockRejectedValueOnce(new Error("Permission denied"));
    const manager = new EditManager();
    await expect(manager.open("s1", "/root/secret")).rejects.toThrow(/Permission denied/);
    expect(manager.openTempPaths()).toEqual([]);
  });

  it("quickSave uploads through putFile and removes its scratch file", async () => {
    const manager = new EditManager();
    let uploaded = "";
    session.putFile.mockImplementationOnce(async (local: string) => {
      uploaded = local;
      expect(fs.readFileSync(local, "utf-8")).toBe("new text");
    });
    await manager.quickSave("s1", "/srv/app.conf", "new text");
    expect(session.putFile).toHaveBeenCalledWith(uploaded, "/srv/app.conf");
    expect(fs.existsSync(uploaded)).toBe(false);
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
