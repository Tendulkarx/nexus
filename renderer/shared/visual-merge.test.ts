import { describe, expect, it } from "vitest";

import { diffLines, mergeThreeWay, resolveMergeConflicts } from "./visual-merge";

describe("visual merge", () => {
  it("finds changed and unchanged line hunks", () => {
    expect(diffLines("a\nb\nc", "a\nx\nc")).toEqual([
      {
        baseStart: 1,
        baseEnd: 2,
        sideStart: 1,
        sideEnd: 2,
        baseLines: ["b"],
        sideLines: ["x"],
      },
    ]);
  });

  it("combines non-overlapping edits", () => {
    const result = mergeThreeWay("a\nb\nc\nd", "a\nB\nc\nd", "a\nb\nC\nd");
    expect(result.text).toBe("a\nB\nC\nd");
    expect(result.conflicts).toEqual([]);
  });

  it("reports unequal overlapping edits as conflicts", () => {
    const result = mergeThreeWay("a\nb\nc", "a\nleft\nc", "a\nright\nc");
    expect(result.conflicts).toHaveLength(1);
    expect(resolveMergeConflicts(result, ["left"])).toBe("a\nleft\nc");
    expect(resolveMergeConflicts(result, ["right"])).toBe("a\nright\nc");
    expect(resolveMergeConflicts(result, ["base"])).toBe("a\nb\nc");
  });

  it("keeps matching edits from both sides", () => {
    const result = mergeThreeWay("a\nb", "a\nsame", "a\nsame");
    expect(result).toEqual({ text: "a\nsame", conflicts: [] });
  });

  it("treats different insertions at the same position as a conflict", () => {
    const result = mergeThreeWay("a\nb", "a\nleft\nb", "a\nright\nb");
    expect(result.conflicts).toHaveLength(1);
    expect(resolveMergeConflicts(result, ["left"])).toBe("a\nleft\nb");
    expect(resolveMergeConflicts(result, ["right"])).toBe("a\nright\nb");
    expect(resolveMergeConflicts(result, ["base"])).toBe("a\nb");
    expect(mergeThreeWay("a\nb", "a\nx\nb", "a\nx\nb").text).toBe("a\nx\nb");
  });

  it("groups transitively overlapping edits without losing unchanged lines", () => {
    const result = mergeThreeWay("a\nb\nc\nd\ne", "a\nL\ne", "a\nB\nc\nD\ne");
    expect(result.conflicts).toHaveLength(1);
    expect(resolveMergeConflicts(result, ["left"])).toBe("a\nL\ne");
    expect(resolveMergeConflicts(result, ["right"])).toBe("a\nB\nc\nD\ne");
    expect(resolveMergeConflicts(result, ["base"])).toBe("a\nb\nc\nd\ne");
  });

  it("preserves CRLF line endings", () => {
    const result = mergeThreeWay("a\r\nb\r\nc", "a\r\nB\r\nc", "a\r\nb\r\nC");
    expect(result.text).toBe("a\r\nB\r\nC");
  });
});
