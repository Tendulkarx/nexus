/**
 * Renderer-side event names shared between AppShell/CommandPalette (which
 * dispatch them) and ConnectionManagerView (which owns the corresponding
 * dialogs' open/closed state). Kept in their own module to avoid a circular
 * import between the two.
 */
import { MENU_ACTIONS } from "@shared/menu-actions";
import { getNativeOverlayCount } from "./native-overlay-store";

export const NEW_CONNECTION_EVENT = "nexus:new-connection";
export const NEW_FOLDER_EVENT = "nexus:new-folder";
export const OPEN_PALETTE_EVENT = "nexus:open-palette";

/**
 * Dispatched (with `detail: { profileId }`) by the shell's Sessions sidebar to
 * connect a saved profile. ConnectionManagerView stays mounted and owns the
 * connect flow, so the password prompt and error toasts live in one place.
 */
export const CONNECT_PROFILE_EVENT = "nexus:connect-profile";

export interface ConnectProfileEventDetail {
  profileId: string;
}

/**
 * File › Split Right / Split Down (⌘D / ⇧⌘D). Handled by whichever
 * TerminalTabs is visible in the active session tab, unless the keyboard is in
 * a text field elsewhere, such as the editor.
 */
export const SPLIT_TERMINAL_EVENT = "nexus:split-terminal";

export interface SplitTerminalEventDetail {
  direction: "horizontal" | "vertical";
}

/**
 * Sends the menu's split to the terminals. Both window kinds use it. Not while a dialog or the palette is open: the menu
 * still works then, but a shell would start out of reach behind it.
 */
export function dispatchSplit(action: typeof MENU_ACTIONS.splitRight | typeof MENU_ACTIONS.splitDown): void {
  if (getNativeOverlayCount() > 0) return;
  window.dispatchEvent(
    new CustomEvent<SplitTerminalEventDetail>(SPLIT_TERMINAL_EVENT, {
      detail: { direction: action === MENU_ACTIONS.splitRight ? "horizontal" : "vertical" },
    }),
  );
}

/**
 * Every application-menu action is re-dispatched on `window` as this DOM event (by AppShell in the
 * main window and SessionWindowView in a popped-out one), so feature code can react without its own
 * IPC listener: `window.addEventListener(MENU_ACTION_EVENT, (e) => e.detail.action === "go-to-folder" …)`.
 * Handlers must check they're the visible/active instance (e.g. the active session tab's focused
 * pane) before acting, since several instances may be mounted.
 */
export const MENU_ACTION_EVENT = "nexus:menu-action";

export interface MenuActionEventDetail {
  action: string;
}

/**
 * Application-menu actions arriving on IPC.menu.action ("menu:action"). See
 * shared/menu-actions.ts for the full list; AppShell handles the File ones.
 */
export {
  MENU_ACTIONS,
  SELECT_TAB_ACTION_PREFIX,
  parseSelectTabAction,
  parseSidebarAction,
  selectTabAction,
  type MenuAction,
  type SelectTabAction,
} from "@shared/menu-actions";
