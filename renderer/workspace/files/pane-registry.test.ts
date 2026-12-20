import { describe, it, expect } from "vitest";

import { paneActionFor, pickPane, type PaneCandidate } from "./pane-registry.js";

const pane = (id: string, overrides: Partial<PaneCandidate> = {}): PaneCandidate => ({
  id,
  visible: true,
  containsFocus: false,
  lastFocusedAt: 0,
  preferred: false,
  ...overrides,
});

describe("pickPane", () => {
  it("picks the visible pane holding focus", () => {
    expect(pickPane([pane("local"), pane("remote", { containsFocus: true })], false)).toBe("remote");
  });

  it("never picks a hidden pane, even one that was focused", () => {
    expect(pickPane([pane("a", { visible: false, containsFocus: true, lastFocusedAt: 9 }), pane("b")], false)).toBe(
      "b",
    );
    expect(pickPane([pane("a", { visible: false })], false)).toBeNull();
  });

  it("falls back to the most recently focused, then the preferred pane", () => {
    expect(pickPane([pane("a", { lastFocusedAt: 5 }), pane("b", { lastFocusedAt: 9 })], false)).toBe("b");
    expect(pickPane([pane("local"), pane("remote", { preferred: true })], false)).toBe("remote");
  });

  it("stays out of the way while someone types elsewhere", () => {
    expect(pickPane([pane("a", { lastFocusedAt: 5 })], true)).toBeNull();
  });

  it("maps the menu actions it handles", () => {
    expect(paneActionFor("go-enclosing-folder")).toBe("enclosing-folder");
    expect(paneActionFor("go-to-folder")).toBe("go-to-folder");
    expect(paneActionFor("find")).toBe("find");
    expect(paneActionFor("new-connection")).toBeNull();
  });
});
