import { describe, it, expect } from "vitest";

import {
  adjacentTab,
  dropIndex,
  moveTab,
  otherTabs,
  rovingTarget,
  stripTabs,
  tabByNumber,
  tabsToTheRight,
} from "./tab-navigation.js";

const TABS = ["connections", "a", "b", "c"];

describe("adjacentTab", () => {
  it("steps forwards and backwards, wrapping at both ends", () => {
    expect(adjacentTab(TABS, "a", 1)).toBe("b");
    expect(adjacentTab(TABS, "c", 1)).toBe("connections");
    expect(adjacentTab(TABS, "connections", -1)).toBe("c");
    expect(adjacentTab(TABS, "b", -1)).toBe("a");
  });

  it("falls back to the first tab when the current one is gone, and stays put with no tabs", () => {
    expect(adjacentTab(TABS, "gone", 1)).toBe("connections");
    expect(adjacentTab([], "x", 1)).toBe("x");
  });
});

describe("tabByNumber", () => {
  it("picks tabs 1–8 by position and 9 as the last tab, like Safari", () => {
    expect(tabByNumber(TABS, 1)).toBe("connections");
    expect(tabByNumber(TABS, 3)).toBe("b");
    expect(tabByNumber(TABS, 9)).toBe("c");
  });

  it("does nothing past the end or for out-of-range numbers", () => {
    expect(tabByNumber(TABS, 5)).toBeNull();
    expect(tabByNumber(TABS, 0)).toBeNull();
    expect(tabByNumber(TABS, 10)).toBeNull();
    expect(tabByNumber([], 9)).toBeNull();
  });
});

describe("rovingTarget", () => {
  it("moves with the arrow keys, Home and End", () => {
    expect(rovingTarget(TABS, "a", "ArrowRight")).toBe("b");
    expect(rovingTarget(TABS, "a", "ArrowLeft")).toBe("connections");
    expect(rovingTarget(TABS, "b", "Home")).toBe("connections");
    expect(rovingTarget(TABS, "a", "End")).toBe("c");
  });

  it("ignores other keys", () => {
    expect(rovingTarget(TABS, "a", "Enter")).toBeNull();
    expect(rovingTarget(TABS, "a", "ArrowDown")).toBeNull();
  });
});

describe("stripTabs, otherTabs, tabsToTheRight", () => {
  it("puts Connections first in the strip", () => {
    expect(stripTabs(["a", "b"])).toEqual(["connections", "a", "b"]);
  });

  it("lists the tabs Close Others and Close Tabs to the Right would close", () => {
    expect(otherTabs(["a", "b", "c"], "b")).toEqual(["a", "c"]);
    expect(tabsToTheRight(["a", "b", "c"], "a")).toEqual(["b", "c"]);
    expect(tabsToTheRight(["a", "b", "c"], "c")).toEqual([]);
    expect(tabsToTheRight(["a", "b", "c"], "x")).toEqual([]);
  });
});

describe("dropIndex and moveTab", () => {
  const order = ["a", "b", "c", "d"];

  it("drops before or after the target", () => {
    expect(moveTab(order, "a", dropIndex(order, "a", "c", true))).toEqual(["b", "c", "a", "d"]);
    expect(moveTab(order, "a", dropIndex(order, "a", "c", false))).toEqual(["b", "a", "c", "d"]);
    expect(moveTab(order, "d", dropIndex(order, "d", "a", false))).toEqual(["d", "a", "b", "c"]);
    expect(moveTab(order, "b", dropIndex(order, "b", "d", true))).toEqual(["a", "c", "d", "b"]);
  });

  it("returns the same array when nothing moves", () => {
    expect(moveTab(order, "b", dropIndex(order, "b", "b", false))).toBe(order);
    expect(moveTab(order, "b", dropIndex(order, "b", "a", true))).toBe(order);
    expect(moveTab(order, "x", 0)).toBe(order);
  });

  it("rejects unknown tabs and clamps the index", () => {
    expect(dropIndex(order, "x", "a", false)).toBe(-1);
    expect(dropIndex(order, "a", "x", false)).toBe(-1);
    expect(moveTab(order, "a", 99)).toEqual(["b", "c", "d", "a"]);
    expect(moveTab(order, "d", -5)).toEqual(["d", "a", "b", "c"]);
  });
});
