import { describe, it, expect, vi } from "vitest";

import { buildMenuTemplate, HELP_URL, ISSUES_URL, type MenuHandlers } from "./app-menu.js";
import { MENU_ACTIONS } from "../renderer/shared/menu-actions.js";
import { DEFAULT_SHORTCUTS } from "../renderer/shared/shortcuts.js";

import type { MenuItemConstructorOptions } from "electron";

type Item = MenuItemConstructorOptions;

function handlers(): MenuHandlers & Record<string, ReturnType<typeof vi.fn>> {
  return {
    openSettings: vi.fn(),
    sendToMain: vi.fn(),
    sendToWindow: vi.fn(),
    closeTab: vi.fn(),
    closeWindow: vi.fn(),
    openExternal: vi.fn(),
  };
}

function flatten(items: Item[]): Item[] {
  return items.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? flatten(item.submenu) : [])]);
}

function find(items: Item[], label: string): Item {
  const item = flatten(items).find((i) => i.label === label);
  if (!item) throw new Error(`No menu item "${label}"`);
  return item;
}

function click(item: Item, window?: unknown): void {
  (item.click as (item: unknown, win: unknown, event: unknown) => void)({}, window, {});
}

describe("buildMenuTemplate", () => {
  it("has the top-level menus in order", () => {
    const template = buildMenuTemplate(DEFAULT_SHORTCUTS, { isPackaged: true }, handlers());
    expect(template.map((m) => m.label)).toEqual(["App", "File", "Edit", "View", "Session", "Go", "Window", "Help"]);
  });

  it("puts the user's shortcuts on File items and Close Window on ⇧⌘W", () => {
    const template = buildMenuTemplate(DEFAULT_SHORTCUTS, { isPackaged: true }, handlers());
    expect(find(template, "Close Tab").accelerator).toBe(DEFAULT_SHORTCUTS.closeTab);
    expect(find(template, "New Connection").accelerator).toBe(DEFAULT_SHORTCUTS.newSession);
    expect(find(template, "Close Window").accelerator).toBe("Shift+CommandOrControl+W");
  });

  it("routes Close Tab and Close Window with the focused window", () => {
    const h = handlers();
    const template = buildMenuTemplate(DEFAULT_SHORTCUTS, { isPackaged: true }, h);
    const win = { id: 7 };
    click(find(template, "Close Tab"), win);
    click(find(template, "Close Window"), win);
    expect(h.closeTab).toHaveBeenCalledWith(win);
    expect(h.closeWindow).toHaveBeenCalledWith(win);
  });

  it("sends app-level actions to the main window and the rest to the focused window", () => {
    const h = handlers();
    const template = buildMenuTemplate(DEFAULT_SHORTCUTS, { isPackaged: true }, h);
    const win = { id: 3 };
    click(find(template, "New Connection"), win);
    click(find(template, "Files"), win);
    click(find(template, "Find…"), win);
    click(find(template, "Tab 4"), win);
    expect(h.sendToMain).toHaveBeenCalledWith(MENU_ACTIONS.newConnection);
    expect(h.sendToMain).toHaveBeenCalledWith(MENU_ACTIONS.showFilesSidebar);
    expect(h.sendToWindow).toHaveBeenCalledWith(MENU_ACTIONS.find, win);
    expect(h.sendToWindow).toHaveBeenCalledWith("select-tab-4", win);
  });

  it("only shows reload and developer tools in development", () => {
    const roles = (packaged: boolean) =>
      flatten(buildMenuTemplate(DEFAULT_SHORTCUTS, { isPackaged: packaged }, handlers())).map((i) => i.role);
    expect(roles(true)).not.toContain("toggleDevTools");
    expect(roles(true)).not.toContain("reload");
    expect(roles(false)).toEqual(expect.arrayContaining(["reload", "forceReload", "toggleDevTools"]));
  });

  it("never gives two visible items the same accelerator with default shortcuts", () => {
    const accelerators = flatten(buildMenuTemplate(DEFAULT_SHORTCUTS, { isPackaged: false }, handlers()))
      .map((i) => i.accelerator)
      .filter((a): a is string => typeof a === "string");
    expect(new Set(accelerators).size).toBe(accelerators.length);
  });

  it("drops a fixed accelerator the user has given to one of their shortcuts", () => {
    const shortcuts = { ...DEFAULT_SHORTCUTS, palette: "CommandOrControl+F" };
    const template = buildMenuTemplate(shortcuts, { isPackaged: true }, handlers());
    expect(find(template, "Find…").accelerator).toBeUndefined();
  });

  it("opens the help links externally", () => {
    const h = handlers();
    const template = buildMenuTemplate(DEFAULT_SHORTCUTS, { isPackaged: true }, h);
    click(find(template, "Nexus Help"));
    click(find(template, "Report an Issue"));
    expect(h.openExternal).toHaveBeenNthCalledWith(1, HELP_URL);
    expect(h.openExternal).toHaveBeenNthCalledWith(2, ISSUES_URL);
  });
});
