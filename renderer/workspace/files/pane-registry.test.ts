import { describe, it, expect } from "vitest";

import { paneActionFor, pickPane, type PaneCandidate } from "./pane-registry.js";

const pane = (id: string, overrides: Partial<PaneCandidate> = {}): PaneCandidate => ({
  id,
  visible: true,
  supports: ["enclosing-folder", "go-to-folder", "find"],
  containsFocus: false,
  lastFocusedAt: 0,
  preferred: false,
  ...overrides,
});

describe("pickPane", () => {
  it("picks the visible pane holding focus", () => {
    expect(pickPane([pane("local"), pane("remote", { containsFocus: true })], "find", false)).toBe("remote");
  });

  it("never picks a hidden pane, even one that was focused", () => {
    expect(
      pickPane([pane("a", { visible: false, containsFocus: true, lastFocusedAt: 9 }), pane("b")], "find", false),
    ).toBe("b");
    expect(pickPane([pane("a", { visible: false })], "find", false)).toBeNull();
  });

  it("falls back to the most recently focused, then the preferred pane", () => {
    expect(pickPane([pane("a", { lastFocusedAt: 5 }), pane("b", { lastFocusedAt: 9 })], "find", false)).toBe("b");
    expect(pickPane([pane("local"), pane("remote", { preferred: true })], "find", false)).toBe("remote");
  });

  it("stays out of the way while someone types elsewhere", () => {
    expect(pickPane([pane("a", { lastFocusedAt: 5 })], "find", true)).toBeNull();
  });

  it("sends Find to a focused terminal beside the files, and leaves folder commands alone there", () => {
    const panes = [pane("remote", { preferred: true }), pane("terminal", { supports: ["find"], containsFocus: true })];
    expect(pickPane(panes, "find", true)).toBe("terminal");
    expect(pickPane(panes, "enclosing-folder", true)).toBeNull();
    const inFiles = [
      pane("remote", { containsFocus: true }),
      pane("terminal", { supports: ["find"], lastFocusedAt: 9 }),
    ];
    expect(pickPane(inFiles, "find", false)).toBe("remote");
  });

  it("maps the menu actions it handles", () => {
    expect(paneActionFor("go-enclosing-folder")).toBe("enclosing-folder");
    expect(paneActionFor("go-to-folder")).toBe("go-to-folder");
    expect(paneActionFor("find")).toBe("find");
    expect(paneActionFor("new-connection")).toBeNull();
  });
});
