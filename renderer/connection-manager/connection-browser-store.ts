import { useSyncExternalStore } from "react";
import { SHOW_ALL, type ShowItem } from "./connection-filters";

const FAVORITES_KEY = "connection-manager:favorites";
const listeners = new Set<() => void>();

function readFavorites(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

let state: { show: ShowItem; favorites: string[]; selectedId: string | null } = {
  show: SHOW_ALL,
  favorites: readFavorites(),
  selectedId: null,
};

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish(next: typeof state): void {
  state = next;
  for (const listener of listeners) listener();
}

export function selectConnectionGroup(show: ShowItem): void {
  publish({ ...state, show });
}

export function selectConnection(id: string): void {
  if (state.selectedId !== id) publish({ ...state, selectedId: id });
}

export function toggleFavorite(id: string): void {
  const favorites = state.favorites.includes(id)
    ? state.favorites.filter((item) => item !== id)
    : [...state.favorites, id];
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(favorites));
  } catch {
    // Keep the choice for this window if storage is unavailable.
  }
  publish({ ...state, favorites });
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === FAVORITES_KEY) publish({ ...state, favorites: readFavorites() });
  });
}

export function useConnectionBrowser(): typeof state {
  return useSyncExternalStore(subscribe, () => state);
}
