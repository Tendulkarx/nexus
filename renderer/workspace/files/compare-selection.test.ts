import { describe, expect, it } from "vitest";

import type { FsEntry } from "@shared/ipc-contract";
import { compareRequest } from "./compare-selection";

function file(path: string, isDir = false): FsEntry {
  return { name: path, path, isDir, size: 1, mtime: 1 };
}

describe("compareRequest", () => {
  it("uses two selected local files in selection order", () => {
    expect(compareRequest([file("/left"), file("/right")], "local", [], "s")).toEqual([
      { path: "/left" },
      { path: "/right" },
    ]);
  });

  it("puts the local file on the left whichever pane was clicked", () => {
    const expected = [{ path: "/local" }, { path: "/remote", sessionId: "s" }];
    expect(compareRequest([file("/remote")], "remote", [file("/local")], "s")).toEqual(expected);
    expect(compareRequest([file("/local")], "local", [file("/remote")], "s")).toEqual(expected);
  });

  it("refuses folders and ambiguous selections", () => {
    expect(compareRequest([file("/folder", true), file("/file")], "local", [], "s")).toBeNull();
    expect(compareRequest([file("/local")], "local", [file("/remote"), file("/other")], "s")).toBeNull();
    expect(compareRequest([file("/remote")], "remote", [], "s")).toBeNull();
  });
});
