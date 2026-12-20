/**
 * View › Make Text Bigger / Smaller / Actual Size (⌘+ ⌘- ⌘0). They change
 * Settings › Terminal › font size, so every terminal follows and the size is
 * kept between launches. Pure, so it is unit tested (terminal-zoom.test.ts).
 */
import { MENU_ACTIONS } from "@shared/menu-actions";
import { DEFAULT_PREFERENCES, PREFERENCE_LIMITS } from "@shared/preferences";

/** The new font size for a zoom menu action, or null when it isn't one or the size wouldn't change. */
export function zoomedFontSize(current: number, action: string): number | null {
  const { min, max } = PREFERENCE_LIMITS.fontSize;
  let next: number;
  if (action === MENU_ACTIONS.zoomIn) next = current + 1;
  else if (action === MENU_ACTIONS.zoomOut) next = current - 1;
  else if (action === MENU_ACTIONS.zoomReset) next = DEFAULT_PREFERENCES.terminal.fontSize;
  else return null;
  next = Math.min(max, Math.max(min, Math.round(next)));
  return next === current ? null : next;
}
