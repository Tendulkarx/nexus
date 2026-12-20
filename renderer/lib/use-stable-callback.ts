/**
 * A function whose identity never changes but always calls the latest `fn`
 * (the useEffectEvent pattern). For handlers passed to memoised children
 * (file panes, rows) that read current state: the child doesn't re-render
 * when that state changes. Don't call it during render.
 */
import * as React from "react";

export function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = React.useRef(fn);
  React.useLayoutEffect(() => {
    ref.current = fn;
  });
  return React.useCallback((...args: A) => ref.current(...args), []);
}
