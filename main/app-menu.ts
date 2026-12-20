/**
 * The application menu's template. Pure — what each item does is passed in
 * as callbacks (main/index.ts wires them to windows) — so its structure,
 * accelerators and dev-only items are tested without Electron.
 *
 * Items send actions from shared/menu-actions.ts over `menu:action`. App-level
 * ones (new connection, sidebar) go to the main window; the rest go to the
 * focused window, which is how a popped-out session window gets ⌘F, ⌘+ etc.
 */
import { MENU_ACTIONS, selectTabAction } from "../renderer/shared/menu-actions.js";
import { canonicalAccelerator, type Shortcuts } from "../renderer/shared/shortcuts.js";

import type { BaseWindow, MenuItemConstructorOptions } from "electron";

export const HELP_URL = "https://github.com/Tendulkarx/nexus#readme";
export const ISSUES_URL = "https://github.com/Tendulkarx/nexus/issues";

export interface MenuHandlers {
  openSettings(): void;
  /** App-level action: delivered to the main window (recreated and shown if needed). */
  sendToMain(action: string): void;
  /** Delivered to `window` when it's one of ours, otherwise to the main window. */
  sendToWindow(action: string, window: BaseWindow | undefined): void;
  /** ⌘W: Close Tab in the main window; closes any other window (Settings, a popped-out session). */
  closeTab(window: BaseWindow | undefined): void;
  closeWindow(window: BaseWindow | undefined): void;
  openExternal(url: string): void;
}

export interface MenuOptions {
  /** Reload / Force Reload / Toggle Developer Tools only appear in development. */
  isPackaged: boolean;
}

type Item = MenuItemConstructorOptions;

/** Sidebar views, in icon-rail order (renderer/main/shell/icon-rail.tsx). */
const SIDEBAR_ITEMS: { label: string; action: string }[] = [
  { label: "Sessions", action: MENU_ACTIONS.showSessionsSidebar },
  { label: "Files", action: MENU_ACTIONS.showFilesSidebar },
  { label: "Tunnels", action: MENU_ACTIONS.showTunnelsSidebar },
  { label: "Tools", action: MENU_ACTIONS.showToolsSidebar },
  { label: "Servers", action: MENU_ACTIONS.showServersSidebar },
];

export function buildMenuTemplate(shortcuts: Shortcuts, options: MenuOptions, h: MenuHandlers): Item[] {
  // A fixed accelerator gives way to one the user assigned in Settings ›
  // Keyboard Shortcuts, so a customised shortcut never silently stops working.
  const userKeys = new Set(Object.values(shortcuts).filter(Boolean).map(canonicalAccelerator));
  const fixed = (accelerator: string) => (userKeys.has(canonicalAccelerator(accelerator)) ? {} : { accelerator });
  const user = (accelerator: string) => (accelerator ? { accelerator } : {});
  const toMain = (action: string) => () => h.sendToMain(action);
  const toWindow = (action: string) => (_item: unknown, win: BaseWindow | undefined) => h.sendToWindow(action, win);
  /** A second accelerator for the same command: macOS menus show one, so the other lives on a hidden twin. */
  const alias = (accelerator: string, click: Item["click"]): Item => ({
    label: "",
    visible: false,
    acceleratorWorksWhenHidden: true,
    ...fixed(accelerator),
    click,
  });

  const appMenu: Item = {
    label: "App",
    submenu: [
      { role: "about" },
      { type: "separator" },
      { label: "Settings…", ...user(shortcuts.settings), click: () => h.openSettings() },
      { type: "separator" },
      { role: "services" },
      { type: "separator" },
      { role: "hide" },
      { role: "hideOthers" },
      { role: "unhide" },
      { type: "separator" },
      { role: "quit" },
    ],
  };

  const fileMenu: Item = {
    label: "File",
    submenu: [
      { label: "New Connection", ...user(shortcuts.newSession), click: toMain(MENU_ACTIONS.newConnection) },
      { label: "New Local Shell", ...user(shortcuts.newLocalShell), click: toMain(MENU_ACTIONS.newLocalShell) },
      { type: "separator" },
      { label: "Split Right", ...user(shortcuts.splitRight), click: toWindow(MENU_ACTIONS.splitRight) },
      { label: "Split Down", ...user(shortcuts.splitDown), click: toWindow(MENU_ACTIONS.splitDown) },
      { type: "separator" },
      { label: "Close Tab", ...user(shortcuts.closeTab), click: (_item, win) => h.closeTab(win) },
      { label: "Close Window", ...fixed("Shift+CommandOrControl+W"), click: (_item, win) => h.closeWindow(win) },
    ],
  };

  const editMenu: Item = {
    label: "Edit",
    submenu: [
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "pasteAndMatchStyle" },
      { role: "delete" },
      { role: "selectAll" },
      { type: "separator" },
      { label: "Find…", ...fixed("CommandOrControl+F"), click: toWindow(MENU_ACTIONS.find) },
    ],
  };

  const devItems: Item[] = options.isPackaged
    ? []
    : [{ type: "separator" }, { role: "reload" }, { role: "forceReload" }, { role: "toggleDevTools" }];

  const viewMenu: Item = {
    label: "View",
    submenu: [
      { label: "Toggle Sidebar", ...fixed("Control+CommandOrControl+S"), click: toMain(MENU_ACTIONS.toggleSidebar) },
      { type: "separator" },
      ...SIDEBAR_ITEMS.map(({ label, action }, i): Item => ({
        label,
        ...fixed(`Control+CommandOrControl+${i + 1}`),
        click: toMain(action),
      })),
      { type: "separator" },
      // Terminal font size, not page zoom (the role-based zoom items are gone with role "viewMenu").
      { label: "Make Text Bigger", ...fixed("CommandOrControl+Plus"), click: toWindow(MENU_ACTIONS.zoomIn) },
      alias("CommandOrControl+=", toWindow(MENU_ACTIONS.zoomIn)),
      { label: "Make Text Smaller", ...fixed("CommandOrControl+-"), click: toWindow(MENU_ACTIONS.zoomOut) },
      { label: "Actual Size", ...fixed("CommandOrControl+0"), click: toWindow(MENU_ACTIONS.zoomReset) },
      { type: "separator" },
      // AppKit retitles this "Enter Full Screen" / "Exit Full Screen".
      { role: "togglefullscreen" },
      ...devItems,
    ],
  };

  const sessionMenu: Item = {
    label: "Session",
    submenu: [
      { label: "Reconnect", ...fixed("Alt+CommandOrControl+R"), click: toWindow(MENU_ACTIONS.reconnect) },
      { label: "Disconnect", click: toWindow(MENU_ACTIONS.disconnect) },
      { type: "separator" },
      { label: "Duplicate Session", click: toWindow(MENU_ACTIONS.duplicateSession) },
    ],
  };

  const goMenu: Item = {
    label: "Go",
    submenu: [
      { label: "Enclosing Folder", ...fixed("CommandOrControl+Up"), click: toWindow(MENU_ACTIONS.enclosingFolder) },
      { label: "Go to Folder…", ...fixed("Shift+CommandOrControl+G"), click: toWindow(MENU_ACTIONS.goToFolder) },
    ],
  };

  const windowMenu: Item = {
    label: "Window",
    role: "window",
    submenu: [
      { role: "minimize" },
      { role: "zoom" },
      { type: "separator" },
      { label: "Show Next Tab", ...fixed("Control+Tab"), click: toWindow(MENU_ACTIONS.nextTab) },
      alias("Shift+CommandOrControl+]", toWindow(MENU_ACTIONS.nextTab)),
      { label: "Show Previous Tab", ...fixed("Control+Shift+Tab"), click: toWindow(MENU_ACTIONS.previousTab) },
      alias("Shift+CommandOrControl+[", toWindow(MENU_ACTIONS.previousTab)),
      {
        label: "Select Tab",
        submenu: Array.from({ length: 9 }, (_, i): Item => ({
          label: `Tab ${i + 1}`,
          ...fixed(`CommandOrControl+${i + 1}`),
          click: toWindow(selectTabAction(i + 1)),
        })),
      },
      { type: "separator" },
      { role: "front" },
    ],
  };

  const helpMenu: Item = {
    label: "Help",
    role: "help",
    submenu: [
      { label: "Nexus Help", click: () => h.openExternal(HELP_URL) },
      { label: "Report an Issue", click: () => h.openExternal(ISSUES_URL) },
    ],
  };

  return [appMenu, fileMenu, editMenu, viewMenu, sessionMenu, goMenu, windowMenu, helpMenu];
}
