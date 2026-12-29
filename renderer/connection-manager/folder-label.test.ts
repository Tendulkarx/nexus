import { describe, expect, it } from "vitest";
import { folderLabel } from "./folder-label";

describe("folderLabel", () => {
  it("disambiguates nested folders and handles missing or cyclic parents", () => {
    const root = { id: "a", name: "Lab" };
    const child = { id: "b", name: "Servers", parentId: "a" };
    expect(folderLabel(child, [root, child])).toBe("Lab / Servers");
    expect(folderLabel(child, [child])).toBe("Servers");
    expect(folderLabel({ ...root, parentId: "b" }, [{ ...root, parentId: "b" }, child])).toBe("Servers / Lab");
  });
});
