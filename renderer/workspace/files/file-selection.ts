/**
 * The file list's selection model and its keyboard map, Finder conventions.
 * Pure (no React, no DOM) so it's unit tested; use-file-selection.ts holds
 * the state and FilePane wires keys and clicks to it.
 *
 * Selection is kept by path, so it survives a re-sort or a refreshed listing;
 * `focused` is the row the keyboard acts on (aria-activedescendant) and
 * `anchor` is where ⇧-click and ⇧-arrow ranges start.
 */

export interface SelectionState {
  readonly selected: ReadonlySet<string>;
  readonly focused: string | null;
  readonly anchor: string | null;
}

export const EMPTY_SELECTION: SelectionState = { selected: new Set(), focused: null, anchor: null };

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function rangeBetween(paths: readonly string[], a: number, b: number): Set<string> {
  const [from, to] = a <= b ? [a, b] : [b, a];
  return new Set(paths.slice(from, to + 1));
}

/** Just this row selected, focused and anchored. */
export function selectOnly(path: string): SelectionState {
  return { selected: new Set([path]), focused: path, anchor: path };
}

export type MoveTarget = { by: number } | { to: "first" | "last" };

/**
 * Arrow keys, Home/End, PageUp/PageDown. Without `extend` the new row becomes
 * the whole selection; with it (⇧) the selection is the range from the anchor
 * to the new row. With nothing focused, moving down starts at the first row
 * and moving up at the last.
 */
export function moveFocus(
  state: SelectionState,
  paths: readonly string[],
  target: MoveTarget,
  extend = false,
): SelectionState {
  if (paths.length === 0) return state;
  const last = paths.length - 1;
  const current = state.focused === null ? -1 : paths.indexOf(state.focused);
  let next: number;
  if ("to" in target) next = target.to === "first" ? 0 : last;
  else if (current === -1) next = target.by > 0 ? 0 : last;
  else next = clamp(current + target.by, 0, last);

  const path = paths[next];
  if (!extend) return selectOnly(path);
  const anchorIndex = state.anchor === null ? -1 : paths.indexOf(state.anchor);
  const anchor = anchorIndex === -1 ? (current === -1 ? next : current) : anchorIndex;
  return { selected: rangeBetween(paths, anchor, next), focused: path, anchor: paths[anchor] };
}

export interface ClickModifiers {
  /** ⌘ (or Ctrl): toggle this row. */
  toggle?: boolean;
  /** ⇧: select the range from the anchor. */
  range?: boolean;
}

/** A click on row `index`. ⇧ selects anchor→row (⌘⇧ adds that range to the selection); ⌘ toggles. */
export function clickRow(
  state: SelectionState,
  paths: readonly string[],
  index: number,
  { toggle = false, range = false }: ClickModifiers = {},
): SelectionState {
  const path = paths[index];
  if (path === undefined) return state;
  if (range) {
    const anchorIndex = state.anchor === null ? -1 : paths.indexOf(state.anchor);
    if (anchorIndex !== -1) {
      const span = rangeBetween(paths, anchorIndex, index);
      const selected = toggle ? new Set([...state.selected, ...span]) : span;
      return { selected, focused: path, anchor: state.anchor };
    }
    return selectOnly(path);
  }
  if (toggle) {
    const selected = new Set(state.selected);
    if (selected.has(path)) selected.delete(path);
    else selected.add(path);
    return { selected, focused: path, anchor: path };
  }
  return selectOnly(path);
}

/** Right-click: keeps a multi-selection that includes the row, otherwise selects just the row. */
export function contextClickRow(state: SelectionState, path: string): SelectionState {
  if (state.selected.has(path)) return { ...state, focused: path };
  return selectOnly(path);
}

export function selectAll(state: SelectionState, paths: readonly string[]): SelectionState {
  if (paths.length === 0) return state;
  const focused = state.focused !== null && paths.includes(state.focused) ? state.focused : paths[0];
  return { selected: new Set(paths), focused, anchor: state.anchor ?? paths[0] };
}

/** Esc: nothing selected; the focus stays so the arrows carry on from there. */
export function clearSelection(state: SelectionState): SelectionState {
  if (state.selected.size === 0 && state.anchor === null) return state;
  return { selected: new Set(), focused: state.focused, anchor: null };
}

/** After a refresh, drops paths that are gone. Returns `state` itself when nothing changed. */
export function reconcileSelection(state: SelectionState, paths: readonly string[]): SelectionState {
  const present = new Set(paths);
  let changed = false;
  const selected = new Set<string>();
  for (const p of state.selected) {
    if (present.has(p)) selected.add(p);
    else changed = true;
  }
  const focused = state.focused !== null && !present.has(state.focused) ? null : state.focused;
  const anchor = state.anchor !== null && !present.has(state.anchor) ? null : state.anchor;
  if (!changed && focused === state.focused && anchor === state.anchor) return state;
  return { selected, focused, anchor };
}

/** Selected paths in list order (the order actions and confirmations name them in). */
export function selectedInOrder(state: SelectionState, paths: readonly string[]): string[] {
  if (state.selected.size === 0) return [];
  return paths.filter((p) => state.selected.has(p));
}

// ── Type-to-select ──────────────────────────────────────────────────────────

/** Keystrokes further apart than this start a new search. */
export const TYPE_AHEAD_TIMEOUT_MS = 800;

/**
 * Index of the row a type-ahead query lands on, or null if none matches.
 * The first name (from the top) the query is a case-insensitive prefix of.
 * Typing one letter again and again ("sss") with no name starting with all
 * of it cycles through the names starting with that letter, after `fromIndex`.
 */
export function findTypeAheadMatch(names: readonly string[], query: string, fromIndex: number): number | null {
  if (!query || names.length === 0) return null;
  const q = query.toLowerCase();
  const prefix = names.findIndex((n) => n.toLowerCase().startsWith(q));
  if (prefix !== -1) return prefix;
  const repeated = q.length > 1 && [...q].every((c) => c === q[0]);
  if (!repeated) return null;
  for (let step = 1; step <= names.length; step++) {
    const i = (Math.max(fromIndex, -1) + step) % names.length;
    if (names[i].toLowerCase().startsWith(q[0])) return i;
  }
  return null;
}

/** Appends a key to the type-ahead buffer, starting over after the timeout. */
export function nextTypeAheadBuffer(
  buffer: { text: string; at: number },
  key: string,
  now: number,
): { text: string; at: number } {
  const fresh = now - buffer.at > TYPE_AHEAD_TIMEOUT_MS;
  return { text: (fresh ? "" : buffer.text) + key, at: now };
}

// ── Keyboard map ────────────────────────────────────────────────────────────

export interface KeyLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export type FileListCommand =
  | { type: "move"; target: MoveTarget; extend: boolean }
  | { type: "page"; direction: 1 | -1; extend: boolean }
  | { type: "selectAll" }
  | { type: "clear" }
  | { type: "rename" }
  | { type: "open" }
  | { type: "parent" }
  | { type: "delete" }
  | { type: "preview" }
  | { type: "switchPane" }
  | { type: "toggleHidden" }
  | { type: "find" }
  | { type: "goToFolder" }
  | { type: "typeAhead"; char: string };

/**
 * Finder's list-view keys → a command, or null to let the key through.
 * ⌘↑ / ⇧⌘G / ⌘F also arrive as menu actions; whichever comes first handles
 * them (FilePane calls preventDefault, so Electron doesn't also run the menu item).
 */
export function commandForKey(e: KeyLike, typingAhead = false): FileListCommand | null {
  const cmd = e.metaKey || e.ctrlKey;
  const { key, shiftKey: shift, altKey: alt } = e;
  if (alt) return null;
  // Mid type-ahead ("my f…"), Space is part of the name, not Quick Look.
  if (typingAhead && !cmd && key === " ") return { type: "typeAhead", char: " " };

  if (cmd) {
    if (key === "ArrowUp") return { type: "parent" };
    if (key === "ArrowDown" || key === "o" || key === "O") return { type: "open" };
    if (key === "Backspace" || key === "Delete") return { type: "delete" };
    if ((key === "a" || key === "A") && !shift) return { type: "selectAll" };
    if (key === "." && shift) return { type: "toggleHidden" };
    if (key === ">" && shift) return { type: "toggleHidden" }; // ⇧. on US layouts reports ">"
    if ((key === "f" || key === "F") && !shift) return { type: "find" };
    if ((key === "g" || key === "G") && shift) return { type: "goToFolder" };
    return null;
  }

  switch (key) {
    case "ArrowDown":
      return { type: "move", target: { by: 1 }, extend: shift };
    case "ArrowUp":
      return { type: "move", target: { by: -1 }, extend: shift };
    case "Home":
      return { type: "move", target: { to: "first" }, extend: shift };
    case "End":
      return { type: "move", target: { to: "last" }, extend: shift };
    case "PageDown":
      return { type: "page", direction: 1, extend: shift };
    case "PageUp":
      return { type: "page", direction: -1, extend: shift };
    case "Enter":
      return shift ? null : { type: "rename" };
    case "Delete":
      return { type: "delete" };
    case " ":
      return { type: "preview" };
    case "Escape":
      return { type: "clear" };
    case "Tab":
      return { type: "switchPane" };
  }
  // A printable character (letters, digits, punctuation, ⇧ included): type-to-select.
  if (key.length === 1 && key.trim() !== "") return { type: "typeAhead", char: key };
  return null;
}
