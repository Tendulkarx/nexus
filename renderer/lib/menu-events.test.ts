import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dispatchSplit, MENU_ACTIONS, SPLIT_TERMINAL_EVENT, type SplitTerminalEventDetail } from "./menu-events.js";
import { acquireNativeOverlay } from "./native-overlay-store.js";

describe("dispatchSplit", () => {
  let directions: string[];

  beforeEach(() => {
    directions = [];
    const target = new EventTarget();
    target.addEventListener(SPLIT_TERMINAL_EVENT, (e) =>
      directions.push((e as CustomEvent<SplitTerminalEventDetail>).detail.direction),
    );
    vi.stubGlobal("window", target);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("does nothing behind an open dialog, and works again once every dialog has closed", () => {
    const closeFirst = acquireNativeOverlay();
    const closeSecond = acquireNativeOverlay();
    dispatchSplit(MENU_ACTIONS.splitRight);
    closeFirst();
    dispatchSplit(MENU_ACTIONS.splitDown);
    expect(directions).toEqual([]);
    closeSecond();
    dispatchSplit(MENU_ACTIONS.splitRight);
    dispatchSplit(MENU_ACTIONS.splitDown);
    expect(directions).toEqual(["horizontal", "vertical"]);
  });
});
