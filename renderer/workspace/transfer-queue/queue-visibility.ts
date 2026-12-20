/**
 * Whether each session's transfer queue is open. It opens itself on the
 * session's first transfer, unless the user has closed it in that session
 * (then it stays where they put it). Module state, so WorkspaceView
 * re-renders only when its own session's open/closed flag flips, never for
 * progress ticks. The reducer is pure and tested.
 */
import * as React from "react";
import { onTransferAdded } from "@renderer/lib/use-transfers";

export interface QueueVisibility {
  open: boolean;
  /** The user closed it at least once: transfers no longer open it. */
  dismissed: boolean;
}

export const INITIAL_VISIBILITY: QueueVisibility = { open: false, dismissed: false };

export type QueueVisibilityEvent = "transfer-added" | "toggle" | "close";

export function nextVisibility(state: QueueVisibility, event: QueueVisibilityEvent): QueueVisibility {
  switch (event) {
    case "transfer-added":
      return state.open || state.dismissed ? state : { ...state, open: true };
    case "toggle":
      return state.open ? { open: false, dismissed: true } : { ...state, open: true };
    case "close":
      return state.open ? { open: false, dismissed: true } : state;
  }
}

const bySession = new Map<string, QueueVisibility>();
const listeners = new Set<() => void>();
let wired = false;

function update(sessionId: string, event: QueueVisibilityEvent): void {
  const prev = bySession.get(sessionId) ?? INITIAL_VISIBILITY;
  const next = nextVisibility(prev, event);
  if (next === prev) return;
  bySession.set(sessionId, next);
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  if (!wired) {
    wired = true;
    onTransferAdded((item) => update(item.sessionId, "transfer-added"));
  }
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The session's queue open state plus stable toggle/close actions. */
export function useTransferQueueOpen(sessionId: string): { open: boolean; toggle: () => void; close: () => void } {
  const open = React.useSyncExternalStore(subscribe, () => (bySession.get(sessionId) ?? INITIAL_VISIBILITY).open);
  const toggle = React.useCallback(() => update(sessionId, "toggle"), [sessionId]);
  const close = React.useCallback(() => update(sessionId, "close"), [sessionId]);
  return { open, toggle, close };
}
