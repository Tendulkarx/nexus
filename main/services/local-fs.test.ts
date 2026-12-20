import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const trashItem = vi.fn(async (_p: string) => undefined);
vi.mock("electron", () => ({ shell: { trashItem: (p: string) => trashItem(p) } }));

const { LocalFsService } = await import("./local-fs.js");

let dir: string;
beforeEach(async () => {
  trashItem.mockReset().mockResolvedValue(undefined);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-local-fs-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("LocalFsService", () => {
  it("lists every entry with types, following symlinks for isDir", async () => {
    await fs.mkdir(path.join(dir, "sub"));
    for (let i = 0; i < 100; i++) await fs.writeFile(path.join(dir, `f${i}.txt`), "x");
    await fs.symlink(path.join(dir, "sub"), path.join(dir, "link"));
    await fs.symlink(path.join(dir, "missing"), path.join(dir, "broken"));

    const listing = await new LocalFsService().list(dir);
    const byName = new Map(listing.entries.map((e) => [e.name, e]));
    expect(listing.entries).toHaveLength(103);
    expect(byName.get("sub")).toMatchObject({ isDir: true, symlink: false });
    expect(byName.get("link")).toMatchObject({ isDir: true, symlink: true });
    expect(byName.get("broken")).toMatchObject({ isDir: false, symlink: true });
    expect(byName.get("f7.txt")).toMatchObject({ isDir: false, size: 1, permissions: expect.any(String) });
  });

  it("deletes by moving to the Bin", async () => {
    const target = path.join(dir, "a.txt");
    await fs.writeFile(target, "x");
    await new LocalFsService().delete(target, false);
    expect(trashItem).toHaveBeenCalledWith(target);
  });

  it("refuses rather than permanently deleting when the Bin isn't available", async () => {
    const target = path.join(dir, "keep");
    await fs.mkdir(target);
    trashItem.mockRejectedValue(new Error("No Bin on this volume"));
    await expect(new LocalFsService().delete(target, true)).rejects.toThrow(/Couldn't move "keep" to the Bin/);
    expect((await fs.stat(target)).isDirectory()).toBe(true);
  });
});
