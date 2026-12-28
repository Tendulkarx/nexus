/**
 * Whether the remote desktop should take the keyboard when it appears (it
 * connected, its tab was opened, or a dialog over it closed). It should, like
 * a terminal does, unless the user is typing somewhere else in the window.
 * Pure over the two DOM methods it needs, so it can be tested without a DOM.
 */
interface FocusedElement {
  matches(selector: string): boolean;
  closest(selector: string): unknown;
}

export function desktopShouldTakeFocus(
  active: FocusedElement | null,
  pane: { contains(el: never): boolean } | null,
): boolean {
  if (!active || pane?.contains(active as never)) return true;
  if (!active.matches("input, textarea, select, [contenteditable='true']")) return true;
  // A closing dialog or palette may still hold the focus for a moment.
  return active.closest("[role='dialog'], [role='alertdialog']") !== null;
}
