/**
 * Sizes the user has dragged panels to, shared by every session in this window and remembered in localStorage.
 * Pixels, except where a name says ratio (the first panel's share of the pair). Layout CSS clamps them to the
 * window, so a size kept from a bigger window is harmless in a small one.
 *
 * Only dragged sizes are stored. Every window keeps its own while it's open, and each change is written over the
 * latest stored set, so a session window never puts back sizes another window has changed since.
 */
import * as React from "react";

export const PANEL_SIZE_DEFAULTS = {
  sidebar: 256,
  sidebarWide: 320,
  terminal: 260,
  transfers: 140,
  localRatio: 0.5,
  filesRatio: 0.5,
} as const;

export type PanelSizeName = keyof typeof PANEL_SIZE_DEFAULTS;
export type PanelSizes = Record<PanelSizeName, number>;

/** Until they're dragged, the panels under the files take at most this share (%) of the height, so the files keep theirs. */
const AUTO_SHARE = { terminal: 38, transfers: 22 } as const;

const STORAGE_KEY = "shell:panel-sizes";

/** The sizes that were set. Unknown names and anything but a sensible number are left out. */
export function normalizePanelSizes(raw: unknown): Partial<PanelSizes> {
  const sizes: Partial<PanelSizes> = {};
  if (typeof raw !== "object" || raw === null) return sizes;
  for (const name of Object.keys(PANEL_SIZE_DEFAULTS) as PanelSizeName[]) {
    const value = (raw as Record<string, unknown>)[name];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    sizes[name] = name.endsWith("Ratio") ? Math.min(0.9, Math.max(0.1, value)) : Math.min(4000, Math.max(60, value));
  }
  return sizes;
}

/** `stored` with one size changed, or back to its default (null). */
export function withPanelSize(stored: unknown, name: PanelSizeName, value: number | null): Partial<PanelSizes> {
  const { [name]: _previous, ...others } = normalizePanelSizes(stored);
  return value === null ? others : { ...others, ...normalizePanelSizes({ [name]: value }) };
}

function load(): Partial<PanelSizes> {
  try {
    return normalizePanelSizes(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null"));
  } catch {
    return normalizePanelSizes(null);
  }
}

let sizes: Partial<PanelSizes> | null = null;
const listeners = new Set<() => void>();

function current(): Partial<PanelSizes> {
  return (sizes ??= load());
}

function change(name: PanelSizeName, value: number | null): void {
  const next = withPanelSize(current(), name, value);
  if (next[name] === current()[name]) return;
  sizes = next;
  for (const l of listeners) l();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(withPanelSize(load(), name, value)));
  } catch {
    // Storage unavailable: the size still holds in this window.
  }
}

export function setPanelSize(name: PanelSizeName, value: number): void {
  change(name, value);
}

export function resetPanelSize(name: PanelSizeName): void {
  change(name, null);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePanelSize(name: PanelSizeName): number {
  return React.useSyncExternalStore(subscribe, () => current()[name] ?? PANEL_SIZE_DEFAULTS[name]);
}

/** The height to ask for in CSS: what the user dragged it to, else the default within its share. */
export function usePanelHeight(name: keyof typeof AUTO_SHARE): string {
  return React.useSyncExternalStore(subscribe, () => {
    const set = current()[name];
    return set === undefined ? `min(${PANEL_SIZE_DEFAULTS[name]}px, ${AUTO_SHARE[name]}%)` : `${set}px`;
  });
}
