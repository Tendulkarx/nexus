import { describe, expect, it } from "vitest";

import { desktopShouldTakeFocus } from "./desktop-focus.js";

const element = (editable: boolean, inDialog = false) => ({
  matches: () => editable,
  closest: () => (inDialog ? {} : null),
});
const pane = (inside: boolean) => ({ contains: () => inside });

describe("desktopShouldTakeFocus", () => {
  it("takes the keyboard when nothing is being typed into", () => {
    expect(desktopShouldTakeFocus(null, pane(false))).toBe(true);
    expect(desktopShouldTakeFocus(element(false), pane(false))).toBe(true);
    expect(desktopShouldTakeFocus(element(true), pane(true))).toBe(true);
  });

  it("leaves a field elsewhere in the window alone, but not one in a closing dialog", () => {
    expect(desktopShouldTakeFocus(element(true), pane(false))).toBe(false);
    expect(desktopShouldTakeFocus(element(true, true), pane(false))).toBe(true);
  });
});
