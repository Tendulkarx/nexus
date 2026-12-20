import { EventEmitter } from "events";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { getPath: () => "/tmp", on: vi.fn() } }));

import { fitToWorkArea, parseWindowState, trackWindowState, type Rect, type WindowState } from "./window-state.js";

const workArea: Rect = { x: 0, y: 25, width: 1440, height: 875 };

afterEach(() => vi.useRealTimers());

describe("parseWindowState", () => {
  it("accepts a saved state and drops malformed ones", () => {
    expect(parseWindowState({ bounds: { x: 10, y: 20, width: 1000, height: 700 }, maximized: true })).toEqual({
      bounds: { x: 10, y: 20, width: 1000, height: 700 },
      maximized: true,
      fullScreen: false,
    });
    expect(parseWindowState(undefined)).toBeNull();
    expect(parseWindowState({ bounds: { x: 0, y: 0, width: 0, height: 10 } })).toBeNull();
    expect(parseWindowState({ bounds: { x: "1", y: 0, width: 10, height: 10 } })).toBeNull();
    expect(parseWindowState({ bounds: { x: Infinity, y: 0, width: 10, height: 10 } })).toBeNull();
  });
});

describe("fitToWorkArea", () => {
  it("keeps bounds that are on screen", () => {
    expect(fitToWorkArea({ x: 100, y: 100, width: 1200, height: 800 }, workArea)).toEqual({
      x: 100,
      y: 100,
      width: 1200,
      height: 800,
    });
  });

  it("returns null when the window would be (almost) entirely off this display, e.g. an unplugged monitor", () => {
    expect(fitToWorkArea({ x: 2000, y: 100, width: 1200, height: 800 }, workArea)).toBeNull();
    expect(fitToWorkArea({ x: 1400, y: 100, width: 1200, height: 800 }, workArea)).toBeNull(); // 40px showing
    expect(fitToWorkArea({ x: 100, y: 880, width: 1200, height: 800 }, workArea)).toBeNull(); // 20px showing
  });

  it("shrinks a window bigger than the display (not below the minimum size) and keeps its title bar below the menu bar", () => {
    expect(fitToWorkArea({ x: 0, y: 0, width: 3000, height: 2000 }, workArea, { width: 900, height: 520 })).toEqual({
      x: 0,
      y: 25,
      width: 1440,
      height: 875,
    });
    const small = { x: 0, y: 0, width: 800, height: 500 };
    expect(fitToWorkArea({ x: 0, y: 30, width: 2000, height: 2000 }, small, { width: 900, height: 520 })).toMatchObject(
      { width: 900, height: 520 },
    );
  });
});

class FakeWindow extends EventEmitter {
  bounds: Rect = { x: 1, y: 2, width: 1000, height: 700 };
  maximized = false;
  fullScreen = false;
  isDestroyed = () => false;
  getNormalBounds = () => this.bounds;
  isMaximized = () => this.maximized;
  isFullScreen = () => this.fullScreen;
}

describe("trackWindowState", () => {
  it("saves once after a burst of moves/resizes, with the latest state", async () => {
    vi.useFakeTimers();
    const saved: WindowState[] = [];
    const win = new FakeWindow();
    trackWindowState(win, { load: async () => null, save: async (s) => void saved.push(s) }, 500);
    for (let i = 0; i < 10; i++) {
      win.bounds = { ...win.bounds, x: i };
      win.emit("move");
    }
    win.maximized = true;
    win.emit("maximize");
    expect(saved).toHaveLength(0);
    vi.advanceTimersByTime(500);
    expect(saved).toEqual([{ bounds: { x: 9, y: 2, width: 1000, height: 700 }, maximized: true, fullScreen: false }]);
  });

  it("writes straight away when the window closes", () => {
    const saved: WindowState[] = [];
    const win = new FakeWindow();
    trackWindowState(win, { load: async () => null, save: async (s) => void saved.push(s) }, 60_000);
    win.fullScreen = true;
    win.emit("enter-full-screen");
    win.emit("close");
    expect(saved).toEqual([{ bounds: win.bounds, maximized: false, fullScreen: true }]);
  });
});
