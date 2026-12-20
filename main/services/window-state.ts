/**
 * Remembers the main window's size, position, maximised and full-screen
 * state between launches (window-state.json under userData). Saves are
 * debounced while the window is dragged or resized, and flushed when it
 * closes. Restored bounds are only used when enough of the window would be
 * on a display that's connected now; otherwise the window opens at the
 * default size, centred.
 *
 * The pure parts (validation, fitting to a display) take plain rectangles,
 * and the keeper takes a window-shaped object, so both are tested without
 * Electron.
 */
import { logger } from "../logger.js";

import { DataStore } from "./data-store.js";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowState {
  /** The un-maximised, non-full-screen bounds. */
  bounds: Rect;
  maximized: boolean;
  fullScreen: boolean;
}

/** At least this much of the window (width × height) must be on the display, so its title bar can be grabbed. */
const MIN_VISIBLE = { width: 100, height: 50 };
export const WINDOW_STATE_SAVE_DELAY_MS = 500;

function finite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

/** A saved state read back from disk, or null when it's missing or malformed. */
export function parseWindowState(value: unknown): WindowState | null {
  if (typeof value !== "object" || value === null) return null;
  const obj = value as Record<string, unknown>;
  const b = obj.bounds as Record<string, unknown> | undefined;
  if (!b || !finite(b.x) || !finite(b.y) || !finite(b.width) || !finite(b.height)) return null;
  if (b.width <= 0 || b.height <= 0) return null;
  return {
    bounds: { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) },
    maximized: obj.maximized === true,
    fullScreen: obj.fullScreen === true,
  };
}

/**
 * Fits saved bounds to the work area of the display they're nearest to:
 * shrinks them to fit (never below the window's minimum size) and returns
 * null when too little of the window would be visible there (the display it
 * was on is gone, or the window was dragged almost entirely off-screen).
 */
export function fitToWorkArea(bounds: Rect, workArea: Rect, minSize = { width: 0, height: 0 }): Rect | null {
  const overlapW = Math.min(bounds.x + bounds.width, workArea.x + workArea.width) - Math.max(bounds.x, workArea.x);
  const overlapH = Math.min(bounds.y + bounds.height, workArea.y + workArea.height) - Math.max(bounds.y, workArea.y);
  if (overlapW < MIN_VISIBLE.width || overlapH < MIN_VISIBLE.height) return null;
  const width = Math.max(Math.min(bounds.width, workArea.width), minSize.width);
  const height = Math.max(Math.min(bounds.height, workArea.height), minSize.height);
  // Keep the title bar on screen: never above the work area's top edge.
  const y = Math.max(bounds.y, workArea.y);
  return { x: bounds.x, y, width, height };
}

/** The bits of BrowserWindow the keeper watches. */
export interface TrackedWindow {
  on(event: string, listener: () => void): unknown;
  isDestroyed(): boolean;
  getNormalBounds(): Rect;
  isMaximized(): boolean;
  isFullScreen(): boolean;
}

export interface WindowStateStorage {
  load(): Promise<WindowState | null>;
  save(state: WindowState): Promise<void>;
}

interface WindowStateFile {
  mainWindow?: unknown;
}

export function createWindowStateStorage(
  store = new DataStore<WindowStateFile>("window-state.json", {}),
): WindowStateStorage {
  return {
    async load() {
      return parseWindowState((await store.load()).mainWindow);
    },
    async save(state) {
      const data = await store.load();
      data.mainWindow = state;
      await store.save(data);
    },
  };
}

/** Saves `win`'s state (debounced) whenever it moves, resizes, or changes maximised/full-screen state. */
export function trackWindowState(
  win: TrackedWindow,
  storage: WindowStateStorage,
  delayMs = WINDOW_STATE_SAVE_DELAY_MS,
): { flush: () => void } {
  let timer: NodeJS.Timeout | null = null;
  let last: WindowState | null = null;

  const capture = () => {
    if (win.isDestroyed()) return;
    last = { bounds: win.getNormalBounds(), maximized: win.isMaximized(), fullScreen: win.isFullScreen() };
  };
  const write = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!last) return;
    storage.save(last).catch((err) => logger.warn("window-state", "Couldn't save the window's size and position", err));
  };
  const schedule = () => {
    capture();
    if (timer) clearTimeout(timer);
    timer = setTimeout(write, delayMs);
  };

  for (const event of ["resize", "move", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen"]) {
    win.on(event, schedule);
  }
  // "close" comes while the window still exists, so its final state can be read.
  win.on("close", () => {
    capture();
    write();
  });
  return {
    flush: () => {
      capture();
      write();
    },
  };
}
