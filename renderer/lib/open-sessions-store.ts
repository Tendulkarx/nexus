/**
 * Tracks which sessions are currently "open" as tabs in the app shell, and
 * which one is active. Module-level store (same pattern as lib/sessions.ts)
 * so any component can read/mutate it without prop-drilling, subscribed to
 * via useSyncExternalStore for React re-renders.
 *
 * Reconnecting in place swaps a tab's session id (replaceOpenSession). The tab
 * keeps a stable React key across the swap (getTabKey), so its WorkspaceView,
 * terminal tabs and splits stay mounted and reopen against the new session.
 * The state transitions are pure functions below, unit tested in
 * open-sessions-store.test.ts.
 */
import * as React from "react";
import { moveTab } from "./tab-navigation";

export type ActiveView = "connections" | string; // "connections" or a sessionId

export interface OpenSessionsState {
  order: string[]; // open sessionIds, in tab order
  active: ActiveView;
}

// ── Pure transitions ────────────────────────────────────────────────────────

/** Opens `id` at the end (or keeps its place if open) and makes it active. */
export function withTabAdded(s: OpenSessionsState, id: string): OpenSessionsState {
  const order = s.order.includes(id) ? s.order : [...s.order, id];
  if (order === s.order && s.active === id) return s;
  return { order, active: id };
}

/** Opens `id` right after `anchorId` (at the end when the anchor isn't open) and makes it active. */
export function withTabInsertedAfter(s: OpenSessionsState, anchorId: string, id: string): OpenSessionsState {
  if (s.order.includes(id)) return s.active === id ? s : { ...s, active: id };
  const at = s.order.indexOf(anchorId);
  const order = at < 0 ? [...s.order, id] : [...s.order.slice(0, at + 1), id, ...s.order.slice(at + 1)];
  return { order, active: id };
}

/**
 * Closes every tab in `ids`. When the active tab closes, the nearest remaining tab to its right
 * becomes active, then the nearest to its left, then the Connections view.
 */
export function withTabsClosed(s: OpenSessionsState, ids: Iterable<string>): OpenSessionsState {
  const remove = new Set(ids);
  const order = s.order.filter((id) => !remove.has(id));
  if (order.length === s.order.length) return s;
  let active = s.active;
  if (remove.has(s.active)) {
    const index = s.order.indexOf(s.active);
    const after = s.order.slice(index + 1).find((id) => !remove.has(id));
    const before = s.order
      .slice(0, index)
      .reverse()
      .find((id) => !remove.has(id));
    active = after ?? before ?? "connections";
  }
  return { order, active };
}

/** Moves `id` to `toIndex` (an index into the order without it). */
export function withTabMoved(s: OpenSessionsState, id: string, toIndex: number): OpenSessionsState {
  const order = moveTab(s.order, id, toIndex);
  return order === s.order ? s : { ...s, order: [...order] };
}

/** Swaps `oldId` for `newId` in place (same position; active if the old one was). */
export function withTabReplaced(s: OpenSessionsState, oldId: string, newId: string): OpenSessionsState {
  if (oldId === newId || !s.order.includes(oldId)) return s;
  const order = s.order.filter((id) => id !== newId).map((id) => (id === oldId ? newId : id));
  return { order, active: s.active === oldId ? newId : s.active };
}

// ── Store ───────────────────────────────────────────────────────────────────

let state: OpenSessionsState = { order: [], active: "connections" };
const listeners = new Set<() => void>();
/** Tab id → the React key its tab was first rendered with (only for tabs that were reconnected in place). */
const tabKeys = new Map<string, string>();
/** Old session id → the session that replaced it, for windows that show one session (session-window-view.tsx). */
const replacements = new Map<string, string>();

function emit() {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): OpenSessionsState {
  return state;
}

/**
 * Applies a transition and notifies. Listeners hear about no-op changes too: a popped-out window
 * uses the event as its cue to re-check lib/sessions.ts (session-window-view.tsx).
 */
function apply(next: OpenSessionsState) {
  state = next;
  emit();
}

export function addOpenSession(sessionId: string): void {
  apply(withTabAdded(state, sessionId));
}

/** Opens a new tab next to `anchorId` (Duplicate Session). */
export function insertOpenSessionAfter(anchorId: string, sessionId: string): void {
  apply(withTabInsertedAfter(state, anchorId, sessionId));
}

export function closeOpenSession(sessionId: string): void {
  closeOpenSessions([sessionId]);
}

export function closeOpenSessions(sessionIds: Iterable<string>): void {
  const ids = [...sessionIds];
  for (const id of ids) tabKeys.delete(id);
  apply(withTabsClosed(state, ids));
}

/** Drag to reorder: moves a tab to `toIndex` in the order without it. */
export function moveOpenSession(sessionId: string, toIndex: number): void {
  const next = withTabMoved(state, sessionId, toIndex);
  if (next !== state) apply(next);
}

/**
 * Reconnect in place: `newId` takes over `oldId`'s tab, position and React key, so the tab's
 * views stay mounted. Also recorded for a popped-out window, whose session isn't in the order.
 */
export function replaceOpenSession(oldId: string, newId: string): void {
  if (oldId === newId) return;
  replacements.set(oldId, newId);
  tabKeys.set(newId, tabKeys.get(oldId) ?? oldId);
  tabKeys.delete(oldId);
  apply(withTabReplaced(state, oldId, newId));
}

/** The session that replaced `sessionId` (through any number of reconnects), or null if it wasn't replaced. */
export function getReplacement(sessionId: string): string | null {
  let id = sessionId;
  const seen = new Set<string>();
  while (replacements.has(id) && !seen.has(id)) {
    seen.add(id);
    id = replacements.get(id)!;
  }
  return id === sessionId ? null : id;
}

/** A tab's stable React key: its first session id, kept across reconnects. */
export function getTabKey(tabId: string): string {
  return tabKeys.get(tabId) ?? tabId;
}

export function setActiveView(view: ActiveView): void {
  if (state.active === view) return;
  apply({ ...state, active: view });
}

/** Called after every change (tab opened, closed, moved, replaced or switched). */
export function subscribeOpenSessions(listener: () => void): () => void {
  return subscribe(listener);
}

/** Current state outside React. */
export function getOpenSessions(): OpenSessionsState {
  return state;
}

/** The whole store: re-renders on every tab switch. Prefer a selector hook below where one fits. */
export function useOpenSessions(): OpenSessionsState {
  return React.useSyncExternalStore(subscribe, getSnapshot);
}

/** Open tab ids in order; re-renders only when tabs open, close or move. */
export function useOpenSessionOrder(): string[] {
  return React.useSyncExternalStore(subscribe, () => state.order);
}

/** The active view ("connections" or a tab id). */
export function useActiveView(): ActiveView {
  return React.useSyncExternalStore(subscribe, () => state.active);
}

/** Whether `id` is the active tab; re-renders only when that answer changes. */
export function useIsActiveSession(id: string): boolean {
  return React.useSyncExternalStore(subscribe, () => state.active === id);
}

/**
 * Whether this session's tab is in front: the active tab of the main window,
 * or always true in a popped-out session window (whose store doesn't list it).
 */
export function useIsSessionFrontmost(id: string): boolean {
  return React.useSyncExternalStore(subscribe, () => !state.order.includes(id) || state.active === id);
}
