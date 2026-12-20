/**
 * Tab-strip navigation rules for the session tab strip (AppShell) and the
 * terminal tabs inside a session (TerminalTabs): ⌃Tab / ⇧⌘[ ], ⌘1–⌘9, arrow
 * keys between focused tabs, Close Others / Close Tabs to the Right, and the
 * drop position when a tab is dragged. Pure, so it is unit tested
 * (tab-navigation.test.ts) apart from React.
 */

/** The session tab strip's first tab: the connection manager. */
export const CONNECTIONS_TAB = "connections";

/** Every tab in the session strip, in order: Connections, then each open tab. */
export function stripTabs(order: readonly string[]): string[] {
  return [CONNECTIONS_TAB, ...order];
}

/** The tab `delta` places from `current`, wrapping at both ends; `current` itself when there's nowhere to go. */
export function adjacentTab(tabs: readonly string[], current: string, delta: number): string {
  if (tabs.length === 0) return current;
  const index = tabs.indexOf(current);
  if (index < 0) return tabs[0];
  const next = (((index + delta) % tabs.length) + tabs.length) % tabs.length;
  return tabs[next];
}

/**
 * ⌘1–⌘9, as in Safari: ⌘1–⌘8 pick that tab (nothing when there are fewer), ⌘9 is always the last tab.
 * `n` is 1-based.
 */
export function tabByNumber(tabs: readonly string[], n: number): string | null {
  if (tabs.length === 0 || !Number.isInteger(n) || n < 1 || n > 9) return null;
  if (n === 9) return tabs[tabs.length - 1];
  return tabs[n - 1] ?? null;
}

/** Where an arrow key moves keyboard focus in a tab list (roving tabindex); null for other keys. */
export function rovingTarget(tabs: readonly string[], current: string, key: string): string | null {
  if (tabs.length === 0) return null;
  switch (key) {
    case "ArrowRight":
      return adjacentTab(tabs, current, 1);
    case "ArrowLeft":
      return adjacentTab(tabs, current, -1);
    case "Home":
      return tabs[0];
    case "End":
      return tabs[tabs.length - 1];
    default:
      return null;
  }
}

/** Close Others: every tab but `id`. */
export function otherTabs(order: readonly string[], id: string): string[] {
  return order.filter((t) => t !== id);
}

/** Close Tabs to the Right: the tabs after `id`. */
export function tabsToTheRight(order: readonly string[], id: string): string[] {
  const index = order.indexOf(id);
  return index < 0 ? [] : order.slice(index + 1);
}

/**
 * The index `dragged` should end up at (in the order without it) when dropped on
 * `target`'s left half (`after` false) or right half (`after` true). -1 when either
 * id isn't in the order.
 */
export function dropIndex(order: readonly string[], dragged: string, target: string, after: boolean): number {
  if (!order.includes(dragged)) return -1;
  const rest = order.filter((t) => t !== dragged);
  const index = rest.indexOf(target);
  if (index < 0) return dragged === target ? order.indexOf(dragged) : -1;
  return after ? index + 1 : index;
}

/** `order` with `id` moved to `toIndex` (an index into the order without it, clamped); the same array if nothing moved. */
export function moveTab<T extends string>(order: readonly T[], id: T, toIndex: number): readonly T[] {
  const from = order.indexOf(id);
  if (from < 0) return order;
  const rest = order.filter((t) => t !== id);
  const at = Math.max(0, Math.min(rest.length, Math.trunc(toIndex)));
  if (at === from) return order;
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}
