import { describe, it, expect } from "vitest";

import {
  EMPTY_SELECTION,
  TYPE_AHEAD_TIMEOUT_MS,
  clearSelection,
  clickRow,
  commandForKey,
  contextClickRow,
  findTypeAheadMatch,
  moveFocus,
  nextTypeAheadBuffer,
  reconcileSelection,
  selectAll,
  selectOnly,
  selectedInOrder,
  type KeyLike,
  type SelectionState,
} from "./file-selection.js";

const paths = ["/a", "/b", "/c", "/d", "/e"];
const sel = (s: SelectionState) => [...s.selected].sort();

describe("moveFocus", () => {
  it("starts at the first row going down and the last going up", () => {
    expect(moveFocus(EMPTY_SELECTION, paths, { by: 1 }).focused).toBe("/a");
    expect(moveFocus(EMPTY_SELECTION, paths, { by: -1 }).focused).toBe("/e");
  });

  it("moves and selects just the new row, clamped to the ends", () => {
    let s = selectOnly("/b");
    s = moveFocus(s, paths, { by: 1 });
    expect(s).toMatchObject({ focused: "/c", anchor: "/c" });
    expect(sel(s)).toEqual(["/c"]);
    expect(moveFocus(selectOnly("/e"), paths, { by: 1 }).focused).toBe("/e");
    expect(moveFocus(selectOnly("/a"), paths, { by: -10 }).focused).toBe("/a");
  });

  it("extends from the anchor with shift, shrinking when it turns back", () => {
    let s = selectOnly("/b");
    s = moveFocus(s, paths, { by: 1 }, true);
    s = moveFocus(s, paths, { by: 1 }, true);
    expect(sel(s)).toEqual(["/b", "/c", "/d"]);
    expect(s.anchor).toBe("/b");
    s = moveFocus(s, paths, { by: -1 }, true);
    expect(sel(s)).toEqual(["/b", "/c"]);
    s = moveFocus(s, paths, { by: -2 }, true);
    expect(sel(s)).toEqual(["/a", "/b"]);
  });

  it("jumps to the ends with Home/End and pages by a step", () => {
    expect(moveFocus(selectOnly("/c"), paths, { to: "first" }).focused).toBe("/a");
    expect(sel(moveFocus(selectOnly("/c"), paths, { to: "last" }, true))).toEqual(["/c", "/d", "/e"]);
    expect(moveFocus(selectOnly("/a"), paths, { by: 3 }).focused).toBe("/d");
  });

  it("does nothing in an empty folder", () => {
    expect(moveFocus(EMPTY_SELECTION, [], { by: 1 })).toBe(EMPTY_SELECTION);
  });
});

describe("clickRow", () => {
  it("selects one row on a plain click", () => {
    const s = clickRow(selectAll(EMPTY_SELECTION, paths), paths, 2);
    expect(sel(s)).toEqual(["/c"]);
  });

  it("toggles rows with cmd and keeps the rest", () => {
    let s = clickRow(EMPTY_SELECTION, paths, 0);
    s = clickRow(s, paths, 2, { toggle: true });
    expect(sel(s)).toEqual(["/a", "/c"]);
    s = clickRow(s, paths, 0, { toggle: true });
    expect(sel(s)).toEqual(["/c"]);
  });

  it("selects the range from the anchor with shift, adding to it with cmd-shift", () => {
    let s = clickRow(EMPTY_SELECTION, paths, 1);
    s = clickRow(s, paths, 3, { range: true });
    expect(sel(s)).toEqual(["/b", "/c", "/d"]);
    s = clickRow(s, paths, 0, { range: true });
    expect(sel(s)).toEqual(["/a", "/b"]);
    s = clickRow(selectOnly("/e"), paths, 4, { toggle: true }); // deselect, anchor stays at /e
    s = clickRow(clickRow(s, paths, 0, { toggle: true }), paths, 1, { toggle: true, range: true });
    expect(sel(s)).toEqual(["/a", "/b"]);
  });

  it("treats shift-click without an anchor as a plain click", () => {
    expect(sel(clickRow(EMPTY_SELECTION, paths, 2, { range: true }))).toEqual(["/c"]);
  });
});

describe("other selection actions", () => {
  it("right-click keeps a selection containing the row, otherwise selects it", () => {
    const multi = clickRow(clickRow(EMPTY_SELECTION, paths, 0), paths, 2, { range: true });
    expect(sel(contextClickRow(multi, "/b"))).toEqual(["/a", "/b", "/c"]);
    expect(sel(contextClickRow(multi, "/e"))).toEqual(["/e"]);
  });

  it("selects all, keeping the focus", () => {
    const s = selectAll(selectOnly("/c"), paths);
    expect(s.selected.size).toBe(5);
    expect(s.focused).toBe("/c");
  });

  it("clears the selection but keeps the focus for the arrows", () => {
    const s = clearSelection(selectOnly("/c"));
    expect(s.selected.size).toBe(0);
    expect(s.focused).toBe("/c");
    expect(moveFocus(s, paths, { by: 1 }).focused).toBe("/d");
  });

  it("drops vanished paths after a refresh and keeps identity otherwise", () => {
    const s = selectAll(selectOnly("/c"), paths);
    expect(reconcileSelection(s, paths)).toBe(s);
    const next = reconcileSelection(s, ["/a", "/b"]);
    expect(sel(next)).toEqual(["/a", "/b"]);
    expect(next.focused).toBeNull();
  });

  it("lists the selection in list order", () => {
    const s = clickRow(clickRow(selectOnly("/d"), paths, 1, { toggle: true }), paths, 4, { toggle: true });
    expect(selectedInOrder(s, paths)).toEqual(["/b", "/d", "/e"]);
  });
});

describe("type-to-select", () => {
  const names = ["alpha", "Beta", "bravo", "charlie", "c2"];

  it("matches a case-insensitive prefix from the top", () => {
    expect(findTypeAheadMatch(names, "b", 0)).toBe(1);
    expect(findTypeAheadMatch(names, "BR", 0)).toBe(2);
    expect(findTypeAheadMatch(names, "ch", 4)).toBe(3);
    expect(findTypeAheadMatch(names, "zz", 0)).toBeNull();
  });

  it("cycles through names starting with a repeated letter", () => {
    expect(findTypeAheadMatch(names, "bb", 1)).toBe(2);
    expect(findTypeAheadMatch(names, "bbb", 2)).toBe(1);
    expect(findTypeAheadMatch(names, "cc", 3)).toBe(4);
  });

  it("starts a new query after the timeout", () => {
    let buffer = { text: "", at: 0 };
    buffer = nextTypeAheadBuffer(buffer, "b", 10_000);
    buffer = nextTypeAheadBuffer(buffer, "r", 10_100);
    expect(buffer.text).toBe("br");
    buffer = nextTypeAheadBuffer(buffer, "c", 10_100 + TYPE_AHEAD_TIMEOUT_MS + 1);
    expect(buffer.text).toBe("c");
  });
});

describe("commandForKey", () => {
  const key = (k: string, mods: Partial<KeyLike> = {}): KeyLike => ({
    key: k,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...mods,
  });

  it("maps Finder's list keys", () => {
    expect(commandForKey(key("ArrowDown"))).toEqual({ type: "move", target: { by: 1 }, extend: false });
    expect(commandForKey(key("ArrowUp", { shiftKey: true }))).toEqual({
      type: "move",
      target: { by: -1 },
      extend: true,
    });
    expect(commandForKey(key("Home"))).toMatchObject({ type: "move", target: { to: "first" } });
    expect(commandForKey(key("End"))).toMatchObject({ type: "move", target: { to: "last" } });
    expect(commandForKey(key("PageDown"))).toEqual({ type: "page", direction: 1, extend: false });
    expect(commandForKey(key("Enter"))).toEqual({ type: "rename" });
    expect(commandForKey(key(" "))).toEqual({ type: "preview" });
    expect(commandForKey(key("Escape"))).toEqual({ type: "clear" });
    expect(commandForKey(key("Tab"))).toEqual({ type: "switchPane" });
    expect(commandForKey(key("Delete"))).toEqual({ type: "delete" });
  });

  it("maps the command-key shortcuts", () => {
    expect(commandForKey(key("ArrowUp", { metaKey: true }))).toEqual({ type: "parent" });
    expect(commandForKey(key("ArrowDown", { metaKey: true }))).toEqual({ type: "open" });
    expect(commandForKey(key("Backspace", { metaKey: true }))).toEqual({ type: "delete" });
    expect(commandForKey(key("a", { metaKey: true }))).toEqual({ type: "selectAll" });
    expect(commandForKey(key(".", { metaKey: true, shiftKey: true }))).toEqual({ type: "toggleHidden" });
    expect(commandForKey(key("f", { metaKey: true }))).toEqual({ type: "find" });
    expect(commandForKey(key("g", { metaKey: true, shiftKey: true }))).toEqual({ type: "goToFolder" });
  });

  it("types printable characters, and Space only while typing", () => {
    expect(commandForKey(key("r"))).toEqual({ type: "typeAhead", char: "r" });
    expect(commandForKey(key("R", { shiftKey: true }))).toEqual({ type: "typeAhead", char: "R" });
    expect(commandForKey(key(" "), true)).toEqual({ type: "typeAhead", char: " " });
  });

  it("lets other keys through", () => {
    expect(commandForKey(key("Backspace"))).toBeNull();
    expect(commandForKey(key("c", { metaKey: true }))).toBeNull();
    expect(commandForKey(key("ArrowDown", { altKey: true }))).toBeNull();
    expect(commandForKey(key("F5"))).toBeNull();
  });
});
