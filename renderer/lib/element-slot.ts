/**
 * A DOM element the shell reserves for content that belongs to a session: its WorkspaceView portals into the
 * element, so that content keeps the session's own state while appearing elsewhere in the window.
 */
import * as React from "react";

export interface ElementSlot {
  /** Ref callback for the element; null when it unmounts. */
  set: (element: HTMLElement | null) => void;
  useElement: () => HTMLElement | null;
}

export function createElementSlot(): ElementSlot {
  let slot: HTMLElement | null = null;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return {
    set: (element) => {
      if (slot === element) return;
      slot = element;
      for (const l of listeners) l();
    },
    useElement: () => React.useSyncExternalStore(subscribe, () => slot),
  };
}
