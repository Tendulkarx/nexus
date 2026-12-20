/**
 * Routes the Go menu's Enclosing Folder (⌘↑) and Go to Folder… (⇧⌘G) and
 * Edit › Find (⌘F) to one file pane: several are mounted at once (every
 * session tab's dual view, the Files sidebar), most of them hidden. One window
 * listener for MENU_ACTION_EVENT asks pickPane() which pane acts.
 *
 * pickPane is pure and tested: never while typing in a text field outside the
 * panes (the terminal's own ⌘F, a dialog); otherwise the visible pane holding
 * focus, else the visible pane focused most recently, else the first visible
 * preferred (remote) pane.
 */
import { MENU_ACTION_EVENT, MENU_ACTIONS, type MenuActionEventDetail } from "@renderer/lib/menu-events";

export type PaneMenuAction = "enclosing-folder" | "go-to-folder" | "find";

export interface PaneCandidate {
  id: string;
  visible: boolean;
  containsFocus: boolean;
  /** performance.now() of the last focus inside the pane; 0 if never. */
  lastFocusedAt: number;
  /** Wins ties when nothing was focused yet (the remote side of the dual view). */
  preferred: boolean;
}

export function pickPane(panes: readonly PaneCandidate[], typingElsewhere: boolean): string | null {
  if (typingElsewhere) return null;
  const visible = panes.filter((p) => p.visible);
  if (visible.length === 0) return null;
  const focused = visible.find((p) => p.containsFocus);
  if (focused) return focused.id;
  let best: PaneCandidate | null = null;
  for (const p of visible) {
    if (p.lastFocusedAt > (best?.lastFocusedAt ?? 0)) best = p;
  }
  if (best) return best.id;
  return (visible.find((p) => p.preferred) ?? visible[0]).id;
}

export function paneActionFor(menuAction: string): PaneMenuAction | null {
  switch (menuAction) {
    case MENU_ACTIONS.enclosingFolder:
      return "enclosing-folder";
    case MENU_ACTIONS.goToFolder:
      return "go-to-folder";
    case MENU_ACTIONS.find:
      return "find";
    default:
      return null;
  }
}

// ── Registry (DOM side) ─────────────────────────────────────────────────────

interface RegisteredPane {
  id: string;
  preferred: boolean;
  root: () => HTMLElement | null;
  onAction: (action: PaneMenuAction) => void;
  lastFocusedAt: number;
}

const panes = new Map<string, RegisteredPane>();
let listening = false;

function isVisible(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  return typeof el.checkVisibility === "function" ? el.checkVisibility() : el.offsetParent !== null;
}

function isTextField(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) return !["checkbox", "radio", "button", "submit"].includes(el.type);
  return el instanceof HTMLElement && el.isContentEditable;
}

function handleMenuAction(event: Event): void {
  const action = paneActionFor((event as CustomEvent<MenuActionEventDetail>).detail?.action ?? "");
  if (!action) return;
  const active = document.activeElement;
  const candidates: PaneCandidate[] = [];
  let insideAnyPane = false;
  for (const pane of panes.values()) {
    const root = pane.root();
    const containsFocus = !!root && !!active && root.contains(active);
    insideAnyPane ||= containsFocus;
    candidates.push({
      id: pane.id,
      visible: !!root && isVisible(root),
      containsFocus,
      lastFocusedAt: pane.lastFocusedAt,
      preferred: pane.preferred,
    });
  }
  const id = pickPane(candidates, !insideAnyPane && isTextField(active));
  if (id) panes.get(id)?.onAction(action);
}

export interface PaneRegistration {
  /** Call when focus enters the pane. */
  noteFocus(): void;
  unregister(): void;
}

export function registerPane(
  id: string,
  options: { preferred: boolean; root: () => HTMLElement | null; onAction: (action: PaneMenuAction) => void },
): PaneRegistration {
  if (!listening) {
    listening = true;
    window.addEventListener(MENU_ACTION_EVENT, handleMenuAction);
  }
  const pane: RegisteredPane = { id, lastFocusedAt: 0, ...options };
  panes.set(id, pane);
  return {
    noteFocus: () => {
      pane.lastFocusedAt = performance.now();
    },
    unregister: () => {
      panes.delete(id);
    },
  };
}
