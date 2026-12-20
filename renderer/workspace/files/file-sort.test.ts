import { describe, it, expect } from "vitest";

import type { FsEntry } from "@shared/ipc-contract";

import { indexByPath, normalizeSort, sortEntries, toggleSort, visibleEntries } from "./file-sort.js";

const entry = (name: string, isDir = false, size = 0, mtime = 0): FsEntry => ({
  name,
  path: `/x/${name}`,
  isDir,
  size,
  mtime,
});

describe("sortEntries", () => {
  it("puts folders first and orders numbers naturally, ignoring case", () => {
    const sorted = sortEntries([
      entry("file10.txt"),
      entry("b"),
      entry("Zeta", true),
      entry("file9.txt"),
      entry("alpha", true),
      entry("B.txt"),
    ]).map((e) => e.name);
    expect(sorted).toEqual(["alpha", "Zeta", "b", "B.txt", "file9.txt", "file10.txt"]);
  });

  it("is deterministic for names that differ only in case, and doesn't mutate its input", () => {
    const input = [entry("readme"), entry("README")];
    expect(sortEntries(input).map((e) => e.name)).toEqual(["README", "readme"]);
    expect(sortEntries([...input].reverse()).map((e) => e.name)).toEqual(["README", "readme"]);
    expect(input.map((e) => e.name)).toEqual(["readme", "README"]);
  });

  it("sorts by size, date and kind in either direction, folders still first", () => {
    const list = [
      entry("big.zip", false, 900, 1),
      entry("dir", true, 4096, 9),
      entry("small.txt", false, 10, 5),
      entry("mid.png", false, 300, 3),
    ];
    const names = (key: "size" | "modified" | "kind", direction: "asc" | "desc") =>
      sortEntries(list, { key, direction }).map((e) => e.name);
    expect(names("size", "desc")).toEqual(["dir", "big.zip", "mid.png", "small.txt"]);
    expect(names("size", "asc")).toEqual(["dir", "small.txt", "mid.png", "big.zip"]);
    expect(names("modified", "desc")).toEqual(["dir", "small.txt", "mid.png", "big.zip"]);
    // "Plain Text" < "PNG Image" < "ZIP Archive"
    expect(names("kind", "asc")).toEqual(["dir", "small.txt", "mid.png", "big.zip"]);
  });

  it("breaks ties by name ascending, and reverses names for name descending", () => {
    const list = [entry("b", false, 1), entry("a", false, 1), entry("c", false, 1)];
    expect(sortEntries(list, { key: "size", direction: "desc" }).map((e) => e.name)).toEqual(["a", "b", "c"]);
    expect(sortEntries(list, { key: "name", direction: "desc" }).map((e) => e.name)).toEqual(["c", "b", "a"]);
  });

  it("flips the same column and starts size and date newest/biggest first", () => {
    expect(toggleSort({ key: "name", direction: "asc" }, "name")).toEqual({ key: "name", direction: "desc" });
    expect(toggleSort({ key: "name", direction: "asc" }, "size")).toEqual({ key: "size", direction: "desc" });
    expect(toggleSort({ key: "size", direction: "desc" }, "kind")).toEqual({ key: "kind", direction: "asc" });
  });

  it("normalises a stored sort order", () => {
    expect(normalizeSort({ key: "modified", direction: "desc" })).toEqual({ key: "modified", direction: "desc" });
    expect(normalizeSort({ key: "colour", direction: 3 })).toEqual({ key: "name", direction: "asc" });
    expect(normalizeSort(null)).toEqual({ key: "name", direction: "asc" });
  });

  it("hides dotfiles unless shown, and filters by name", () => {
    const list = [entry(".env"), entry("app.js"), entry("README.md")];
    expect(visibleEntries(list, false).map((e) => e.name)).toEqual(["app.js", "README.md"]);
    expect(visibleEntries(list, true)).toBe(list);
    expect(visibleEntries(list, true, "E").map((e) => e.name)).toEqual([".env", "README.md"]);
  });

  it("indexes entries by path for selection actions", () => {
    const map = indexByPath([entry("a"), entry("b", true)]);
    expect(map.get("/x/b")?.isDir).toBe(true);
    expect(map.size).toBe(2);
  });
});
