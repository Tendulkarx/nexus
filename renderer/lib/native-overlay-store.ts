/**
 * Counts the DOM overlays (dialogs, the command palette, popovers, menus)
 * open in this window. The Remote Desktop view is a native NSView drawn above
 * the whole web page, so anything that should appear on top of it can't —
 * the RDP pane hides its native view while this count is above zero.
 *
 * Overlay primitives call `useNativeOverlay(open)`; the RDP pane reads
 * `useNativeOverlayCount()`. Each window (renderer) has its own count.
 */
import * as React from "react";

let count = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Calls `listener` whenever the count changes. */
export function subscribeNativeOverlays(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getNativeOverlayCount(): number {
  return count;
}

/** Registers one open overlay; call the returned function (once) when it closes. */
export function acquireNativeOverlay(): () => void {
  count++;
  emit();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    count--;
    emit();
  };
}

/** Counts this overlay while `open` is true. Layout effect, so the count rises before the overlay paints. */
export function useNativeOverlay(open: boolean): void {
  React.useLayoutEffect(() => (open ? acquireNativeOverlay() : undefined), [open]);
}

export function useNativeOverlayCount(): number {
  return React.useSyncExternalStore(subscribeNativeOverlays, getNativeOverlayCount, getNativeOverlayCount);
}
