/**
 * Action strings the application menu (main/index.ts) sends over
 * `menu:action` (IPC.menu.action). Shared so main and renderer agree on the
 * names; renderer/lib/menu-events.ts re-exports them for UI code.
 *
 * Main sends app-level actions (new connection, sidebar) to the main window
 * and the rest to whichever window is focused.
 */
export const MENU_ACTIONS = {
  // File
  newConnection: "new-connection",
  newLocalShell: "new-local-shell",
  splitRight: "split-right",
  splitDown: "split-down",
  closeTab: "close-tab",
  // Edit
  find: "find",
  // View
  toggleSidebar: "toggle-sidebar",
  showSessionsSidebar: "sidebar:sessions",
  showFilesSidebar: "sidebar:files",
  showTunnelsSidebar: "sidebar:tunnels",
  showToolsSidebar: "sidebar:tools",
  showServersSidebar: "sidebar:servers",
  /** Terminal font size, not page zoom. */
  zoomIn: "terminal-zoom-in",
  zoomOut: "terminal-zoom-out",
  zoomReset: "terminal-zoom-reset",
  // Session
  reconnect: "session-reconnect",
  disconnect: "session-disconnect",
  duplicateSession: "session-duplicate",
  // Go
  enclosingFolder: "go-enclosing-folder",
  goToFolder: "go-to-folder",
  // Window
  nextTab: "next-tab",
  previousTab: "previous-tab",
} as const;

export type MenuAction = (typeof MENU_ACTIONS)[keyof typeof MENU_ACTIONS] | SelectTabAction;

/** Window › Select Tab N (⌘1–⌘9) sends "select-tab-1" … "select-tab-9". */
export type SelectTabAction = `select-tab-${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}`;
export const SELECT_TAB_ACTION_PREFIX = "select-tab-";

export function selectTabAction(n: number): SelectTabAction {
  return `${SELECT_TAB_ACTION_PREFIX}${n}` as SelectTabAction;
}

/** 1–9 for a "select-tab-N" action, otherwise null. */
export function parseSelectTabAction(action: string): number | null {
  const match = /^select-tab-([1-9])$/.exec(action);
  return match ? Number(match[1]) : null;
}

/** Sidebar view for a "sidebar:<view>" action, otherwise null. */
export function parseSidebarAction(action: string): string | null {
  return action.startsWith("sidebar:") ? action.slice("sidebar:".length) : null;
}
