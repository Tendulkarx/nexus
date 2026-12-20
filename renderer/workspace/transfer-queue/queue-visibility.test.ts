import { describe, it, expect } from "vitest";

import { INITIAL_VISIBILITY, nextVisibility } from "./queue-visibility.js";

describe("nextVisibility", () => {
  it("opens on the first transfer", () => {
    expect(nextVisibility(INITIAL_VISIBILITY, "transfer-added")).toEqual({ open: true, dismissed: false });
  });

  it("stays closed for later transfers once the user closed it", () => {
    let s = nextVisibility(INITIAL_VISIBILITY, "transfer-added");
    s = nextVisibility(s, "close");
    expect(s).toEqual({ open: false, dismissed: true });
    expect(nextVisibility(s, "transfer-added")).toBe(s);
  });

  it("toggles by hand either way, and a toggle-close counts as closing", () => {
    let s = nextVisibility(INITIAL_VISIBILITY, "toggle");
    expect(s.open).toBe(true);
    s = nextVisibility(s, "toggle");
    expect(s).toEqual({ open: false, dismissed: true });
    expect(nextVisibility(s, "toggle").open).toBe(true);
  });

  it("returns the same state when nothing changes", () => {
    const open = { open: true, dismissed: false };
    expect(nextVisibility(open, "transfer-added")).toBe(open);
    expect(nextVisibility(INITIAL_VISIBILITY, "close")).toBe(INITIAL_VISIBILITY);
  });
});
