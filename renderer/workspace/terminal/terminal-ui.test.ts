/** Pure rules behind the terminal's find bar, links, right-click menu and text zoom. */
import { describe, it, expect } from "vitest";

import { buildTerminalMenu, commandFor, type TerminalMenuState } from "./terminal-context-menu.js";
import { isOpenableLink, shouldOpenLink } from "./terminal-links.js";
import { describeSearchResults, isSearchablePattern } from "./terminal-search.js";
import { zoomedFontSize } from "./terminal-zoom.js";

const base: TerminalMenuState = {
  hasSelection: false,
  isLive: true,
  canSplitRight: true,
  canSplitDown: true,
  broadcasting: false,
  recording: false,
  closeLabel: "Close Pane",
};

const labels = (state: TerminalMenuState) => buildTerminalMenu(state).items.map((i) => ("label" in i ? i.label : "—"));

describe("buildTerminalMenu", () => {
  it("lists the live terminal's commands in groups", () => {
    expect(labels(base)).toEqual([
      "Paste",
      "Select All",
      "—",
      "Clear Scrollback",
      "Find…",
      "—",
      "Split Right",
      "Split Down",
      "—",
      "Broadcast Input",
      "Record Macro",
      "Run Snippet or Macro…",
      "—",
      "Reset Terminal…",
      "Close Pane",
    ]);
  });

  it("offers Copy only with a selection, and toggles say what they'll do", () => {
    const menu = labels({ ...base, hasSelection: true, broadcasting: true, recording: true });
    expect(menu[0]).toBe("Copy");
    expect(menu).toContain("Stop Broadcasting Input");
    expect(menu).toContain("Stop Recording Macro");
  });

  it("drops shell actions when the shell isn't running, and splits that aren't possible", () => {
    const menu = labels({ ...base, isLive: false, canSplitRight: false, closeLabel: null });
    expect(menu).not.toContain("Broadcast Input");
    expect(menu).not.toContain("Reset Terminal…");
    expect(menu).not.toContain("Split Right");
    expect(menu).toContain("Split Down");
    expect(menu[menu.length - 1]).toBe("Split Down");
  });

  it("maps a picked command id back to its command", () => {
    const menu = buildTerminalMenu({ ...base, hasSelection: true });
    expect(commandFor(menu, 1)).toBe("copy");
    const close = menu.items.find((i) => "label" in i && i.label === "Close Pane");
    expect(close && "commandId" in close ? commandFor(menu, close.commandId) : null).toBe("close");
    expect(commandFor(menu, null)).toBeNull();
    expect(commandFor(menu, 999)).toBeNull();
  });
});

describe("terminal links", () => {
  it("opens only http(s) links, and only on ⌘-click", () => {
    expect(isOpenableLink("https://example.com/a?b=1")).toBe(true);
    expect(isOpenableLink("http://localhost:3000")).toBe(true);
    expect(isOpenableLink("file:///etc/passwd")).toBe(false);
    expect(isOpenableLink("javascript:alert(1)")).toBe(false);
    expect(isOpenableLink("not a url")).toBe(false);
    expect(shouldOpenLink({ metaKey: true }, "https://example.com")).toBe(true);
    expect(shouldOpenLink({ metaKey: false }, "https://example.com")).toBe(false);
  });
});

describe("terminal search", () => {
  it("validates regexes only in regex mode", () => {
    expect(isSearchablePattern("a(b", false)).toBe(true);
    expect(isSearchablePattern("a(b", true)).toBe(false);
    expect(isSearchablePattern("a(b)", true)).toBe(true);
  });

  it("describes the results", () => {
    expect(describeSearchResults("", true, null)).toBe("");
    expect(describeSearchResults("x(", false, null)).toBe("Invalid pattern");
    expect(describeSearchResults("x", true, { index: -1, count: 0 })).toBe("No results");
    expect(describeSearchResults("x", true, { index: 2, count: 12 })).toBe("3 of 12");
    expect(describeSearchResults("x", true, { index: -1, count: 1 })).toBe("1 match");
    expect(describeSearchResults("x", true, { index: 0, count: 1000 })).toBe("1 of 1000+");
  });
});

describe("zoomedFontSize", () => {
  it("steps by one point and resets to the default", () => {
    expect(zoomedFontSize(13, "terminal-zoom-in")).toBe(14);
    expect(zoomedFontSize(13, "terminal-zoom-out")).toBe(12);
    expect(zoomedFontSize(18, "terminal-zoom-reset")).toBe(13);
  });

  it("stops at the limits and ignores other actions", () => {
    expect(zoomedFontSize(32, "terminal-zoom-in")).toBeNull();
    expect(zoomedFontSize(9, "terminal-zoom-out")).toBeNull();
    expect(zoomedFontSize(13, "terminal-zoom-reset")).toBeNull();
    expect(zoomedFontSize(13, "find")).toBeNull();
  });
});
