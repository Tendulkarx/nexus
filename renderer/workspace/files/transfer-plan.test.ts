import { describe, it, expect } from "vitest";

import type { TransferConflict } from "@shared/ipc-contract";

import { baseName, keepBothName, pairConflicts, planTransfers, type TransferSource } from "./transfer-plan.js";

const src = (name: string, isDir = false): TransferSource => ({ path: `/Users/me/${name}`, name, isDir });
const conflict = (target: string, isDir = false): TransferConflict => ({ target, size: 1, mtime: 1, isDir });

describe("keepBothName", () => {
  it("numbers before the extension, keeping compound ones together", () => {
    expect(keepBothName("report.pdf", new Set(["report.pdf"]))).toBe("report (2).pdf");
    expect(keepBothName("site.tar.gz", new Set())).toBe("site (2).tar.gz");
    expect(keepBothName(".bashrc", new Set())).toBe(".bashrc (2)");
    expect(keepBothName("my.folder", new Set(), true)).toBe("my.folder (2)");
  });

  it("skips names already taken (case-insensitively) and counts on from an existing number", () => {
    expect(keepBothName("a.txt", new Set(["a (2).txt", "A (3).TXT"]))).toBe("a (4).txt");
    expect(keepBothName("a (2).txt", new Set())).toBe("a (3).txt");
  });
});

describe("planTransfers", () => {
  const request = { destDir: "/srv", items: [src("a.txt"), src("b.txt"), src("c.txt")] };
  const conflicts = [conflict("/srv/a.txt"), conflict("/srv/c.txt")];

  it("passes non-conflicting items straight through, in order", () => {
    const plan = planTransfers(request, [], { choices: new Map() });
    expect(plan.map((p) => p.target)).toEqual(["/srv/a.txt", "/srv/b.txt", "/srv/c.txt"]);
  });

  it("applies per-item choices", () => {
    const plan = planTransfers(request, conflicts, {
      choices: new Map([
        ["/srv/a.txt", "replace"],
        ["/srv/c.txt", "keepBoth"],
      ]),
    });
    expect(plan.map((p) => p.target)).toEqual(["/srv/a.txt", "/srv/b.txt", "/srv/c (2).txt"]);
    expect(plan[2].targetName).toBe("c (2).txt");
    expect(plan[2].source.name).toBe("c.txt");
  });

  it("uses the apply-to-all answer for conflicts without their own, and skips by default", () => {
    expect(planTransfers(request, conflicts, { choices: new Map(), fallback: "skip" }).map((p) => p.target)).toEqual([
      "/srv/b.txt",
    ]);
    expect(planTransfers(request, conflicts, { choices: new Map() }).map((p) => p.target)).toEqual(["/srv/b.txt"]);
  });

  it("never picks a Keep Both name that exists in the folder or was picked for another item", () => {
    const req = { destDir: "/srv", items: [src("a.txt"), src("A.txt")] };
    const plan = planTransfers(
      req,
      [conflict("/srv/a.txt"), conflict("/srv/A.txt")],
      {
        choices: new Map(),
        fallback: "keepBoth",
      },
      ["a (2).txt"],
    );
    expect(plan.map((p) => p.targetName)).toEqual(["a (3).txt", "A (4).txt"]);
  });

  it("pairs conflicts with their items and reads base names", () => {
    expect(pairConflicts(request, conflicts).map((p) => p.item.name)).toEqual(["a.txt", "c.txt"]);
    expect(baseName("/srv/dir/")).toBe("dir");
    expect(baseName("/")).toBe("/");
  });
});
