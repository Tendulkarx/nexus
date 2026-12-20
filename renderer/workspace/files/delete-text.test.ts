import { describe, it, expect } from "vitest";

import { deleteConfirmation, deleteReport } from "./delete-text.js";

const items = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `f${i + 1}.txt`, isDir: i === 0 }));

describe("deleteConfirmation", () => {
  it("talks about the Bin for local items", () => {
    const c = deleteConfirmation("local", items(3));
    expect(c.title).toBe("Move 3 items to the Bin?");
    expect(c.confirmLabel).toBe("Move to Bin");
    expect(c.description).toContain("• f1.txt/");
  });

  it("says remote deletes are permanent and names the host", () => {
    const c = deleteConfirmation("remote", items(5), "web1");
    expect(c.title).toBe("Delete 5 items from web1?");
    expect(c.description).toContain("This can't be undone.");
    expect(c.description).toContain("…and 2 more");
    expect(c.description).not.toContain("f4.txt");
  });

  it("names a single item instead of counting it", () => {
    expect(deleteConfirmation("remote", [{ name: "x.log", isDir: false }]).title).toBe("Delete “x.log”?");
  });
});

describe("deleteReport", () => {
  it("stays quiet when everything went", () => {
    expect(deleteReport("remote", 3, [])).toBeNull();
  });

  it("reports how many of how many, listing the failures", () => {
    const r = deleteReport("remote", 3, [{ name: "b", message: "You don't have permission to do that here." }]);
    expect(r?.title).toBe("Deleted 2 of 3 items");
    expect(r?.description).toBe("b: You don't have permission to do that here.");
    expect(deleteReport("local", 2, [{ name: "a", message: "x" }])?.title).toBe("Moved 1 of 2 items to the Bin");
  });

  it("names the item when the only one failed", () => {
    expect(deleteReport("remote", 1, [{ name: "a", message: "gone" }])).toEqual({
      title: "Couldn't delete “a”",
      description: "gone",
    });
  });
});
