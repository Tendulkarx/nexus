/**
 * React state around file-selection.ts's pure model: starts empty for each
 * folder (`folderKey`), and drops paths that vanish when the listing refreshes.
 * `update` takes a pure transition (moveFocus, clickRow, …) and the current
 * paths in list order.
 */
import * as React from "react";
import { EMPTY_SELECTION, reconcileSelection, type SelectionState } from "./file-selection";

export interface FileSelection {
  state: SelectionState;
  /** Applies a transition from file-selection.ts. */
  update: (change: (state: SelectionState) => SelectionState) => void;
  reset: () => void;
}

export function useFileSelection(paths: readonly string[], folderKey: string): FileSelection {
  const [state, setState] = React.useState<SelectionState>(EMPTY_SELECTION);

  // A new folder starts with nothing selected (state adjusted during render, not in an effect, so no stale frame).
  const [prevKey, setPrevKey] = React.useState(folderKey);
  if (prevKey !== folderKey) {
    setPrevKey(folderKey);
    setState(EMPTY_SELECTION);
  }

  React.useEffect(() => {
    setState((s) => reconcileSelection(s, paths));
  }, [paths]);

  const update = React.useCallback((change: (s: SelectionState) => SelectionState) => setState(change), []);
  const reset = React.useCallback(() => setState(EMPTY_SELECTION), []);
  return { state, update, reset };
}
