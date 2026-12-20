/**
 * App preferences for this window: loaded once, kept current by the
 * preferences:changed event (sent to every window after any update), and
 * readable synchronously via usePreferences(). Until the first load finishes
 * it returns the defaults, so components never wait on it.
 */
import * as React from "react";
import { DEFAULT_PREFERENCES, type AppPreferences, type PreferencesPatch } from "@shared/preferences";
import { ipc } from "./ipc";
import { dataEqual } from "./data-equal";

let current: AppPreferences = DEFAULT_PREFERENCES;
let started = false;
const listeners = new Set<() => void>();

function set(next: AppPreferences) {
  current = next;
  for (const l of listeners) l();
}

function start() {
  if (started) return;
  started = true;
  ipc.preferences.onChanged(set);
  ipc.preferences
    .get()
    .then(set)
    .catch(() => {
      // Keep the defaults; Settings shows its own error if it can't load.
    });
}

function subscribe(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * The preferences, or one slice of them. With a selector the component
 * re-renders only when its slice's value changes: every preferences:changed
 * event delivers a fresh object, so slices are compared structurally
 * (dataEqual) rather than by identity. Keep selectors cheap; they run on
 * every change.
 */
export function usePreferences<T = AppPreferences>(selector?: (prefs: AppPreferences) => T): T {
  const last = React.useRef<{ source: AppPreferences; value: T } | null>(null);
  const getSnapshot = (): T => {
    // Without a selector T is AppPreferences (its default).
    if (!selector) return current as T;
    const cached = last.current;
    if (cached && cached.source === current) return cached.value;
    const value = selector(current);
    if (cached && dataEqual(cached.value, value)) {
      cached.source = current;
      return cached.value;
    }
    last.current = { source: current, value };
    return value;
  };
  return React.useSyncExternalStore(subscribe, getSnapshot);
}

/** Current value outside React (e.g. inside a callback). */
export function getPreferences(): AppPreferences {
  start();
  return current;
}

export async function updatePreferences(patch: PreferencesPatch): Promise<AppPreferences> {
  const next = await ipc.preferences.update({ patch });
  set(next);
  return next;
}
