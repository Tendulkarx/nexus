/**
 * Keeps notifications off the terminal's tab bar. They stack up from the bottom right, which is where that bar's
 * buttons are when the terminal is collapsed or short, so then they start above the bar instead. In their usual corner
 * they'd cover the Transfers panel's buttons, so that panel narrows to end beside them (`toast-aside` in styles.css).
 * Both distances are CSS variables on the root element.
 */
import * as React from "react";

export const TOAST_BOTTOM_VAR = "--toast-bottom";
/** The width `toast-aside` elements leave free; styles.css sets it while a notification is showing. */
export const TOAST_ASIDE_VAR = "--toast-aside";
/** Below this window height notifications are compact (the `short-window` variant in styles.css). */
export const SHORT_WINDOW = 640;
/** What a notification with a description needs under the bar, status bar included. */
const ROOM = 166;
const COMPACT_ROOM = 110;
const GAP = 8;

/** Distance from the window's bottom edge, given where the bar is; null leaves them in their usual corner. */
export function toastBottom(windowHeight: number, bar: { top: number; bottom: number }): number | null {
  const below = windowHeight - bar.bottom;
  return below >= (windowHeight < SHORT_WINDOW ? COMPACT_ROOM : ROOM) ? null : Math.round(windowHeight - bar.top + GAP);
}

/** The root's variables for that bar. Null means the stylesheet's own value. */
export function toastVariables(windowHeight: number, bar: { top: number; bottom: number }) {
  const bottom = toastBottom(windowHeight, bar);
  return {
    [TOAST_BOTTOM_VAR]: bottom === null ? null : `${bottom}px`,
    // Raised above the bar, they're nowhere near Transfers, which keeps its full width.
    [TOAST_ASIDE_VAR]: bottom === null ? null : "0px",
  };
}

function applyVariables(variables: Record<string, string | null>) {
  for (const [name, value] of Object.entries(variables)) document.documentElement.style.setProperty(name, value);
}

let owner: symbol | null = null;

/**
 * Tracks the bar at the top of `panel` while `active`. `above` is the element over it: the bar moves only when one of
 * the two changes size.
 */
export function useToastClearance(
  panel: React.RefObject<HTMLElement | null>,
  above: React.RefObject<HTMLElement | null>,
  active: boolean,
): void {
  React.useLayoutEffect(() => {
    const element = panel.current;
    if (!active || !element) return;
    const me = Symbol();
    owner = me;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      if (owner !== me || rect.height === 0) return;
      const bar = { top: rect.top, bottom: rect.top + Math.min(rect.height, 34) };
      applyVariables(toastVariables(window.innerHeight, bar));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (above.current) observer.observe(above.current);
    return () => {
      observer.disconnect();
      if (owner !== me) return;
      owner = null;
      applyVariables({ [TOAST_BOTTOM_VAR]: null, [TOAST_ASIDE_VAR]: null });
    };
  }, [panel, above, active]);
}
