import { describe, it, expect } from "vitest";

import { buildSessionTabMenu, sessionTabCommandFor } from "./session-tab-menu.js";

const labels = (menu: ReturnType<typeof buildSessionTabMenu>) => menu.items.map((i) => ("label" in i ? i.label : "—"));

describe("buildSessionTabMenu", () => {
  it("offers everything for a saved session among other tabs", () => {
    const menu = buildSessionTabMenu({ isSession: true, canReopen: true, hasOtherTabs: true, hasTabsToTheRight: true });
    expect(labels(menu)).toEqual([
      "Duplicate",
      "Reconnect",
      "—",
      "Close",
      "Close Others",
      "Close Tabs to the Right",
      "—",
      "Move to New Window",
    ]);
    expect(sessionTabCommandFor(menu, 1)).toBe("duplicate");
    expect(sessionTabCommandFor(menu, 6)).toBe("newWindow");
    expect(sessionTabCommandFor(menu, null)).toBeNull();
  });

  it("leaves out what doesn't apply", () => {
    expect(
      labels(
        buildSessionTabMenu({ isSession: false, canReopen: false, hasOtherTabs: false, hasTabsToTheRight: false }),
      ),
    ).toEqual(["Close"]);
    expect(
      labels(buildSessionTabMenu({ isSession: true, canReopen: false, hasOtherTabs: true, hasTabsToTheRight: false })),
    ).toEqual(["Close", "Close Others", "—", "Move to New Window"]);
  });
});
