import { describe, it, expect } from "vitest";

import {
  addOpenSession,
  closeOpenSessions,
  getOpenSessions,
  getReplacement,
  getTabKey,
  moveOpenSession,
  replaceOpenSession,
  subscribeOpenSessions,
  withTabAdded,
  withTabInsertedAfter,
  withTabMoved,
  withTabReplaced,
  withTabsClosed,
  type OpenSessionsState,
} from "./open-sessions-store.js";

const s = (order: string[], active: string): OpenSessionsState => ({ order, active });

describe("withTabAdded", () => {
  it("appends a new tab and activates it, or activates an open one in place", () => {
    expect(withTabAdded(s(["a"], "a"), "b")).toEqual(s(["a", "b"], "b"));
    expect(withTabAdded(s(["a", "b"], "b"), "a")).toEqual(s(["a", "b"], "a"));
  });

  it("returns the same state when nothing changes", () => {
    const state = s(["a"], "a");
    expect(withTabAdded(state, "a")).toBe(state);
  });
});

describe("withTabInsertedAfter", () => {
  it("opens the tab right after its anchor (Duplicate Session)", () => {
    expect(withTabInsertedAfter(s(["a", "b", "c"], "b"), "b", "x")).toEqual(s(["a", "b", "x", "c"], "x"));
  });

  it("appends when the anchor isn't open", () => {
    expect(withTabInsertedAfter(s(["a"], "a"), "gone", "x")).toEqual(s(["a", "x"], "x"));
  });
});

describe("withTabsClosed", () => {
  it("activates the nearest tab to the right, then the left, then Connections", () => {
    expect(withTabsClosed(s(["a", "b", "c"], "b"), ["b"])).toEqual(s(["a", "c"], "c"));
    expect(withTabsClosed(s(["a", "b", "c"], "c"), ["c"])).toEqual(s(["a", "b"], "b"));
    expect(withTabsClosed(s(["a"], "a"), ["a"])).toEqual(s([], "connections"));
  });

  it("closes several at once (Close Others) and skips closed neighbours", () => {
    expect(withTabsClosed(s(["a", "b", "c", "d"], "b"), ["b", "c"])).toEqual(s(["a", "d"], "d"));
    expect(withTabsClosed(s(["a", "b", "c"], "a"), ["b", "c"])).toEqual(s(["a"], "a"));
  });

  it("keeps an unrelated active view and returns the same state when nothing closes", () => {
    expect(withTabsClosed(s(["a", "b"], "connections"), ["a"])).toEqual(s(["b"], "connections"));
    const state = s(["a"], "a");
    expect(withTabsClosed(state, ["x"])).toBe(state);
  });
});

describe("withTabMoved", () => {
  it("reorders without changing the active tab", () => {
    expect(withTabMoved(s(["a", "b", "c"], "a"), "a", 2)).toEqual(s(["b", "c", "a"], "a"));
  });
});

describe("withTabReplaced", () => {
  it("swaps the session id in the same position and keeps it active", () => {
    expect(withTabReplaced(s(["a", "old", "c"], "old"), "old", "new")).toEqual(s(["a", "new", "c"], "new"));
    expect(withTabReplaced(s(["a", "old"], "a"), "old", "new")).toEqual(s(["a", "new"], "a"));
  });

  it("does nothing for a tab that isn't open", () => {
    const state = s(["a"], "a");
    expect(withTabReplaced(state, "gone", "new")).toBe(state);
    expect(withTabReplaced(state, "a", "a")).toBe(state);
  });
});

describe("store", () => {
  it("keeps a tab's React key and records the replacement across reconnects in place", () => {
    addOpenSession("s1");
    addOpenSession("s2");
    let changes = 0;
    const off = subscribeOpenSessions(() => changes++);

    replaceOpenSession("s1", "s1b");
    replaceOpenSession("s1b", "s1c");
    expect(getOpenSessions().order).toEqual(["s1c", "s2"]);
    expect(getTabKey("s1c")).toBe("s1");
    expect(getTabKey("s2")).toBe("s2");
    expect(getReplacement("s1")).toBe("s1c");
    expect(getReplacement("s2")).toBeNull();
    expect(changes).toBe(2);

    moveOpenSession("s2", 0);
    expect(getOpenSessions().order).toEqual(["s2", "s1c"]);

    closeOpenSessions(["s1c", "s2"]);
    expect(getOpenSessions()).toEqual(s([], "connections"));
    expect(getTabKey("s1c")).toBe("s1c");
    off();
  });

  it("still notifies when a session outside the tab list is replaced (a popped-out window)", () => {
    let changes = 0;
    const off = subscribeOpenSessions(() => changes++);
    replaceOpenSession("window-session", "window-session-2");
    expect(changes).toBe(1);
    expect(getReplacement("window-session")).toBe("window-session-2");
    off();
  });
});
